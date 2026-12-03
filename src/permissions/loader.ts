import { constants as fsConstants, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { parsePermissions } from "./parse.js";
import {
  MAX_PERMISSIONS_FILE_BYTES,
  PERMISSIONS_FAILURE_CODES,
  PERMISSIONS_FILE_NAME,
  formatPermissionsLogLine,
  type LoadPermissionsResult,
  type ParsePermissionsResult,
  type PermissionsErrorInfo,
  type PermissionsFailureCode,
  type PermissionsPolicy,
} from "./types.js";

const UTF8_STRICT_DECODER = new TextDecoder("utf-8", { fatal: true });
const OPEN_READ_FLAGS =
  fsConstants.O_RDONLY |
  (fsConstants.O_NOFOLLOW ?? 0) |
  (fsConstants.O_NONBLOCK ?? 0);

interface FileStamp {
  readonly realFilePath: string;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly size: bigint;
  readonly mode: bigint;
}

interface CachedPolicy {
  readonly stamp: FileStamp;
  readonly policy: PermissionsPolicy;
}

export interface PermissionsLoaderOptions {
  readonly logger?: (line: string) => void;
  readonly parse?: (raw: string) => ParsePermissionsResult;
}

function getOsCode(error: unknown): string | undefined {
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

function classifyFsError(error: unknown): PermissionsFailureCode {
  const code = getOsCode(error);
  if (code === "ENOENT") return PERMISSIONS_FAILURE_CODES.FILE_MISSING;
  if (code === "ELOOP") return PERMISSIONS_FAILURE_CODES.SYMLINK_NOT_ALLOWED;
  if (code === "EISDIR") return PERMISSIONS_FAILURE_CODES.FILE_NOT_REGULAR;
  return PERMISSIONS_FAILURE_CODES.FILE_UNREADABLE;
}

function sameFileIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function isDirectChildInside(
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

function sameStamp(left: FileStamp, right: FileStamp): boolean {
  return (
    left.realFilePath === right.realFilePath &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs &&
    left.size === right.size &&
    left.mode === right.mode
  );
}

export function permissionsFilePath(storePath: string): string {
  return path.join(storePath, PERMISSIONS_FILE_NAME);
}

export class PermissionsLoader {
  private readonly storePath: string;
  private readonly logger: (line: string) => void;
  private readonly parse: (raw: string) => ParsePermissionsResult;
  private cached: CachedPolicy | null = null;

  constructor(storePath: string, options?: PermissionsLoaderOptions) {
    this.storePath = storePath;
    this.logger =
      options?.logger ??
      ((line: string) => {
        process.stderr.write(line);
      });
    this.parse = options?.parse ?? parsePermissions;
  }

  invalidate(): void {
    this.cached = null;
  }

  private fail(error: PermissionsErrorInfo): LoadPermissionsResult {
    this.cached = null;
    this.logger(formatPermissionsLogLine(error));
    return { ok: false, error };
  }

  async load(): Promise<LoadPermissionsResult> {
    let storeStat: BigIntStats;
    let realStorePath: string | null = null;
    try {
      storeStat = await fs.stat(this.storePath, { bigint: true });
      if (!storeStat.isDirectory()) {
        return this.fail({ code: PERMISSIONS_FAILURE_CODES.FILE_UNREADABLE });
      }
      try {
        realStorePath = await fs.realpath(this.storePath);
      } catch (error) {
        const code = getOsCode(error);
        if (
          process.platform !== "win32" ||
          (code !== "EPERM" && code !== "EACCES")
        ) {
          throw error;
        }
      }
    } catch {
      return this.fail({ code: PERMISSIONS_FAILURE_CODES.FILE_UNREADABLE });
    }

    const filePath = permissionsFilePath(this.storePath);
    let handle: fs.FileHandle | undefined;
    try {
      const before = await fs.lstat(filePath, { bigint: true });
      if (before.isSymbolicLink()) {
        return this.fail({
          code: PERMISSIONS_FAILURE_CODES.SYMLINK_NOT_ALLOWED,
        });
      }
      if (!before.isFile()) {
        return this.fail({ code: PERMISSIONS_FAILURE_CODES.FILE_NOT_REGULAR });
      }

      handle = await fs.open(filePath, OPEN_READ_FLAGS);
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile()) {
        return this.fail({ code: PERMISSIONS_FAILURE_CODES.FILE_NOT_REGULAR });
      }
      if (!sameFileIdentity(before, opened)) {
        return this.fail({ code: PERMISSIONS_FAILURE_CODES.FILE_UNREADABLE });
      }

      const realFilePath = await fs.realpath(filePath);
      const after = await fs.lstat(realFilePath, { bigint: true });
      const parentStat = await fs.stat(path.dirname(realFilePath), {
        bigint: true,
      });
      if (
        (realStorePath !== null &&
          !isDirectChildInside(realFilePath, realStorePath)) ||
        !parentStat.isDirectory() ||
        !sameFileIdentity(storeStat, parentStat) ||
        path.basename(realFilePath) !== PERMISSIONS_FILE_NAME ||
        !after.isFile() ||
        !sameFileIdentity(opened, after)
      ) {
        return this.fail({
          code: PERMISSIONS_FAILURE_CODES.SYMLINK_NOT_ALLOWED,
        });
      }

      if (opened.size > BigInt(MAX_PERMISSIONS_FILE_BYTES)) {
        return this.fail({ code: PERMISSIONS_FAILURE_CODES.FILE_TOO_LARGE });
      }

      const stamp: FileStamp = {
        realFilePath,
        dev: opened.dev,
        ino: opened.ino,
        mtimeNs: opened.mtimeNs,
        ctimeNs: opened.ctimeNs,
        size: opened.size,
        mode: opened.mode,
      };

      if (this.cached !== null && sameStamp(this.cached.stamp, stamp)) {
        return { ok: true, policy: this.cached.policy, fromCache: true };
      }

      const rawBytes = await handle.readFile();
      if (rawBytes.byteLength > MAX_PERMISSIONS_FILE_BYTES) {
        return this.fail({ code: PERMISSIONS_FAILURE_CODES.FILE_TOO_LARGE });
      }

      const afterRead = await handle.stat({ bigint: true });
      if (
        BigInt(rawBytes.byteLength) !== opened.size ||
        afterRead.mtimeNs !== opened.mtimeNs ||
        afterRead.size !== opened.size
      ) {
        return this.fail({ code: PERMISSIONS_FAILURE_CODES.FILE_UNREADABLE });
      }

      let rawText: string;
      try {
        rawText = UTF8_STRICT_DECODER.decode(rawBytes);
      } catch {
        return this.fail({ code: PERMISSIONS_FAILURE_CODES.INVALID_UTF8 });
      }

      const parsed = this.parse(rawText);
      if (!parsed.ok) {
        return this.fail(parsed.error);
      }

      this.cached = { stamp, policy: parsed.policy };
      return { ok: true, policy: parsed.policy, fromCache: false };
    } catch (error) {
      return this.fail({ code: classifyFsError(error) });
    } finally {
      await handle?.close().catch(() => {});
    }
  }
}
