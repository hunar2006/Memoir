import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EVAL_ERROR_CODES, EvalError, extractSafeOsCode } from "./errors.js";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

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
  return targetPath;
}

function normalizeForContainment(targetPath: string): string {
  if (process.platform === "win32") {
    const stripped = stripWindowsDevicePrefix(targetPath);
    return stripWindowsDevicePrefix(path.resolve(stripped)).toLowerCase();
  }
  return path.resolve(targetPath);
}

export function isPathInsideOrEqual(
  candidatePath: string,
  rootPath: string,
): boolean {
  const normalizedCandidate = normalizeForContainment(candidatePath);
  const normalizedRoot = normalizeForContainment(rootPath);
  const rel = path.relative(normalizedRoot, normalizedCandidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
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

/**
 * Performs read-only pre-flight checks verifying that `reportPath` resolves outside
 * `evals/` (including via `..`, case differences on Windows, device prefixes, symlinks,
 * and junctions) and does not already exist (including files, directories, symlinks,
 * and hard links). Creates no files or directories.
 */
export async function assertReportDestinationAllowed(
  reportPath: string,
  evalsRoots: readonly string[],
): Promise<{
  readonly resolvedTarget: string;
  readonly forbiddenRoots: readonly string[];
}> {
  if (
    typeof reportPath !== "string" ||
    reportPath.trim().length === 0 ||
    reportPath.includes("\0")
  ) {
    throw new EvalError({
      code: EVAL_ERROR_CODES.REPORT_PATH_FORBIDDEN,
      message: "Report destination path is invalid",
    });
  }

  const resolvedTarget = path.resolve(reportPath);
  const forbiddenRoots = await expandForbiddenRoots(evalsRoots);

  // 1. Lexical containment check against both resolved and real evals roots.
  assertOutsideForbiddenRoots(resolvedTarget, forbiddenRoots);

  // 2. Check existing entry at the exact target with lstat (catches dangling symlinks,
  //    regular files, directories, and hard links).
  let existingLstat: Awaited<ReturnType<typeof fs.lstat>> | null = null;
  try {
    existingLstat = await fs.lstat(resolvedTarget);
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
        const linkTarget = await fs.readlink(resolvedTarget);
        const resolvedLinkTarget = path.resolve(
          path.dirname(resolvedTarget),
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
        const realTarget = await fs.realpath(resolvedTarget);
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

  // 3. Resolve symlinks and junctions along all existing ancestors.
  const canonicalTarget = await canonicalizeWithMissingTail(resolvedTarget);
  assertOutsideForbiddenRoots(canonicalTarget, forbiddenRoots);

  return { resolvedTarget, forbiddenRoots };
}

/**
 * Validates that `reportPath` resolves outside `evals/` (including via `..`,
 * case differences on Windows, symlinks, and junctions), does not already exist
 * (including regular files, directories, symlinks, and hard links), and writes
 * the UTF-8 LF report exclusively using `wx` flags.
 */
export async function validateAndWriteReportFile(
  reportPath: string,
  content: string,
  evalsRoots: readonly string[],
): Promise<void> {
  const { resolvedTarget, forbiddenRoots } =
    await assertReportDestinationAllowed(reportPath, evalsRoots);

  // 4. Create parent directory if needed, then re-verify realpath of parent.
  const parentDir = path.dirname(resolvedTarget);
  try {
    await fs.mkdir(parentDir, { recursive: true });
  } catch (error) {
    const osCode = extractSafeOsCode(error);
    throw new EvalError({
      code: EVAL_ERROR_CODES.REPORT_WRITE_FAILED,
      ...(osCode !== undefined ? { osCode } : {}),
      message: "Failed to create report directory",
    });
  }

  let realParentDir: string;
  try {
    realParentDir = await fs.realpath(parentDir);
  } catch (error) {
    const osCode = extractSafeOsCode(error);
    throw new EvalError({
      code: EVAL_ERROR_CODES.REPORT_WRITE_FAILED,
      ...(osCode !== undefined ? { osCode } : {}),
      message: "Failed to verify report directory",
    });
  }
  assertOutsideForbiddenRoots(
    path.join(realParentDir, path.basename(resolvedTarget)),
    forbiddenRoots,
  );

  // 5. Exclusive create (O_CREAT | O_EXCL | O_WRONLY) so existing files/links are never overwritten.
  const normalizedContent = content.replace(/\r\n/g, "\n");
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(resolvedTarget, "wx");
  } catch (error) {
    const osCode = extractSafeOsCode(error);
    if (osCode === "EEXIST") {
      throw new EvalError({
        code: EVAL_ERROR_CODES.REPORT_ALREADY_EXISTS,
        osCode,
        message: "Report destination already exists",
      });
    }
    throw new EvalError({
      code: EVAL_ERROR_CODES.REPORT_WRITE_FAILED,
      ...(osCode !== undefined ? { osCode } : {}),
      message: "Failed to open report destination",
    });
  }

  let writeError: EvalError | null = null;
  try {
    await handle.writeFile(normalizedContent, "utf8");
    await handle.sync();
  } catch (error) {
    const osCode = extractSafeOsCode(error);
    writeError = new EvalError({
      code: EVAL_ERROR_CODES.REPORT_WRITE_FAILED,
      ...(osCode !== undefined ? { osCode } : {}),
      message: "Failed to write report file",
    });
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
    await fs.rm(resolvedTarget, { force: true }).catch(() => {});
    throw writeError;
  }
}
