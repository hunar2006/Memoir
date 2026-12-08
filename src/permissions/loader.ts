import { createHash } from "node:crypto";
import { constants as fsConstants, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { tryParseCanonicalPermissionsFast } from "./fast-parse.js";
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

type PermissionsParser = (raw: string) => ParsePermissionsResult;

let cachedParserPromise: Promise<PermissionsParser> | undefined;

/**
 * Loads `parsePermissions` (and `yaml`) lazily so cold MCP startup can answer
 * `initialize` before paying YAML parser import cost (D-102).
 */
export function loadPermissionsParser(): Promise<PermissionsParser> {
  cachedParserPromise ??= import("./parse.js").then(
    (mod) => mod.parsePermissions,
  );
  return cachedParserPromise;
}

/** Warms `parsePermissions` and `yaml` asynchronously without blocking callers. */
export async function warmPermissionsParser(): Promise<void> {
  await loadPermissionsParser();
}

const UTF8_STRICT_DECODER = new TextDecoder("utf-8", { fatal: true });
const READ_CHUNK_BYTES = 64 * 1024;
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
  readonly contentHash: string;
  readonly policy: PermissionsPolicy;
}

type PathValidationResult =
  | {
      readonly ok: true;
      readonly realFilePath: string;
    }
  | { readonly ok: false; readonly error: PermissionsErrorInfo };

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

function sameStatMetadata(left: BigIntStats, right: BigIntStats): boolean {
  return (
    sameFileIdentity(left, right) &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs &&
    left.size === right.size &&
    left.mode === right.mode
  );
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

async function readBounded(
  handle: fs.FileHandle,
  maxBytes: number,
): Promise<Buffer | null> {
  const limit = maxBytes + 1;
  const scratch = Buffer.allocUnsafe(Math.min(limit, READ_CHUNK_BYTES));
  const chunks: Buffer[] = [];
  let totalRead = 0;

  while (totalRead < limit) {
    const toRead = Math.min(scratch.length, limit - totalRead);
    const { bytesRead } = await handle.read(scratch, 0, toRead, totalRead);
    if (bytesRead === 0) {
      break;
    }
    totalRead += bytesRead;
    if (totalRead > maxBytes) {
      return null;
    }
    chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
  }

  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalRead);
}

async function validatePathForHandle(
  filePath: string,
  storeStat: BigIntStats,
  realStorePath: string | null,
  opened: BigIntStats,
): Promise<PathValidationResult> {
  const pathStat = await fs.lstat(filePath, { bigint: true });
  if (pathStat.isSymbolicLink()) {
    return {
      ok: false,
      error: { code: PERMISSIONS_FAILURE_CODES.SYMLINK_NOT_ALLOWED },
    };
  }
  if (!pathStat.isFile()) {
    return {
      ok: false,
      error: { code: PERMISSIONS_FAILURE_CODES.FILE_NOT_REGULAR },
    };
  }

  const realFilePath = await fs.realpath(filePath);
  const realStat = await fs.lstat(realFilePath, { bigint: true });
  const parentStat = await fs.stat(path.dirname(realFilePath), {
    bigint: true,
  });
  if (
    (realStorePath !== null &&
      !isDirectChildInside(realFilePath, realStorePath)) ||
    !parentStat.isDirectory() ||
    !sameFileIdentity(storeStat, parentStat) ||
    path.basename(realFilePath) !== PERMISSIONS_FILE_NAME ||
    !realStat.isFile()
  ) {
    return {
      ok: false,
      error: { code: PERMISSIONS_FAILURE_CODES.SYMLINK_NOT_ALLOWED },
    };
  }

  if (
    !sameStatMetadata(opened, pathStat) ||
    !sameStatMetadata(opened, realStat)
  ) {
    return {
      ok: false,
      error: { code: PERMISSIONS_FAILURE_CODES.FILE_UNREADABLE },
    };
  }

  return { ok: true, realFilePath };
}

export function permissionsFilePath(storePath: string): string {
  return path.join(storePath, PERMISSIONS_FILE_NAME);
}

export class PermissionsLoader {
  private readonly storePath: string;
  private readonly logger: (line: string) => void;
  private readonly customParse: PermissionsParser | undefined;
  private cached: CachedPolicy | null = null;

  constructor(storePath: string, options?: PermissionsLoaderOptions) {
    this.storePath = storePath;
    this.logger =
      options?.logger ??
      ((line: string) => {
        process.stderr.write(line);
      });
    this.customParse = options?.parse;
  }

  private fail(
    error: PermissionsErrorInfo,
    logger?: (line: string) => void,
  ): LoadPermissionsResult {
    this.cached = null;
    (logger ?? this.logger)(formatPermissionsLogLine(error));
    return { ok: false, error };
  }

  async load(options?: {
    readonly logger?: (line: string) => void;
  }): Promise<LoadPermissionsResult> {
    const log = options?.logger;
    let storeStat: BigIntStats;
    let realStorePath: string | null = null;
    try {
      storeStat = await fs.stat(this.storePath, { bigint: true });
      if (!storeStat.isDirectory()) {
        return this.fail({ code: PERMISSIONS_FAILURE_CODES.FILE_UNREADABLE }, log);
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
      return this.fail({ code: PERMISSIONS_FAILURE_CODES.FILE_UNREADABLE }, log);
    }

    const filePath = permissionsFilePath(this.storePath);
    let handle: fs.FileHandle | undefined;
    try {
      const before = await fs.lstat(filePath, { bigint: true });
      if (before.isSymbolicLink()) {
        return this.fail(
          { code: PERMISSIONS_FAILURE_CODES.SYMLINK_NOT_ALLOWED },
          log,
        );
      }
      if (!before.isFile()) {
        return this.fail(
          { code: PERMISSIONS_FAILURE_CODES.FILE_NOT_REGULAR },
          log,
        );
      }

      handle = await fs.open(filePath, OPEN_READ_FLAGS);
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile()) {
        return this.fail(
          { code: PERMISSIONS_FAILURE_CODES.FILE_NOT_REGULAR },
          log,
        );
      }
      if (!sameStatMetadata(before, opened)) {
        return this.fail({ code: PERMISSIONS_FAILURE_CODES.FILE_UNREADABLE }, log);
      }

      const initialPath = await validatePathForHandle(
        filePath,
        storeStat,
        realStorePath,
        opened,
      );
      if (!initialPath.ok) {
        return this.fail(initialPath.error, log);
      }

      if (opened.size > BigInt(MAX_PERMISSIONS_FILE_BYTES)) {
        return this.fail({ code: PERMISSIONS_FAILURE_CODES.FILE_TOO_LARGE }, log);
      }

      const rawBytes = await readBounded(handle, MAX_PERMISSIONS_FILE_BYTES);
      if (rawBytes === null) {
        return this.fail({ code: PERMISSIONS_FAILURE_CODES.FILE_TOO_LARGE }, log);
      }
      if (BigInt(rawBytes.byteLength) !== opened.size) {
        return this.fail({ code: PERMISSIONS_FAILURE_CODES.FILE_UNREADABLE }, log);
      }

      const afterRead = await handle.stat({ bigint: true });
      if (!sameStatMetadata(opened, afterRead)) {
        return this.fail({ code: PERMISSIONS_FAILURE_CODES.FILE_UNREADABLE }, log);
      }

      const finalPath = await validatePathForHandle(
        filePath,
        storeStat,
        realStorePath,
        opened,
      );
      if (!finalPath.ok) {
        return this.fail(finalPath.error, log);
      }
      if (finalPath.realFilePath !== initialPath.realFilePath) {
        return this.fail({ code: PERMISSIONS_FAILURE_CODES.FILE_UNREADABLE }, log);
      }

      const stamp: FileStamp = {
        realFilePath: finalPath.realFilePath,
        dev: afterRead.dev,
        ino: afterRead.ino,
        mtimeNs: afterRead.mtimeNs,
        ctimeNs: afterRead.ctimeNs,
        size: afterRead.size,
        mode: afterRead.mode,
      };
      const contentHash = createHash("sha256").update(rawBytes).digest("hex");

      if (
        this.cached !== null &&
        sameStamp(this.cached.stamp, stamp) &&
        this.cached.contentHash === contentHash
      ) {
        return { ok: true, policy: this.cached.policy, fromCache: true };
      }

      let rawText: string;
      try {
        rawText = UTF8_STRICT_DECODER.decode(rawBytes);
      } catch {
        return this.fail({ code: PERMISSIONS_FAILURE_CODES.INVALID_UTF8 }, log);
      }

      const fastParsed =
        this.customParse === undefined
          ? tryParseCanonicalPermissionsFast(rawText)
          : null;
      const parsed =
        fastParsed ??
        (this.customParse ?? (await loadPermissionsParser()))(rawText);
      if (!parsed.ok) {
        return this.fail(parsed.error, log);
      }

      this.cached = { stamp, contentHash, policy: parsed.policy };
      return { ok: true, policy: parsed.policy, fromCache: false };
    } catch (error) {
      return this.fail({ code: classifyFsError(error) }, log);
    } finally {
      await handle?.close().catch(() => {});
    }
  }
}
