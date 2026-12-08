import type { BigIntStats } from "node:fs";
import path from "node:path";

export function getOsCode(error: unknown): string | undefined {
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

export function sameFileIdentity(
  left: BigIntStats,
  right: BigIntStats,
): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

export function isDirectChildInside(
  childRealPath: string,
  parentRealPath: string,
): boolean {
  const rel = path.relative(parentRealPath, childRealPath);
  return (
    rel !== "" &&
    !rel.startsWith("..") &&
    !path.isAbsolute(rel) &&
    path.dirname(childRealPath) === parentRealPath
  );
}
