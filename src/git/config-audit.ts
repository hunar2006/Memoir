import fs from "node:fs/promises";
import path from "node:path";
import { GIT_ERROR_CODES, GIT_FAILURE_REASONS, GitError } from "./types.js";
import { extractOsCode, hasControlCharacters } from "./validate.js";

// Audits a store repo's local git config for settings that could run code or
// redirect objects, and checks what git init wrote.
const BENIGN_TRIVIAL_CORE_KEYS: ReadonlySet<string> = new Set([
  "repositoryformatversion",
  "filemode",
  "bare",
  "logallrefupdates",
  "symlinks",
  "ignorecase",
  "precomposeunicode",
  "hidedotfiles",
  "autocrlf",
  "safecrlf",
  "eol",
  "longpaths",
]);

export async function pathExistsOnDisk(
  targetPath: string,
): Promise<{ readonly exists: boolean; readonly error: boolean }> {
  try {
    await fs.lstat(targetPath);
    return { exists: true, error: false };
  } catch (error) {
    if (extractOsCode(error) === "ENOENT") {
      return { exists: false, error: false };
    }
    return { exists: false, error: true };
  }
}

function isSafeConfigSubsection(subsection: string): boolean {
  return (
    subsection.length > 0 &&
    !subsection.includes("=") &&
    !hasControlCharacters(subsection)
  );
}

export async function inspectInitConfig(
  gitDirPath: string,
): Promise<
  | { readonly trivial: true; readonly ignoreCase: boolean }
  | { readonly trivial: false }
> {
  const worktreeCfg = await pathExistsOnDisk(
    path.join(gitDirPath, "config.worktree"),
  );
  if (worktreeCfg.error || worktreeCfg.exists) {
    return { trivial: false };
  }

  let rawConfig: string;
  try {
    rawConfig = await fs.readFile(path.join(gitDirPath, "config"), "utf8");
  } catch {
    return { trivial: false };
  }

  let inCoreSection = false;
  let ignoreCase = false;
  for (const rawLine of rawConfig.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (
      trimmed.length === 0 ||
      trimmed.startsWith("#") ||
      trimmed.startsWith(";")
    ) {
      continue;
    }
    if (trimmed.startsWith("[")) {
      if (/^\[core\]$/i.test(trimmed)) {
        inCoreSection = true;
        continue;
      }
      return { trivial: false };
    }
    if (!inCoreSection) {
      return { trivial: false };
    }
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) {
      return { trivial: false };
    }
    const key = trimmed.slice(0, eqIdx).trim().toLowerCase();
    const val = trimmed
      .slice(eqIdx + 1)
      .trim()
      .toLowerCase();
    if (!BENIGN_TRIVIAL_CORE_KEYS.has(key)) {
      return { trivial: false };
    }
    if (key === "bare" && val !== "false") {
      return { trivial: false };
    }
    if (key === "repositoryformatversion" && val !== "0") {
      return { trivial: false };
    }
    if (key === "ignorecase") {
      ignoreCase = isTruthyGitConfigValue(val);
    }
  }

  return { trivial: true, ignoreCase };
}

function isTruthyGitConfigValue(value: string): boolean {
  const norm = value.trim().toLowerCase();
  return (
    norm !== "" &&
    norm !== "false" &&
    norm !== "no" &&
    norm !== "off" &&
    norm !== "0"
  );
}

export function parseAndAuditLocalConfig(stdout: string):
  | {
      readonly ok: true;
      readonly overrides: readonly string[];
      readonly ignoreCase: boolean;
    }
  | { readonly ok: false; readonly error: GitError } {
  const overrides = new Set<string>();
  let ignoreCase = false;

  for (const entry of stdout.split("\0")) {
    if (entry.length === 0) {
      continue;
    }
    const newlineIdx = entry.indexOf("\n");
    const hasExplicitValue = newlineIdx !== -1;
    const key = hasExplicitValue ? entry.slice(0, newlineIdx) : entry;
    const value = hasExplicitValue ? entry.slice(newlineIdx + 1) : "";
    const trimmedVal = value.trim();
    const lowerVal = trimmedVal.toLowerCase();
    const isBoolTrue = !hasExplicitValue || isTruthyGitConfigValue(value);

    if (key === "core.ignorecase") {
      ignoreCase = isBoolTrue;
    }

    if (key === "core.bare" && isBoolTrue) {
      return {
        ok: false,
        error: new GitError({
          code: GIT_ERROR_CODES.GIT_FAILED,
          reason: GIT_FAILURE_REASONS.REPO_MISMATCH,
          message: "Bare git repository cannot be used as a memory store",
        }),
      };
    }

    if (key === "core.worktree" && trimmedVal.length > 0) {
      return {
        ok: false,
        error: new GitError({
          code: GIT_ERROR_CODES.GIT_FAILED,
          reason: GIT_FAILURE_REASONS.REPO_MISMATCH,
          message: "Store repository must not redirect core.worktree",
        }),
      };
    }

    if (
      key === "core.repositoryformatversion" &&
      trimmedVal !== "0" &&
      trimmedVal !== "1"
    ) {
      return {
        ok: false,
        error: new GitError({
          code: GIT_ERROR_CODES.GIT_FAILED,
          reason: GIT_FAILURE_REASONS.UNSAFE_REPO_CONFIG,
          message: "Unsupported git repository format version",
        }),
      };
    }

    if (
      (key === "core.splitindex" ||
        key === "core.sparsecheckout" ||
        key === "core.sparsecheckoutcone" ||
        key === "index.sparse") &&
      isBoolTrue
    ) {
      return {
        ok: false,
        error: new GitError({
          code: GIT_ERROR_CODES.GIT_FAILED,
          reason: GIT_FAILURE_REASONS.UNSAFE_REPO_CONFIG,
          message: "Unsupported git repository index or checkout mode",
        }),
      };
    }

    if (key.startsWith("extensions.")) {
      const extName = key.slice("extensions.".length);
      if (
        extName === "objectformat" &&
        (lowerVal === "sha1" || lowerVal === "sha256")
      ) {
        continue;
      }
      if (extName === "refstorage" && lowerVal === "files") {
        continue;
      }
      return {
        ok: false,
        error: new GitError({
          code: GIT_ERROR_CODES.GIT_FAILED,
          reason: GIT_FAILURE_REASONS.UNSAFE_REPO_CONFIG,
          message: "Store git repository enables an unsupported extension",
        }),
      };
    }

    const firstDot = key.indexOf(".");
    const lastDot = key.lastIndexOf(".");
    if (firstDot <= 0 || lastDot <= firstDot) {
      continue;
    }

    const section = key.slice(0, firstDot);
    const subsection = key.slice(firstDot + 1, lastDot);
    const variable = key.slice(lastDot + 1);

    if (
      section === "remote" &&
      ((variable === "promisor" && isBoolTrue) ||
        (variable === "partialclonefilter" && trimmedVal.length > 0))
    ) {
      return {
        ok: false,
        error: new GitError({
          code: GIT_ERROR_CODES.GIT_FAILED,
          reason: GIT_FAILURE_REASONS.UNSAFE_REPO_CONFIG,
          message:
            "Promisor and partial-clone remotes are not allowed in the memory store",
        }),
      };
    }

    if (section === "protocol" && variable === "allow") {
      if (!isSafeConfigSubsection(subsection)) {
        return {
          ok: false,
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.UNSAFE_REPO_CONFIG,
            message:
              "Store git config contains an unsupported protocol configuration",
          }),
        };
      }
      overrides.add(`protocol.${subsection}.allow=never`);
    } else if (
      section === "filter" &&
      (variable === "clean" ||
        variable === "smudge" ||
        variable === "process" ||
        variable === "required")
    ) {
      if (!isSafeConfigSubsection(subsection)) {
        return {
          ok: false,
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.UNSAFE_REPO_CONFIG,
            message:
              "Store git config contains an unsupported filter configuration",
          }),
        };
      }
      overrides.add(`filter.${subsection}.clean=`);
      overrides.add(`filter.${subsection}.smudge=`);
      overrides.add(`filter.${subsection}.process=`);
      overrides.add(`filter.${subsection}.required=false`);
    } else if (
      section === "diff" &&
      (variable === "command" ||
        variable === "textconv" ||
        variable === "cachetextconv")
    ) {
      if (!isSafeConfigSubsection(subsection)) {
        return {
          ok: false,
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.UNSAFE_REPO_CONFIG,
            message:
              "Store git config contains an unsupported diff driver configuration",
          }),
        };
      }
      overrides.add(`diff.${subsection}.command=`);
      overrides.add(`diff.${subsection}.textconv=`);
      overrides.add(`diff.${subsection}.cachetextconv=false`);
    } else if (section === "merge" && variable === "driver") {
      if (!isSafeConfigSubsection(subsection)) {
        return {
          ok: false,
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.UNSAFE_REPO_CONFIG,
            message:
              "Store git config contains an unsupported merge driver configuration",
          }),
        };
      }
      overrides.add(`merge.${subsection}.driver=`);
    } else if (section === "credential" && variable === "helper") {
      if (!isSafeConfigSubsection(subsection)) {
        return {
          ok: false,
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.UNSAFE_REPO_CONFIG,
            message:
              "Store git config contains an unsupported credential helper configuration",
          }),
        };
      }
      overrides.add(`credential.${subsection}.helper=`);
    } else if (section === "gpg" && variable === "program") {
      if (!isSafeConfigSubsection(subsection)) {
        return {
          ok: false,
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.UNSAFE_REPO_CONFIG,
            message:
              "Store git config contains an unsupported signing program configuration",
          }),
        };
      }
      overrides.add(`gpg.${subsection}.program=`);
    }
  }

  return { ok: true, overrides: [...overrides], ignoreCase };
}
