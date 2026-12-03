import { getRandomValues } from "node:crypto";
import {
  MEMORY_REJECTION_CODES,
  MemoryFormatError,
  createMemoryRejection,
  type MemoryRejection,
} from "./types.js";

export const CROCKFORD_BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const ULID_LENGTH = 26;
export const MAX_ULID_TIME = 0xffffffffffff;
export const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

function encodeTimestamp(timestampMs: number): string {
  if (
    !Number.isInteger(timestampMs) ||
    timestampMs < 0 ||
    timestampMs > MAX_ULID_TIME
  ) {
    throw new MemoryFormatError(
      createMemoryRejection({
        code: MEMORY_REJECTION_CODES.INVALID_ID,
        field: "id",
        message: `ULID timestamp must be an integer between 0 and ${MAX_ULID_TIME}`,
      }),
    );
  }

  let remaining = timestampMs;
  const chars = new Array<string>(10);
  for (let i = 9; i >= 0; i -= 1) {
    chars[i] = CROCKFORD_BASE32[remaining % 32]!;
    remaining = Math.floor(remaining / 32);
  }
  return chars.join("");
}

function encodeRandom80(bytes: Uint8Array): string {
  const chars = new Array<string>(16);
  for (let block = 0; block < 2; block += 1) {
    const byteOffset = block * 5;
    const charOffset = block * 8;
    const b0 = bytes[byteOffset]!;
    const b1 = bytes[byteOffset + 1]!;
    const b2 = bytes[byteOffset + 2]!;
    const b3 = bytes[byteOffset + 3]!;
    const b4 = bytes[byteOffset + 4]!;

    chars[charOffset] = CROCKFORD_BASE32[(b0 >>> 3) & 0x1f]!;
    chars[charOffset + 1] = CROCKFORD_BASE32[((b0 << 2) | (b1 >>> 6)) & 0x1f]!;
    chars[charOffset + 2] = CROCKFORD_BASE32[(b1 >>> 1) & 0x1f]!;
    chars[charOffset + 3] = CROCKFORD_BASE32[((b1 << 4) | (b2 >>> 4)) & 0x1f]!;
    chars[charOffset + 4] = CROCKFORD_BASE32[((b2 << 1) | (b3 >>> 7)) & 0x1f]!;
    chars[charOffset + 5] = CROCKFORD_BASE32[(b3 >>> 2) & 0x1f]!;
    chars[charOffset + 6] = CROCKFORD_BASE32[((b3 << 3) | (b4 >>> 5)) & 0x1f]!;
    chars[charOffset + 7] = CROCKFORD_BASE32[b4 & 0x1f]!;
  }
  return chars.join("");
}

export function generateId(timestampMs: number = Date.now()): string {
  const timePart = encodeTimestamp(timestampMs);
  const randomBytes = new Uint8Array(10);
  getRandomValues(randomBytes);
  return `${timePart}${encodeRandom80(randomBytes)}`;
}

export function isValidId(value: string): boolean {
  return ULID_PATTERN.test(value);
}

export function validateId(value: unknown): MemoryRejection | null {
  if (typeof value !== "string") {
    return createMemoryRejection({
      code: MEMORY_REJECTION_CODES.INVALID_ID,
      field: "id",
      message: "id must be a string",
    });
  }
  if (!isValidId(value)) {
    return createMemoryRejection({
      code: MEMORY_REJECTION_CODES.INVALID_ID,
      field: "id",
      message: "id must be a 26-character Crockford base32 ULID",
    });
  }
  return null;
}
