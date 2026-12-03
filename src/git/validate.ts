import fs from "node:fs/promises";
import path from "node:path";
import {
  isValidId,
  isValidSlug,
  isValidStatus,
  isValidWriter,
} from "../store/index.js";
import {
  GIT_ERROR_CODES,
  GIT_FAILURE_REASONS,
  GitError,
  IMPORTER_IDS,
  RESERVED_WRITERS,
  type ImportCounts,
  type ImporterId,
  type SaveMemoryStatus,
} from "./types.js";

export const DETECTOR_FLAG_PATTERN = /^[a-z0-9](?:[a-z0-9_:-]{0,62}[a-z0-9])?$/;

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const NTFS_DOTGIT_SHORTNAME_PATTERN = /^git~\d+$/i;

function isGitMetaSegment(segment: string): boolean {
  const trimmed = segment.replace(/[. ]+$/g, "");
  return (
    trimmed.toLowerCase() === ".git" ||
    NTFS_DOTGIT_SHORTNAME_PATTERN.test(trimmed)
  );
}

const RESERVED_WRITER_SET: ReadonlySet<string> = new Set(RESERVED_WRITERS);
const IMPORTER_ID_SET: ReadonlySet<string> = new Set(IMPORTER_IDS);

export interface ResolvedStorePath {
  readonly absolutePath: string;
  readonly repoRelativePath: string;
}

export interface InspectedStorePath extends ResolvedStorePath {
  readonly exists: boolean;
}

export function hasControlCharacters(value: string): boolean {
  return CONTROL_CHAR_PATTERN.test(value);
}

export function isReservedWriter(value: string): boolean {
  return RESERVED_WRITER_SET.has(value);
}

export function isValidImporterId(value: string): value is ImporterId {
  return IMPORTER_ID_SET.has(value) && isValidWriter(value);
}

export function isValidDetectorFlag(value: string): boolean {
  return DETECTOR_FLAG_PATTERN.test(value);
}

export function assertSafeNonOptionString(
  value: unknown,
  message: string,
): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.startsWith("-") ||
    hasControlCharacters(value)
  ) {
    throw new GitError({
      code: GIT_ERROR_CODES.INVALID_GIT_INPUT,
      reason: GIT_FAILURE_REASONS.INVALID_METADATA,
      message,
    });
  }
  return value;
}

export function assertValidWriter(
  value: unknown,
  options: { readonly allowReserved?: boolean } = {},
): string {
  if (typeof value !== "string" || !isValidWriter(value)) {
    throw new GitError({
      code: GIT_ERROR_CODES.INVALID_GIT_INPUT,
      reason: GIT_FAILURE_REASONS.INVALID_METADATA,
      message: "Invalid git writer identifier",
    });
  }
  if (!options.allowReserved && isReservedWriter(value)) {
    throw new GitError({
      code: GIT_ERROR_CODES.INVALID_GIT_INPUT,
      reason: GIT_FAILURE_REASONS.INVALID_METADATA,
      message: "Reserved writer identifier is not allowed for this operation",
    });
  }
  return value;
}

export function assertValidImporterId(value: unknown): ImporterId {
  if (typeof value !== "string" || !isValidImporterId(value)) {
    throw new GitError({
      code: GIT_ERROR_CODES.INVALID_GIT_INPUT,
      reason: GIT_FAILURE_REASONS.INVALID_METADATA,
      message: "Invalid importer identifier",
    });
  }
  return value;
}

export function assertValidProject(value: unknown): string {
  if (typeof value !== "string" || !isValidSlug(value)) {
    throw new GitError({
      code: GIT_ERROR_CODES.INVALID_GIT_INPUT,
      reason: GIT_FAILURE_REASONS.INVALID_METADATA,
      message: "Invalid project slug",
    });
  }
  return value;
}

export function assertValidMemoryId(value: unknown): string {
  if (typeof value !== "string" || !isValidId(value)) {
    throw new GitError({
      code: GIT_ERROR_CODES.INVALID_GIT_INPUT,
      reason: GIT_FAILURE_REASONS.INVALID_METADATA,
      message: "Invalid memory identifier",
    });
  }
  return value;
}

export function assertValidSaveStatus(value: unknown): SaveMemoryStatus {
  if (
    typeof value !== "string" ||
    !isValidStatus(value) ||
    value === "review"
  ) {
    throw new GitError({
      code: GIT_ERROR_CODES.INVALID_GIT_INPUT,
      reason: GIT_FAILURE_REASONS.INVALID_METADATA,
      message: "Invalid memory status for this commit operation",
    });
  }
  return value;
}

export function assertValidFlags(
  flags: unknown,
  options: { readonly allowNonEmpty: boolean },
): readonly string[] {
  if (flags === undefined) {
    return [];
  }
  if (!Array.isArray(flags)) {
    throw new GitError({
      code: GIT_ERROR_CODES.INVALID_GIT_INPUT,
      reason: GIT_FAILURE_REASONS.INVALID_FLAG,
      message: "Flags must be an array of valid detector labels",
    });
  }
  if (!options.allowNonEmpty && flags.length > 0) {
    throw new GitError({
      code: GIT_ERROR_CODES.INVALID_GIT_INPUT,
      reason: GIT_FAILURE_REASONS.INVALID_FLAG,
      message: "Flags must be empty when status is active",
    });
  }
  const validated: string[] = [];
  for (const item of flags) {
    if (typeof item !== "string" || !isValidDetectorFlag(item)) {
      throw new GitError({
        code: GIT_ERROR_CODES.INVALID_GIT_INPUT,
        reason: GIT_FAILURE_REASONS.INVALID_FLAG,
        message: "Invalid safety detector flag label",
      });
    }
    validated.push(item);
  }
  return validated;
}

export function assertNonNegativeCount(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new GitError({
      code: GIT_ERROR_CODES.INVALID_GIT_INPUT,
      reason: GIT_FAILURE_REASONS.INVALID_COUNT,
      message: "Commit count must be a non-negative integer",
    });
  }
  return value;
}

export function assertPositiveCount(value: unknown): number {
  const count = assertNonNegativeCount(value);
  if (count < 1) {
    throw new GitError({
      code: GIT_ERROR_CODES.INVALID_GIT_INPUT,
      reason: GIT_FAILURE_REASONS.INVALID_COUNT,
      message: "Commit count must be a positive integer",
    });
  }
  return count;
}

export function assertValidImportCounts(counts: unknown): ImportCounts {
  if (typeof counts !== "object" || counts === null) {
    throw new GitError({
      code: GIT_ERROR_CODES.INVALID_GIT_INPUT,
      reason: GIT_FAILURE_REASONS.INVALID_COUNT,
      message: "Import counts must be an object with tier counts",
    });
  }
  const record = counts as Record<string, unknown>;
  return {
    active: assertNonNegativeCount(record.active),
    flagged: assertNonNegativeCount(record.flagged),
    review: assertNonNegativeCount(record.review),
    refused: assertNonNegativeCount(record.refused),
  };
}

export function assertValidStorePath(storePath: unknown): string {
  if (
    typeof storePath !== "string" ||
    storePath.trim().length === 0 ||
    hasControlCharacters(storePath)
  ) {
    throw new GitError({
      code: GIT_ERROR_CODES.INVALID_GIT_PATH,
      reason: GIT_FAILURE_REASONS.INVALID_STORE_PATH,
      message: "Invalid store directory path",
    });
  }
  return path.resolve(storePath);
}

function normalizePathForCompare(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" || process.platform === "darwin"
    ? resolved.toLowerCase()
    : resolved;
}

export function isPathInsideRoot(
  rootPath: string,
  candidatePath: string,
): boolean {
  const normalizedRoot = normalizePathForCompare(rootPath);
  const normalizedCandidate = normalizePathForCompare(candidatePath);
  const rel = path.relative(normalizedRoot, normalizedCandidate);
  return (
    rel.length > 0 &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

export function resolveStoreFilePath(
  storePath: string,
  filePath: unknown,
): ResolvedStorePath {
  const resolvedStore = assertValidStorePath(storePath);

  if (
    typeof filePath !== "string" ||
    filePath.trim().length === 0 ||
    hasControlCharacters(filePath)
  ) {
    throw new GitError({
      code: GIT_ERROR_CODES.INVALID_GIT_PATH,
      reason: GIT_FAILURE_REASONS.PATH_OUTSIDE_STORE,
      message: "Invalid file path for git operation",
    });
  }

  const absolutePath = path.isAbsolute(filePath)
    ? path.resolve(filePath)
    : path.resolve(resolvedStore, filePath);

  const rel = path.relative(resolvedStore, absolutePath);
  if (
    rel.length === 0 ||
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    throw new GitError({
      code: GIT_ERROR_CODES.INVALID_GIT_PATH,
      reason: GIT_FAILURE_REASONS.PATH_OUTSIDE_STORE,
      message: "Target file path escapes the memory store",
    });
  }

  const segments = rel.split(path.sep);
  if (segments.length === 0) {
    throw new GitError({
      code: GIT_ERROR_CODES.INVALID_GIT_PATH,
      reason: GIT_FAILURE_REASONS.PATH_OUTSIDE_STORE,
      message: "Target file path escapes the memory store",
    });
  }

  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment === "." ||
      segment === ".." ||
      hasControlCharacters(segment)
    ) {
      throw new GitError({
        code: GIT_ERROR_CODES.INVALID_GIT_PATH,
        reason: GIT_FAILURE_REASONS.PATH_OUTSIDE_STORE,
        message: "Target file path contains an invalid segment",
      });
    }
    if (isGitMetaSegment(segment)) {
      throw new GitError({
        code: GIT_ERROR_CODES.INVALID_GIT_PATH,
        reason: GIT_FAILURE_REASONS.PATH_IN_GIT_DIR,
        message: "Target file path cannot reside under .git",
      });
    }
  }

  const repoRelativePath = segments.join("/");
  if (repoRelativePath.startsWith("-")) {
    throw new GitError({
      code: GIT_ERROR_CODES.INVALID_GIT_PATH,
      reason: GIT_FAILURE_REASONS.PATH_OUTSIDE_STORE,
      message: "Target file path cannot begin with a dash",
    });
  }

  return {
    absolutePath,
    repoRelativePath,
  };
}

function extractOsCode(error: unknown): string | undefined {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
  ) {
    return (error as { code: string }).code;
  }
  return undefined;
}

export async function assertStoreDirectoryExists(
  storePath: string,
): Promise<string> {
  const resolvedStore = assertValidStorePath(storePath);
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(resolvedStore);
  } catch {
    throw new GitError({
      code: GIT_ERROR_CODES.INVALID_GIT_PATH,
      reason: GIT_FAILURE_REASONS.INVALID_STORE_PATH,
      message: "Store directory does not exist or is not accessible",
    });
  }
  if (!stat.isDirectory()) {
    throw new GitError({
      code: GIT_ERROR_CODES.INVALID_GIT_PATH,
      reason: GIT_FAILURE_REASONS.INVALID_STORE_PATH,
      message: "Store path is not a directory",
    });
  }
  return resolvedStore;
}

export async function inspectStoreFilePath(
  storePath: string,
  filePath: unknown,
): Promise<InspectedStorePath> {
  const resolvedStore = assertValidStorePath(storePath);
  const resolved = resolveStoreFilePath(resolvedStore, filePath);

  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    stat = await fs.lstat(resolved.absolutePath);
  } catch (error) {
    if (extractOsCode(error) === "ENOENT") {
      return { ...resolved, exists: false };
    }
    throw new GitError({
      code: GIT_ERROR_CODES.INVALID_GIT_PATH,
      reason: GIT_FAILURE_REASONS.NOT_A_FILE,
      message: "Target path could not be inspected",
    });
  }

  if (stat.isSymbolicLink()) {
    throw new GitError({
      code: GIT_ERROR_CODES.INVALID_GIT_PATH,
      reason: GIT_FAILURE_REASONS.SYMLINK_NOT_ALLOWED,
      message: "Symbolic links are not allowed as commit targets",
    });
  }
  if (!stat.isFile()) {
    throw new GitError({
      code: GIT_ERROR_CODES.INVALID_GIT_PATH,
      reason: GIT_FAILURE_REASONS.NOT_A_FILE,
      message: "Target path must be a regular file, not a directory",
    });
  }

  let realStore: string;
  let realTarget: string;
  try {
    realStore = await fs.realpath(resolvedStore);
    realTarget = await fs.realpath(resolved.absolutePath);
  } catch {
    throw new GitError({
      code: GIT_ERROR_CODES.INVALID_GIT_PATH,
      reason: GIT_FAILURE_REASONS.PATH_OUTSIDE_STORE,
      message: "Target path could not be resolved inside the store",
    });
  }

  if (!isPathInsideRoot(realStore, realTarget)) {
    throw new GitError({
      code: GIT_ERROR_CODES.INVALID_GIT_PATH,
      reason: GIT_FAILURE_REASONS.PATH_OUTSIDE_STORE,
      message: "Target file resolves outside the memory store",
    });
  }

  const realRel = path.relative(realStore, realTarget);
  const realSegments = realRel.split(path.sep);
  for (const segment of realSegments) {
    if (isGitMetaSegment(segment)) {
      throw new GitError({
        code: GIT_ERROR_CODES.INVALID_GIT_PATH,
        reason: GIT_FAILURE_REASONS.PATH_IN_GIT_DIR,
        message: "Target file resolves under .git",
      });
    }
  }

  const canonicalRepoRelativePath = realSegments.join("/");
  if (canonicalRepoRelativePath !== resolved.repoRelativePath) {
    throw new GitError({
      code: GIT_ERROR_CODES.INVALID_GIT_PATH,
      reason: GIT_FAILURE_REASONS.PATH_OUTSIDE_STORE,
      message: "Target file path does not match canonical store path",
    });
  }

  return { ...resolved, exists: true };
}
