import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  GIT_ERROR_CODES,
  GIT_FAILURE_REASONS,
  GitError,
  type GitAuthorIdentity,
  type GitFailureReason,
} from "./types.js";
import { hasControlCharacters } from "./validate.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_GIT_EXECUTABLE = "git";
export const DEFAULT_GIT_TIMEOUT_MS = 30_000;
export const DEFAULT_GIT_MAX_BUFFER_BYTES = 4 * 1024 * 1024;

const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";

const STRIPPED_ENV_KEYS: ReadonlySet<string> = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
  "GIT_SUPER_PREFIX",
  "GIT_PREFIX",
  "GIT_CEILING_DIRECTORIES",
  "GIT_CONFIG",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_TEMPLATE_DIR",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_AUTHOR_DATE",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
  "GIT_COMMITTER_DATE",
  "EMAIL",
  "GIT_LITERAL_PATHSPECS",
  "GIT_GLOB_PATHSPECS",
  "GIT_NOGLOB_PATHSPECS",
  "GIT_ICASE_PATHSPECS",
  "GIT_EDITOR",
  "GIT_SEQUENCE_EDITOR",
  "GIT_PAGER",
  "GIT_ASKPASS",
  "SSH_ASKPASS",
  "GIT_TERMINAL_PROMPT",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE",
  "GIT_GRAFT_FILE",
  "GIT_COMMIT_GRAPH",
  "LC_ALL",
  "LANG",
]);

const GIT_CONFIG_ENTRY_PATTERN = /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/;

const NOTHING_TO_COMMIT_PATTERN =
  /nothing to commit|nothing added to commit|no changes added to commit/i;

export interface HermeticGitRunOptions {
  readonly gitExecutable?: string;
  readonly cwd?: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly identity?: GitAuthorIdentity;
  readonly hooksPath?: string;
  readonly includeRepoOverrides?: boolean;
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
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};

  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) {
      continue;
    }
    const upper = key.toUpperCase();
    if (STRIPPED_ENV_KEYS.has(upper) || GIT_CONFIG_ENTRY_PATTERN.test(upper)) {
      continue;
    }
    sanitized[key] = value;
  }

  sanitized.GIT_TERMINAL_PROMPT = "0";
  sanitized.GIT_CONFIG_NOSYSTEM = "1";
  sanitized.GIT_CONFIG_GLOBAL = NULL_DEVICE;
  sanitized.GIT_NO_REPLACE_OBJECTS = "1";
  sanitized.LC_ALL = "C";
  sanitized.LANG = "C";

  if (identity !== undefined) {
    sanitized.GIT_AUTHOR_NAME = identity.name;
    sanitized.GIT_AUTHOR_EMAIL = identity.email;
    sanitized.GIT_COMMITTER_NAME = identity.name;
    sanitized.GIT_COMMITTER_EMAIL = identity.email;
  }

  return sanitized;
}

export function buildHermeticGitArgs(
  hooksPath: string,
  subcommandArgs: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string[] {
  const excludesFile = path.join(hooksPath, "empty-excludes");
  const args: string[] = [
    "--literal-pathspecs",
    "-c",
    `core.hooksPath=${hooksPath}`,
    "-c",
    `core.excludesFile=${excludesFile}`,
    "-c",
    "commit.gpgsign=false",
    "-c",
    "tag.gpgsign=false",
    "-c",
    "core.autocrlf=false",
    "-c",
    "core.safecrlf=false",
    "-c",
    "core.quotepath=false",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "init.templateDir=",
    "-c",
    "commit.template=",
    "-c",
    "user.useConfigOnly=false",
  ];

  if (platform === "win32") {
    args.push("-c", "core.longpaths=true");
  }

  args.push(...subcommandArgs);
  return args;
}

export async function withEmptyHooksDir<T>(
  action: (hooksDir: string) => Promise<T>,
): Promise<T> {
  const hooksDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "memoir-git-hooks-"),
  );
  try {
    return await action(hooksDir);
  } finally {
    await fs.rm(hooksDir, { recursive: true, force: true }).catch(() => {});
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
  const gitExecutable = validateGitExecutable(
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

  const includeRepoOverrides = options.includeRepoOverrides ?? true;
  const env = buildHermeticGitEnv(options.env, options.identity);
  const failureReason =
    options.failureReason ?? GIT_FAILURE_REASONS.EXEC_FAILED;
  const failureMessage = options.failureMessage ?? "Git command failed";

  const execute = async (
    fullArgs: readonly string[],
  ): Promise<HermeticGitRunResult> => {
    try {
      const result = await execFileAsync(gitExecutable, [...fullArgs], {
        cwd: options.cwd,
        env,
        timeout: timeoutMs,
        maxBuffer: maxBufferBytes,
        windowsHide: true,
        encoding: "utf8",
      });
      return { ok: true, stdout: result.stdout };
    } catch (error) {
      return classifyExecError(error, failureReason, failureMessage);
    }
  };

  if (!includeRepoOverrides) {
    return execute(options.args);
  }

  if (options.hooksPath !== undefined) {
    return execute(buildHermeticGitArgs(options.hooksPath, options.args));
  }

  return withEmptyHooksDir((hooksDir) =>
    execute(buildHermeticGitArgs(hooksDir, options.args)),
  );
}
