import { execFile } from "node:child_process";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  GIT_ERROR_CODES,
  GIT_FAILURE_REASONS,
  GitError,
  type GitAuthorIdentity,
  type GitFailureReason,
} from "./types.js";
import { hasControlCharacters } from "./validate.js";

export const DEFAULT_GIT_EXECUTABLE = "git";
export const DEFAULT_GIT_TIMEOUT_MS = 30_000;
export const DEFAULT_GIT_MAX_BUFFER_BYTES = 4 * 1024 * 1024;

const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";

const STRIPPED_NON_GIT_ENV_KEYS: ReadonlySet<string> = new Set([
  "EMAIL",
  "SSH_ASKPASS",
  "VISUAL",
  "EDITOR",
  "PAGER",
  "LC_ALL",
  "LANG",
  "NODEFAULTCURRENTDIRECTORYINEXEPATH",
]);

const NOTHING_TO_COMMIT_PATTERN =
  /nothing to commit|nothing added to commit|no changes added to commit/i;

export interface TempGitWorkspace {
  readonly rootDir: string;
  readonly hooksDir: string;
  readonly emptyExcludesFile: string;
  readonly emptyAttributesFile: string;
  readonly tempIndexFile: string;
}

export interface HermeticGitArgsOptions {
  readonly excludesFile?: string;
  readonly attributesFile?: string;
  readonly extraConfigOverrides?: readonly string[];
  readonly useLiteralPathspecs?: boolean;
}

export interface HermeticGitRunOptions {
  readonly gitExecutable?: string;
  readonly cwd?: string;
  readonly args: readonly string[];
  readonly stdin?: string | Buffer;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly identity?: GitAuthorIdentity;
  readonly indexFile?: string;
  readonly workspace?: TempGitWorkspace;
  readonly hooksPath?: string;
  readonly extraConfigOverrides?: readonly string[];
  readonly includeRepoOverrides?: boolean;
  readonly useLiteralPathspecs?: boolean;
  readonly timeoutMs?: number;
  readonly maxBufferBytes?: number;
  readonly failureReason?: GitFailureReason;
  readonly failureMessage?: string;
}

export interface HermeticGitRunSuccess {
  readonly ok: true;
  readonly stdout: string;
}

export interface HermeticGitRunMissing {
  readonly ok: false;
  readonly missing: true;
}

export interface HermeticGitRunFailure {
  readonly ok: false;
  readonly missing: false;
  readonly error: GitError;
}

export type HermeticGitRunResult =
  HermeticGitRunSuccess | HermeticGitRunMissing | HermeticGitRunFailure;

export function validateGitExecutable(executable: string): string {
  if (
    typeof executable !== "string" ||
    executable.trim().length === 0 ||
    hasControlCharacters(executable)
  ) {
    throw new GitError({
      code: GIT_ERROR_CODES.INVALID_GIT_INPUT,
      reason: GIT_FAILURE_REASONS.INVALID_METADATA,
      message: "Invalid git executable configuration",
    });
  }
  return executable;
}

export function validatePositiveLimit(value: number, message: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new GitError({
      code: GIT_ERROR_CODES.INVALID_GIT_INPUT,
      reason: GIT_FAILURE_REASONS.INVALID_COUNT,
      message,
    });
  }
  return value;
}

export function buildHermeticGitEnv(
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
  identity?: GitAuthorIdentity,
  indexFile?: string,
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};

  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) {
      continue;
    }
    const upper = key.toUpperCase();
    if (upper.startsWith("GIT_") || STRIPPED_NON_GIT_ENV_KEYS.has(upper)) {
      continue;
    }
    sanitized[key] = value;
  }

  sanitized.GIT_TERMINAL_PROMPT = "0";
  sanitized.GIT_CONFIG_NOSYSTEM = "1";
  sanitized.GIT_CONFIG_GLOBAL = NULL_DEVICE;
  sanitized.GIT_ATTR_NOSYSTEM = "1";
  sanitized.GIT_NO_REPLACE_OBJECTS = "1";
  sanitized.GIT_NO_LAZY_FETCH = "1";
  sanitized.GIT_ALLOW_PROTOCOL = "";
  sanitized.GIT_EDITOR = "false";
  sanitized.GIT_PAGER = "cat";
  sanitized.LC_ALL = "C";
  sanitized.LANG = "C";
  if (process.platform === "win32")
    sanitized.NoDefaultCurrentDirectoryInExePath = "1";

  if (indexFile !== undefined) {
    sanitized.GIT_INDEX_FILE = indexFile;
  }

  if (identity !== undefined) {
    sanitized.GIT_AUTHOR_NAME = identity.name;
    sanitized.GIT_AUTHOR_EMAIL = identity.email;
    sanitized.GIT_COMMITTER_NAME = identity.name;
    sanitized.GIT_COMMITTER_EMAIL = identity.email;
  }

  return sanitized;
}

/** Resolve Git from absolute PATH entries without searching the working folders. */
export async function resolveGitExecutable(
  folder: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<string | undefined> {
  const windows = process.platform === "win32";
  // An environment without PATH still finds Git, as starting it by name did.
  const searchPath =
    env.PATH ?? (windows ? env.Path : undefined) ?? process.env.PATH;
  const workingFolders = await Promise.all(
    [process.cwd(), path.resolve(folder)].map((dir) =>
      fs.realpath(dir).catch(() => dir),
    ),
  );
  const inWorkingFolder = (dir: string) =>
    workingFolders.some((working) => path.relative(working, dir) === "");
  for (const entry of (searchPath ?? "").split(path.delimiter)) {
    const dir = windows ? entry.replace(/^"(.*)"$/u, "$1") : entry;
    if (!path.isAbsolute(dir) || inWorkingFolder(dir)) continue;
    const candidate = path.join(dir, windows ? "git.exe" : "git");
    try {
      const real = await fs.realpath(candidate);
      if (inWorkingFolder(path.dirname(real))) continue;
      await fs.access(real, constants.X_OK);
      if ((await fs.stat(real)).isFile()) return real;
    } catch {
      // Try the next PATH entry.
    }
  }
  return undefined;
}

/** Run a read-only Git command against a working folder, including untrusted repos. */
export async function runGitRead(
  folder: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<string | undefined> {
  const gitExecutable = await resolveGitExecutable(folder);
  if (gitExecutable === undefined) return undefined;
  const result = await runHermeticGit({
    gitExecutable,
    args: [
      "-C",
      folder,
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.hooksPath=",
      "-c",
      "protocol.allow=never",
      ...args,
    ],
    includeRepoOverrides: false,
    timeoutMs,
  });
  return result.ok ? result.stdout : undefined;
}

export function buildHermeticGitArgs(
  hooksPath: string,
  subcommandArgs: readonly string[],
  platform: NodeJS.Platform = process.platform,
  options: HermeticGitArgsOptions = {},
): string[] {
  const excludesFile =
    options.excludesFile ?? path.join(hooksPath, "empty-excludes");
  const attributesFile =
    options.attributesFile ?? path.join(hooksPath, "empty-attributes");

  const args: string[] = [
    ...(options.useLiteralPathspecs === false ? [] : ["--literal-pathspecs"]),
    "--no-pager",
    "-c",
    `core.hooksPath=${hooksPath}`,
    "-c",
    `core.excludesFile=${excludesFile}`,
    "-c",
    `core.attributesFile=${attributesFile}`,
    "-c",
    "commit.gpgsign=false",
    "-c",
    "tag.gpgsign=false",
    "-c",
    "gpg.program=",
    "-c",
    "core.autocrlf=false",
    "-c",
    "core.safecrlf=false",
    "-c",
    "core.eol=lf",
    "-c",
    "core.quotepath=false",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.untrackedCache=false",
    "-c",
    "core.splitIndex=false",
    "-c",
    "core.editor=false",
    "-c",
    "sequence.editor=false",
    "-c",
    "core.pager=cat",
    "-c",
    "core.sshCommand=false",
    "-c",
    "core.askPass=",
    "-c",
    "credential.helper=",
    "-c",
    "diff.external=",
    "-c",
    "init.templateDir=",
    "-c",
    "commit.template=",
    "-c",
    "user.useConfigOnly=false",
    "-c",
    "protocol.allow=never",
    "-c",
    "protocol.ext.allow=never",
    "-c",
    "protocol.file.allow=never",
    "-c",
    "gc.auto=0",
    "-c",
    "maintenance.auto=false",
    "-c",
    "i18n.commitEncoding=utf-8",
    "-c",
    "core.alternateRefsCommand=",
    "-c",
    "core.alternateRefsPrefixes=",
    "-c",
    "uploadpack.packObjectsHook=",
  ];

  if (platform === "win32") {
    args.push("-c", "core.longpaths=true");
  }

  if (options.extraConfigOverrides !== undefined) {
    for (const override of options.extraConfigOverrides) {
      args.push("-c", override);
    }
  }

  args.push(...subcommandArgs);
  return args;
}

export async function withTempWorkspace<T>(
  action: (workspace: TempGitWorkspace) => Promise<T>,
): Promise<T> {
  let rootDir: string | undefined;
  let workspace: TempGitWorkspace;
  try {
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-git-"));
    const hooksDir = path.join(rootDir, "hooks");
    const emptyExcludesFile = path.join(rootDir, "empty-excludes");
    const emptyAttributesFile = path.join(rootDir, "empty-attributes");
    const tempIndexFile = path.join(rootDir, "index");

    await fs.mkdir(hooksDir);
    await fs.writeFile(emptyExcludesFile, "", "utf8");
    await fs.writeFile(emptyAttributesFile, "", "utf8");

    workspace = {
      rootDir,
      hooksDir,
      emptyExcludesFile,
      emptyAttributesFile,
      tempIndexFile,
    };
  } catch {
    if (rootDir !== undefined) {
      await fs
        .rm(rootDir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 50,
        })
        .catch(() => {});
    }
    throw new GitError({
      code: GIT_ERROR_CODES.GIT_FAILED,
      reason: GIT_FAILURE_REASONS.TEMP_DIR_FAILED,
      message: "Failed to prepare temporary workspace for git operation",
    });
  }

  try {
    return await action(workspace);
  } finally {
    await fs
      .rm(rootDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      })
      .catch(() => {});
  }
}

interface ExecFileErrorShape {
  code?: string | number;
  killed?: boolean;
  signal?: string | null;
  stdout?: string | Buffer;
  stderr?: string | Buffer;
}

function toText(value: string | Buffer | undefined): string {
  if (typeof value === "string") {
    return value;
  }
  if (Buffer.isBuffer(value)) {
    return value.toString("utf8");
  }
  return "";
}

function classifyExecError(
  error: unknown,
  defaultReason: GitFailureReason,
  defaultMessage: string,
): HermeticGitRunMissing | HermeticGitRunFailure {
  const err = (
    typeof error === "object" && error !== null ? error : {}
  ) as ExecFileErrorShape;

  if (err.code === "ENOENT") {
    return { ok: false, missing: true };
  }

  if (err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    return {
      ok: false,
      missing: false,
      error: new GitError({
        code: GIT_ERROR_CODES.GIT_FAILED,
        reason: GIT_FAILURE_REASONS.OUTPUT_TOO_LARGE,
        message: "Git command output exceeded the safety buffer limit",
      }),
    };
  }

  if (err.killed === true || err.code === "ETIMEDOUT") {
    return {
      ok: false,
      missing: false,
      error: new GitError({
        code: GIT_ERROR_CODES.GIT_FAILED,
        reason: GIT_FAILURE_REASONS.TIMEOUT,
        message: "Git command timed out",
      }),
    };
  }

  if (typeof err.code === "number" && Number.isInteger(err.code)) {
    const combinedOutput = `${toText(err.stdout)}\n${toText(err.stderr)}`;
    const isNothingToCommit =
      defaultReason === GIT_FAILURE_REASONS.COMMIT_FAILED &&
      NOTHING_TO_COMMIT_PATTERN.test(combinedOutput);

    return {
      ok: false,
      missing: false,
      error: new GitError({
        code: GIT_ERROR_CODES.GIT_FAILED,
        reason: isNothingToCommit
          ? GIT_FAILURE_REASONS.NOTHING_TO_COMMIT
          : defaultReason,
        exitCode: err.code,
        message: isNothingToCommit
          ? "Nothing to commit for the requested paths"
          : defaultMessage,
      }),
    };
  }

  return {
    ok: false,
    missing: false,
    error: new GitError({
      code: GIT_ERROR_CODES.GIT_FAILED,
      reason: defaultReason,
      message: defaultMessage,
    }),
  };
}

export async function runHermeticGit(
  options: HermeticGitRunOptions,
): Promise<HermeticGitRunResult> {
  const requested = validateGitExecutable(
    options.gitExecutable ?? DEFAULT_GIT_EXECUTABLE,
  );
  const timeoutMs = validatePositiveLimit(
    options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
    "Git timeout must be a positive integer",
  );
  const maxBufferBytes = validatePositiveLimit(
    options.maxBufferBytes ?? DEFAULT_GIT_MAX_BUFFER_BYTES,
    "Git maxBuffer must be a positive integer",
  );

  // A bare name would be looked up in the working folder first on Windows.
  const gitExecutable =
    requested === DEFAULT_GIT_EXECUTABLE
      ? await resolveGitExecutable(options.cwd ?? process.cwd(), options.env)
      : requested;
  if (gitExecutable === undefined) return { ok: false, missing: true };

  const includeRepoOverrides = options.includeRepoOverrides ?? true;
  const env = buildHermeticGitEnv(
    options.env,
    options.identity,
    options.indexFile,
  );
  const failureReason =
    options.failureReason ?? GIT_FAILURE_REASONS.EXEC_FAILED;
  const failureMessage = options.failureMessage ?? "Git command failed";

  const execute = (
    fullArgs: readonly string[],
  ): Promise<HermeticGitRunResult> =>
    new Promise((resolve) => {
      try {
        const child = execFile(
          gitExecutable,
          [...fullArgs],
          {
            cwd: options.cwd,
            env,
            timeout: timeoutMs,
            maxBuffer: maxBufferBytes,
            windowsHide: true,
            encoding: "utf8",
          },
          (error, stdout) => {
            if (error !== null) {
              resolve(classifyExecError(error, failureReason, failureMessage));
              return;
            }
            resolve({ ok: true, stdout });
          },
        );

        const stdinStream = child?.stdin;
        if (stdinStream !== undefined && stdinStream !== null) {
          stdinStream.on("error", () => {
            // Child may exit before reading all stdin; execFile callback reports the exit.
          });
          if (options.stdin !== undefined) {
            if (Buffer.isBuffer(options.stdin)) {
              stdinStream.end(options.stdin);
            } else {
              stdinStream.end(options.stdin, "utf8");
            }
          } else {
            stdinStream.end();
          }
        }
      } catch (error) {
        resolve(classifyExecError(error, failureReason, failureMessage));
      }
    });

  if (!includeRepoOverrides) {
    return execute(options.args);
  }

  if (options.workspace !== undefined) {
    return execute(
      buildHermeticGitArgs(
        options.workspace.hooksDir,
        options.args,
        process.platform,
        {
          excludesFile: options.workspace.emptyExcludesFile,
          attributesFile: options.workspace.emptyAttributesFile,
          extraConfigOverrides: options.extraConfigOverrides,
          useLiteralPathspecs: options.useLiteralPathspecs,
        },
      ),
    );
  }

  if (options.hooksPath !== undefined) {
    return execute(
      buildHermeticGitArgs(options.hooksPath, options.args, process.platform, {
        extraConfigOverrides: options.extraConfigOverrides,
        useLiteralPathspecs: options.useLiteralPathspecs,
      }),
    );
  }

  try {
    return await withTempWorkspace((workspace) =>
      execute(
        buildHermeticGitArgs(
          workspace.hooksDir,
          options.args,
          process.platform,
          {
            excludesFile: workspace.emptyExcludesFile,
            attributesFile: workspace.emptyAttributesFile,
            extraConfigOverrides: options.extraConfigOverrides,
            useLiteralPathspecs: options.useLiteralPathspecs,
          },
        ),
      ),
    );
  } catch (error) {
    if (error instanceof GitError) {
      return { ok: false, missing: false, error };
    }
    return {
      ok: false,
      missing: false,
      error: new GitError({
        code: GIT_ERROR_CODES.GIT_FAILED,
        reason: GIT_FAILURE_REASONS.TEMP_DIR_FAILED,
        message: "Failed to prepare temporary workspace for git operation",
      }),
    };
  }
}
