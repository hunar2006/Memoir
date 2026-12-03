import { MEMORY_STATUSES, type MemoryStatus } from "./types.js";

export const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
export const TAG_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const MAX_TAGS = 10;
export const WRITER_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const CREATED_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/;

export const MAX_BODY_CODE_POINTS = 8_000;

export const WINDOWS_DEVICE_NAMES: ReadonlySet<string> = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  "com1",
  "com2",
  "com3",
  "com4",
  "com5",
  "com6",
  "com7",
  "com8",
  "com9",
  "lpt1",
  "lpt2",
  "lpt3",
  "lpt4",
  "lpt5",
  "lpt6",
  "lpt7",
  "lpt8",
  "lpt9",
]);

const VALID_STATUS_SET: ReadonlySet<string> = new Set(MEMORY_STATUSES);

export function countCodePoints(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length;) {
    const codePoint = text.codePointAt(i)!;
    i += codePoint > 0xffff ? 2 : 1;
    count += 1;
  }
  return count;
}

export function isValidSlug(value: string): boolean {
  return SLUG_PATTERN.test(value) && !WINDOWS_DEVICE_NAMES.has(value);
}

export function validateSlug(value: unknown): string | null {
  if (typeof value !== "string") {
    return "project must be a string";
  }
  if (!SLUG_PATTERN.test(value)) {
    return "project must match ^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$";
  }
  if (WINDOWS_DEVICE_NAMES.has(value)) {
    return `project cannot be a reserved Windows device name: ${value}`;
  }
  return null;
}

export function isValidTag(value: string): boolean {
  return TAG_PATTERN.test(value);
}

export function validateTags(value: unknown): string | null {
  if (!Array.isArray(value)) {
    return "tags must be an array of strings";
  }
  if (value.length > MAX_TAGS) {
    return `tags must have at most ${MAX_TAGS} items`;
  }
  for (let i = 0; i < value.length; i += 1) {
    const tag: unknown = value[i];
    if (typeof tag !== "string") {
      return `tags[${i}] must be a string`;
    }
    if (!isValidTag(tag)) {
      return `tags[${i}] must match ^[a-z0-9][a-z0-9-]{0,31}$`;
    }
  }
  return null;
}

export function isValidWriter(value: string): boolean {
  return WRITER_PATTERN.test(value);
}

export function validateWriter(value: unknown): string | null {
  if (typeof value !== "string") {
    return "writer must be a string";
  }
  if (!isValidWriter(value)) {
    return "writer must match ^[a-z0-9][a-z0-9-]{0,39}$";
  }
  return null;
}

export function isValidCreated(value: string): boolean {
  const match = CREATED_PATTERN.exec(value);
  if (!match) {
    return false;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return false;
  }

  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);

  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day &&
    date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute &&
    date.getUTCSeconds() === second
  );
}

export function validateCreated(value: unknown): string | null {
  if (typeof value !== "string") {
    return "created must be a string";
  }
  if (!isValidCreated(value)) {
    return "created must be a valid UTC ISO 8601 timestamp with second precision and Z suffix";
  }
  return null;
}

export function formatCreated(date: Date = new Date()): string {
  if (Number.isNaN(date.getTime())) {
    throw new RangeError("Invalid Date");
  }
  const year = String(date.getUTCFullYear()).padStart(4, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  const hour = String(date.getUTCHours()).padStart(2, "0");
  const minute = String(date.getUTCMinutes()).padStart(2, "0");
  const second = String(date.getUTCSeconds()).padStart(2, "0");
  return `${year}-${month}-${day}T${hour}:${minute}:${second}Z`;
}

export function isValidStatus(value: string): value is MemoryStatus {
  return VALID_STATUS_SET.has(value);
}

export function validateStatus(value: unknown): string | null {
  if (typeof value !== "string") {
    return "status must be a string";
  }
  if (!isValidStatus(value)) {
    return "status must be one of active, flagged, or review";
  }
  return null;
}

export function validateFlags(
  value: unknown,
  status: MemoryStatus,
): string | null {
  if (value === undefined) {
    return null;
  }
  if (status === "active") {
    return "flags is only allowed when status is flagged or review";
  }
  if (!Array.isArray(value)) {
    return "flags must be an array of strings";
  }
  for (let i = 0; i < value.length; i += 1) {
    const flag: unknown = value[i];
    if (typeof flag !== "string" || flag.length === 0) {
      return `flags[${i}] must be a non-empty string`;
    }
  }
  return null;
}
