import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EVAL_ERROR_CODES, EvalError, extractSafeOsCode } from "./errors.js";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const WINDOWS_RESERVED_DEVICE_RE =
  /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9]|conin\$|conout\$)$/i;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

interface ParsedCanonicalPath {
  readonly root: string;
  readonly segments: readonly string[];
}

/**
 * Resolves the repository root whether running from `scripts/eval/*.ts`
 * or from the compiled CLI under `dist/eval/scripts/eval/*.js`.
 */
export function resolveRepoRoot(moduleDir: string = MODULE_DIR): string {
  const dirName = path.basename(moduleDir);
  const parentDir = path.dirname(moduleDir);
  const parentName = path.basename(parentDir);

  if (dirName === "eval" && parentName === "scripts") {
    const grandParent = path.dirname(parentDir);
    const greatGrandParent = path.dirname(grandParent);
    if (
      path.basename(grandParent) === "eval" &&
      path.basename(greatGrandParent) === "dist"
    ) {
      return path.dirname(greatGrandParent);
    }
    return grandParent;
  }

  return path.resolve(moduleDir, "..", "..");
}

export function defaultEvalsDir(moduleDir: string = MODULE_DIR): string {
  return path.join(resolveRepoRoot(moduleDir), "evals");
}

function stripWindowsDevicePrefix(targetPath: string): string {
  if (/^\\\\[?.]\\UNC\\/i.test(targetPath)) {
    return `\\\\${targetPath.slice(8)}`;
  }
  if (/^\\\\[?.]\\[a-zA-Z]:[\\/]/i.test(targetPath)) {
    return targetPath.slice(4);
  }
  if (/^\\\\[?.]\\[a-zA-Z]:$/i.test(targetPath)) {
    return `${targetPath.slice(4)}\\`;
  }
  return targetPath;
}

function parseCanonicalPath(targetPath: string): ParsedCanonicalPath {
  if (process.platform === "win32") {
    const stripped = stripWindowsDevicePrefix(targetPath);
    const resolved = stripWindowsDevicePrefix(path.win32.resolve(stripped));
    const parsed = path.win32.parse(resolved);
    const root = parsed.root.replace(/\//g, "\\").toLowerCase();
    const remainder = resolved.slice(parsed.root.length);
    const segments = remainder
      .split(/[\\/]+/)
      .filter((segment) => segment.length > 0)
      .map((segment) => segment.toLowerCase());
    return { root, segments };
  }

  const resolved = path.posix.resolve(targetPath);
  const parsed = path.posix.parse(resolved);
  const remainder = resolved.slice(parsed.root.length);
  const segments = remainder.split("/").filter((segment) => segment.length > 0);
  return { root: parsed.root, segments };
}

export function areCanonicalPathsEqual(
  leftPath: string,
  rightPath: string,
): boolean {
  const left = parseCanonicalPath(leftPath);
  const right = parseCanonicalPath(rightPath);
  if (
    left.root !== right.root ||
    left.segments.length !== right.segments.length
  ) {
    return false;
  }
  for (let index = 0; index < left.segments.length; index += 1) {
    if (left.segments[index] !== right.segments[index]) {
      return false;
    }
  }
  return true;
}

export function isPathInsideOrEqual(
  candidatePath: string,
  rootPath: string,
): boolean {
  const candidate = parseCanonicalPath(candidatePath);
  const root = parseCanonicalPath(rootPath);
  if (
    candidate.root !== root.root ||
    candidate.segments.length < root.segments.length
  ) {
    return false;
  }
  for (let index = 0; index < root.segments.length; index += 1) {
    if (candidate.segments[index] !== root.segments[index]) {
      return false;
    }
  }
  return true;
}

export function hasCanonicalPathSegment(
  targetPath: string,
  segmentName: string,
): boolean {
  const parsed = parseCanonicalPath(targetPath);
  const target =
    process.platform === "win32" ? segmentName.toLowerCase() : segmentName;
  return parsed.segments.some((segment) => segment === target);
}

function isUnsafePathComponent(segment: string): boolean {
  if (segment.includes(":")) {
    return true;
  }
  if (segment === "." || segment === "..") {
    return false;
  }
  if (/[. ]$/.test(segment)) {
    return true;
  }
  const stem = (segment.split(".")[0] ?? "").trimEnd();
  if (WINDOWS_RESERVED_DEVICE_RE.test(stem)) {
    return true;
  }
  return false;
}

function validateReportPathSyntax(reportPath: string): void {
  if (
    typeof reportPath !== "string" ||
    reportPath.trim().length === 0 ||
    CONTROL_CHAR_RE.test(reportPath)
  ) {
    throw new EvalError({
      code: EVAL_ERROR_CODES.REPORT_PATH_FORBIDDEN,
      message: "Report destination path is invalid",
    });
  }

  // Reject Win32 device namespace paths (\\.\...) outright.
  if (/^\\\\\.\\/i.test(reportPath)) {
    throw new EvalError({
      code: EVAL_ERROR_CODES.REPORT_PATH_FORBIDDEN,
      message: "Report destination path uses a forbidden device prefix",
    });
  }

  // Reject trailing path separators (cannot name a new file).
  if (/[\\/]$/.test(reportPath)) {
    throw new EvalError({
      code: EVAL_ERROR_CODES.REPORT_PATH_FORBIDDEN,
      message: "Report destination must name a file, not a directory",
    });
  }

  let inspectable = reportPath;
  if (/^\\\\\?\\UNC\\/i.test(inspectable)) {
    inspectable = inspectable.slice(8);
  } else if (/^\\\\\?\\/i.test(inspectable)) {
    inspectable = inspectable.slice(4);
  }

  // On Windows, a single leading drive root (e.g. C:\ or C:/) is valid;
  // any other colon (including drive-relative C:foo or NTFS streams name:stream) is rejected.
  if (process.platform === "win32" && /^[a-zA-Z]:[\\/]/.test(inspectable)) {
    inspectable = inspectable.slice(2);
  }

  const rawSegments = inspectable
    .split(/[\\/]+/)
    .filter((segment) => segment.length > 0);

  if (rawSegments.length === 0) {
    throw new EvalError({
      code: EVAL_ERROR_CODES.REPORT_PATH_FORBIDDEN,
      message: "Report destination path is invalid",
    });
  }

  const finalSegment = rawSegments[rawSegments.length - 1]!;
  if (finalSegment === "." || finalSegment === "..") {
    throw new EvalError({
      code: EVAL_ERROR_CODES.REPORT_PATH_FORBIDDEN,
      message: "Report destination must name a file, not a directory",
    });
  }

  for (const segment of rawSegments) {
    if (isUnsafePathComponent(segment)) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.REPORT_PATH_FORBIDDEN,
        message: "Report destination contains a forbidden path component",
      });
    }
  }
}

async function canonicalizeWithMissingTail(
  targetPath: string,
): Promise<string> {
  const resolved = path.resolve(targetPath);
  const missingSegments: string[] = [];
  let current = resolved;

  while (true) {
    try {
      const realCurrent = await fs.realpath(current);
      if (missingSegments.length === 0) {
        return realCurrent;
      }
      return path.join(realCurrent, ...missingSegments.reverse());
    } catch (error) {
      const osCode = extractSafeOsCode(error);
      if (osCode !== "ENOENT" && osCode !== "ENOTDIR") {
        throw new EvalError({
          code: EVAL_ERROR_CODES.REPORT_WRITE_FAILED,
          ...(osCode !== undefined ? { osCode } : {}),
          message: "Failed to resolve report destination path",
        });
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      missingSegments.push(path.basename(current));
      current = parent;
    }
  }
}

async function expandForbiddenRoots(
  evalsRoots: readonly string[],
): Promise<string[]> {
  const roots = new Set<string>();
  for (const root of evalsRoots) {
    const resolved = path.resolve(root);
    roots.add(resolved);
    try {
      const real = await fs.realpath(resolved);
      roots.add(real);
    } catch {
      const canonical = await canonicalizeWithMissingTail(resolved).catch(
        () => resolved,
      );
      roots.add(canonical);
    }
  }
  return [...roots];
}

function assertOutsideForbiddenRoots(
  candidatePath: string,
  forbiddenRoots: readonly string[],
): void {
  for (const root of forbiddenRoots) {
    if (isPathInsideOrEqual(candidatePath, root)) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.REPORT_PATH_FORBIDDEN,
        message: "Report destination must resolve outside evals/",
      });
    }
  }
}

async function inspectExistingDestination(
  targetPath: string,
  forbiddenRoots: readonly string[],
): Promise<void> {
  let existingLstat: Awaited<ReturnType<typeof fs.lstat>> | null = null;
  try {
    existingLstat = await fs.lstat(targetPath);
  } catch (error) {
    const osCode = extractSafeOsCode(error);
    if (osCode !== "ENOENT" && osCode !== "ENOTDIR") {
      throw new EvalError({
        code: EVAL_ERROR_CODES.REPORT_WRITE_FAILED,
        ...(osCode !== undefined ? { osCode } : {}),
        message: "Failed to inspect report destination",
      });
    }
  }

  if (existingLstat !== null) {
    if (existingLstat.isSymbolicLink()) {
      try {
        const linkTarget = await fs.readlink(targetPath);
        const resolvedLinkTarget = path.resolve(
          path.dirname(targetPath),
          linkTarget,
        );
        assertOutsideForbiddenRoots(resolvedLinkTarget, forbiddenRoots);
        const canonicalLinkTarget =
          await canonicalizeWithMissingTail(resolvedLinkTarget);
        assertOutsideForbiddenRoots(canonicalLinkTarget, forbiddenRoots);
      } catch (error) {
        if (error instanceof EvalError) {
          throw error;
        }
      }
      try {
        const realTarget = await fs.realpath(targetPath);
        assertOutsideForbiddenRoots(realTarget, forbiddenRoots);
      } catch (error) {
        if (error instanceof EvalError) {
          throw error;
        }
      }
    }
    throw new EvalError({
      code: EVAL_ERROR_CODES.REPORT_ALREADY_EXISTS,
      message: "Report destination already exists",
    });
  }
}

export interface VerifiedReportDestination {
  readonly verifiedTarget: string;
  readonly realParentDir: string;
  readonly forbiddenRoots: readonly string[];
}

/**
 * Performs read-only pre-flight checks verifying that `reportPath` is syntactically
 * safe (no NTFS streams, trailing dots/spaces, or Windows reserved device names),
 * resolves outside `evals/` component by component, has an existing real parent
 * directory, and does not already exist (including files, directories, symlinks,
 * and hard links). Creates no files or directories.
 */
export async function assertReportDestinationAllowed(
  reportPath: string,
  evalsRoots: readonly string[],
): Promise<VerifiedReportDestination> {
  validateReportPathSyntax(reportPath);

  const resolvedTarget = path.resolve(reportPath);
  const forbiddenRoots = await expandForbiddenRoots(evalsRoots);

  // 1. Lexical component-by-component containment check against resolved & real evals roots.
  assertOutsideForbiddenRoots(resolvedTarget, forbiddenRoots);

  // 2. Check existing entry at the exact target with lstat (catches dangling symlinks,
  //    regular files, directories, and hard links).
  await inspectExistingDestination(resolvedTarget, forbiddenRoots);

  // 3. Resolve symlinks and junctions along all existing ancestors before checking parent existence
  //    so paths like <link-to-evals>/missing/report.json fail with REPORT_PATH_FORBIDDEN.
  const canonicalTarget = await canonicalizeWithMissingTail(resolvedTarget);
  assertOutsideForbiddenRoots(canonicalTarget, forbiddenRoots);

  // 4. Require an existing parent directory and pin its canonical realpath.
  const parentDir = path.dirname(resolvedTarget);
  let realParentDir: string;
  try {
    realParentDir = await fs.realpath(parentDir);
  } catch (error) {
    const osCode = extractSafeOsCode(error);
    throw new EvalError({
      code: EVAL_ERROR_CODES.REPORT_WRITE_FAILED,
      ...(osCode !== undefined ? { osCode } : {}),
      message:
        osCode === "ENOENT" || osCode === "ENOTDIR"
          ? "Report parent directory does not exist"
          : "Failed to resolve report parent directory",
    });
  }

  let parentStat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    parentStat = await fs.stat(realParentDir);
  } catch (error) {
    const osCode = extractSafeOsCode(error);
    throw new EvalError({
      code: EVAL_ERROR_CODES.REPORT_WRITE_FAILED,
      ...(osCode !== undefined ? { osCode } : {}),
      message: "Failed to inspect report parent directory",
    });
  }

  if (!parentStat.isDirectory()) {
    throw new EvalError({
      code: EVAL_ERROR_CODES.REPORT_WRITE_FAILED,
      message: "Report parent path is not a directory",
    });
  }

  assertOutsideForbiddenRoots(realParentDir, forbiddenRoots);

  const fileName = path.basename(resolvedTarget);
  if (
    fileName.length === 0 ||
    fileName === "." ||
    fileName === ".." ||
    /[\\/]/.test(fileName) ||
    isUnsafePathComponent(fileName)
  ) {
    throw new EvalError({
      code: EVAL_ERROR_CODES.REPORT_PATH_FORBIDDEN,
      message: "Report destination file name is forbidden",
    });
  }

  const verifiedTarget = path.join(realParentDir, fileName);
  assertOutsideForbiddenRoots(verifiedTarget, forbiddenRoots);

  // 5. Re-check the pinned canonical destination inside the verified real parent directory.
  await inspectExistingDestination(verifiedTarget, forbiddenRoots);

  return { verifiedTarget, realParentDir, forbiddenRoots };
}

/**
 * Validates that `reportPath` resolves outside `evals/`, has an existing real
 * parent directory, does not already exist, and writes the UTF-8 LF report
 * exclusively inside the verified real parent directory. Creates no directories,
 * and cleans up only the verified file it created if a write error occurs.
 */
export async function validateAndWriteReportFile(
  reportPath: string,
  content: string,
  evalsRoots: readonly string[],
): Promise<void> {
  const { verifiedTarget, realParentDir, forbiddenRoots } =
    await assertReportDestinationAllowed(reportPath, evalsRoots);

  // Re-verify the real parent directory immediately before opening.
  let recheckedParentDir: string;
  try {
    recheckedParentDir = await fs.realpath(realParentDir);
  } catch (error) {
    const osCode = extractSafeOsCode(error);
    throw new EvalError({
      code: EVAL_ERROR_CODES.REPORT_WRITE_FAILED,
      ...(osCode !== undefined ? { osCode } : {}),
      message: "Failed to verify report parent directory",
    });
  }

  if (!areCanonicalPathsEqual(recheckedParentDir, realParentDir)) {
    throw new EvalError({
      code: EVAL_ERROR_CODES.REPORT_PATH_FORBIDDEN,
      message: "Report parent directory changed during validation",
    });
  }
  assertOutsideForbiddenRoots(verifiedTarget, forbiddenRoots);

  // Exclusive create inside the verified real parent directory; never follow symlinks.
  const normalizedContent = content.replace(/\r\n/g, "\n");
  const openFlags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW ?? 0);

  let handle: fs.FileHandle;
  try {
    handle = await fs.open(verifiedTarget, openFlags, 0o600);
  } catch (error) {
    const osCode = extractSafeOsCode(error);
    if (osCode === "EEXIST") {
      throw new EvalError({
        code: EVAL_ERROR_CODES.REPORT_ALREADY_EXISTS,
        osCode,
        message: "Report destination already exists",
      });
    }
    if (osCode === "ELOOP") {
      throw new EvalError({
        code: EVAL_ERROR_CODES.REPORT_PATH_FORBIDDEN,
        osCode,
        message: "Report destination must not be a symbolic link",
      });
    }
    throw new EvalError({
      code: EVAL_ERROR_CODES.REPORT_WRITE_FAILED,
      ...(osCode !== undefined ? { osCode } : {}),
      message: "Failed to open report destination",
    });
  }

  let createdStat: Awaited<ReturnType<fs.FileHandle["stat"]>> | null = null;
  let writeError: EvalError | null = null;
  try {
    createdStat = await handle.stat({ bigint: true });
    if (!createdStat.isFile() || createdStat.nlink !== 1n) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.REPORT_WRITE_FAILED,
        message:
          "Opened report destination is not a newly created regular file",
      });
    }
    await handle.writeFile(normalizedContent, "utf8");
    await handle.sync();
  } catch (error) {
    if (error instanceof EvalError) {
      writeError = error;
    } else {
      const osCode = extractSafeOsCode(error);
      writeError = new EvalError({
        code: EVAL_ERROR_CODES.REPORT_WRITE_FAILED,
        ...(osCode !== undefined ? { osCode } : {}),
        message: "Failed to write report file",
      });
    }
  } finally {
    try {
      await handle.close();
    } catch (closeError) {
      if (writeError === null) {
        const osCode = extractSafeOsCode(closeError);
        writeError = new EvalError({
          code: EVAL_ERROR_CODES.REPORT_WRITE_FAILED,
          ...(osCode !== undefined ? { osCode } : {}),
          message: "Failed to close report file",
        });
      }
    }
  }

  if (writeError !== null) {
    if (createdStat !== null) {
      try {
        const currentStat = await fs.lstat(verifiedTarget, { bigint: true });
        if (
          currentStat.isFile() &&
          !currentStat.isSymbolicLink() &&
          currentStat.dev === createdStat.dev &&
          currentStat.ino === createdStat.ino
        ) {
          await fs.unlink(verifiedTarget);
        }
      } catch {
        // Ignore cleanup errors on already-removed or replaced files.
      }
    }
    throw writeError;
  }
}
