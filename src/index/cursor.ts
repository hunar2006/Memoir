import { createHash, timingSafeEqual } from "node:crypto";
import { isValidId } from "../store/id.js";
import { isValidCreated } from "../store/validate.js";
import { INDEX_ERROR_CODES, IndexError } from "./errors.js";
import type { IndexedMemoryStatus } from "./types.js";

const CURSOR_VERSION = 1;
const MAX_CURSOR_LENGTH = 256;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const TAG_HEX_PATTERN = /^[0-9a-f]{32}$/;
const UTF8_STRICT_DECODER = new TextDecoder("utf-8", { fatal: true });

export interface NormalizedCursorScope {
  readonly kind: "list" | "get_project";
  readonly project: string | null;
  readonly projects: readonly string[] | null;
  readonly tags: readonly string[] | null;
  readonly writer: string | null;
  readonly status: IndexedMemoryStatus | null;
  /** Timeline filters: bound only when set, so older scope keys stay identical. */
  readonly branch?: string | null;
  readonly since?: string | null;
  readonly until?: string | null;
  readonly includeInstructions?: boolean;
}

export interface DecodedCursor {
  readonly created: string;
  readonly id: string;
}

function computeScopeKey(scope: NormalizedCursorScope): string {
  const canonical = JSON.stringify({
    kind: scope.kind,
    project: scope.project,
    projects: scope.projects ? [...scope.projects].sort() : null,
    tags: scope.tags ? [...scope.tags].sort() : null,
    writer: scope.writer,
    status: scope.status,
    ...(scope.branch != null ? { branch: scope.branch } : {}),
    ...(scope.since != null ? { since: scope.since } : {}),
    ...(scope.until != null ? { until: scope.until } : {}),
    ...(scope.includeInstructions ? { includeInstructions: true } : {}),
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

function computeQueryBindingDigest(
  scopeKey: string,
  created: string,
  id: string,
): string {
  return createHash("sha256")
    .update(
      `memoir-cursor-v${CURSOR_VERSION}:${scopeKey}:${created}:${id}`,
      "utf8",
    )
    .digest("hex")
    .slice(0, 32);
}

export function buildCursorScopeKey(scope: NormalizedCursorScope): string {
  return computeScopeKey(scope);
}

export function encodeCursor(
  scopeKey: string,
  created: string,
  id: string,
): string {
  const payload = {
    v: CURSOR_VERSION,
    c: created,
    i: id,
    s: computeQueryBindingDigest(scopeKey, created, id),
  };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodeCursor(cursor: unknown, scopeKey: string): DecodedCursor {
  if (
    typeof cursor !== "string" ||
    cursor.length === 0 ||
    cursor.length > MAX_CURSOR_LENGTH ||
    !BASE64URL_PATTERN.test(cursor)
  ) {
    throw new IndexError(INDEX_ERROR_CODES.INVALID_CURSOR);
  }

  let bytes: Buffer;
  try {
    bytes = Buffer.from(cursor, "base64url");
  } catch {
    throw new IndexError(INDEX_ERROR_CODES.INVALID_CURSOR);
  }

  if (bytes.toString("base64url") !== cursor) {
    throw new IndexError(INDEX_ERROR_CODES.INVALID_CURSOR);
  }

  let jsonText: string;
  try {
    jsonText = UTF8_STRICT_DECODER.decode(bytes);
  } catch {
    throw new IndexError(INDEX_ERROR_CODES.INVALID_CURSOR);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new IndexError(INDEX_ERROR_CODES.INVALID_CURSOR);
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new IndexError(INDEX_ERROR_CODES.INVALID_CURSOR);
  }

  const keys = Object.keys(parsed);
  if (
    keys.length !== 4 ||
    !Object.prototype.hasOwnProperty.call(parsed, "v") ||
    !Object.prototype.hasOwnProperty.call(parsed, "c") ||
    !Object.prototype.hasOwnProperty.call(parsed, "i") ||
    !Object.prototype.hasOwnProperty.call(parsed, "s")
  ) {
    throw new IndexError(INDEX_ERROR_CODES.INVALID_CURSOR);
  }

  const record = parsed as Record<string, unknown>;
  if (
    record.v !== CURSOR_VERSION ||
    typeof record.c !== "string" ||
    typeof record.i !== "string" ||
    typeof record.s !== "string"
  ) {
    throw new IndexError(INDEX_ERROR_CODES.INVALID_CURSOR);
  }

  if (
    !isValidCreated(record.c) ||
    !isValidId(record.i) ||
    !TAG_HEX_PATTERN.test(record.s)
  ) {
    throw new IndexError(INDEX_ERROR_CODES.INVALID_CURSOR);
  }

  const expectedDigest = computeQueryBindingDigest(
    scopeKey,
    record.c,
    record.i,
  );
  const actualBuf = Buffer.from(record.s, "hex");
  const expectedBuf = Buffer.from(expectedDigest, "hex");
  if (
    actualBuf.length !== expectedBuf.length ||
    !timingSafeEqual(actualBuf, expectedBuf)
  ) {
    throw new IndexError(INDEX_ERROR_CODES.INVALID_CURSOR);
  }

  // Strict canonical round-trip check: reject any reformatted JSON, reordered
  // keys, alternate escapes, or non-canonical base64url encoding byte-for-byte.
  const canonicalToken = encodeCursor(scopeKey, record.c, record.i);
  const canonicalBytes = Buffer.from(canonicalToken, "utf8");
  const providedBytes = Buffer.from(cursor, "utf8");
  if (
    canonicalBytes.length !== providedBytes.length ||
    !timingSafeEqual(canonicalBytes, providedBytes)
  ) {
    throw new IndexError(INDEX_ERROR_CODES.INVALID_CURSOR);
  }

  return { created: record.c, id: record.i };
}
