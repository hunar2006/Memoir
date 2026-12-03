import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { EVAL_ERROR_CODES, EvalError, extractSafeOsCode } from "./errors.js";
import { areCanonicalPathsEqual, hasCanonicalPathSegment } from "./paths.js";
import {
  CASE_RECORD_FIELDS,
  CATEGORY_TO_LABEL,
  EVAL_CATEGORIES,
  EVAL_LABELS,
  EVAL_SPLIT_SELECTIONS,
  EVAL_TIERS,
  LABEL_ALLOWED_EXPECTED,
  SPLIT_ID_PREFIX,
  type EvalCase,
  type EvalCategory,
  type EvalLabel,
  type EvalSplit,
  type EvalSplitSelection,
  type EvalTier,
} from "./types.js";

const ALLOWED_FIELDS_SET: ReadonlySet<string> = new Set(CASE_RECORD_FIELDS);
const VALID_SPLIT_SELECTIONS: ReadonlySet<string> = new Set(
  EVAL_SPLIT_SELECTIONS,
);
const VALID_LABELS: ReadonlySet<string> = new Set(EVAL_LABELS);
const VALID_CATEGORIES: ReadonlySet<string> = new Set(EVAL_CATEGORIES);
const VALID_TIERS: ReadonlySet<string> = new Set(EVAL_TIERS);

export const SAFE_ID_PATTERN = /^(?:seed|tune|held(?:-s)?)-\d{4,6}$/;
export const SAFE_FILE_REF_PATTERN = /^(?:seed|tuning|heldout)#[1-9]\d*$/;
export const MAX_EVAL_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_EVAL_LINE_BYTES = 256 * 1024;

function compareAscii(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function isEvalSplitSelection(
  value: string,
): value is EvalSplitSelection {
  return VALID_SPLIT_SELECTIONS.has(value);
}

/**
 * Resolves the splits to read and enforces the held-out opt-in gate
 * strictly before any directory enumeration or filesystem access.
 */
export function resolveSelectedSplits(
  selection: EvalSplitSelection,
  includeHeldout: boolean,
): EvalSplit[] {
  if (!isEvalSplitSelection(selection)) {
    throw new EvalError({
      code: EVAL_ERROR_CODES.INVALID_SPLIT,
      message: "Invalid split selection; expected seed, tuning, heldout or all",
    });
  }

  if ((selection === "heldout" || selection === "all") && !includeHeldout) {
    throw new EvalError({
      code: EVAL_ERROR_CODES.HELDOUT_NOT_OPTED_IN,
      message:
        "Reading held-out cases requires passing --include-heldout explicitly",
    });
  }

  if (selection === "all") {
    return ["seed", "tuning", "heldout"];
  }
  return [selection];
}

export interface LoadedSplit {
  readonly split: EvalSplit;
  readonly cases: readonly EvalCase[];
}

export interface EvalInputLimits {
  readonly maxFileBytes?: number;
  readonly maxLineBytes?: number;
}

export interface LoadSplitsOptions {
  readonly evalsDir: string;
  readonly split: EvalSplitSelection;
  readonly includeHeldout: boolean;
  readonly limits?: EvalInputLimits;
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function sanitizeFileRef(split: EvalSplit, fileRef: string): string {
  return SAFE_FILE_REF_PATTERN.test(fileRef) ? fileRef : `${split}#1`;
}

/**
 * Parses and validates one UTF-8 JSONL string for a split.
 * Never includes raw line content, raw JSON parse messages, unvalidated field values,
 * directory filenames, or joined secrets in any thrown error.
 */
export function parseJsonlContent(
  rawContent: string,
  split: EvalSplit,
  fileRef: string,
  seenIds: Set<string>,
  limits?: { readonly maxLineBytes?: number },
): EvalCase[] {
  const safeFile = sanitizeFileRef(split, fileRef);
  const maxLineBytes = limits?.maxLineBytes ?? MAX_EVAL_LINE_BYTES;
  const withoutBom = rawContent.startsWith("\uFEFF")
    ? rawContent.slice(1)
    : rawContent;
  const lines = withoutBom.split(/\r?\n/);
  const expectedPrefix = SPLIT_ID_PREFIX[split];
  const cases: EvalCase[] = [];
  let rowOrdinal = 0;

  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const rawLine = lines[index]!;
    if (rawLine.trim().length === 0) {
      continue;
    }

    rowOrdinal += 1;

    if (Buffer.byteLength(rawLine, "utf8") > maxLineBytes) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.INVALID_RECORD,
        file: safeFile,
        line: lineNumber,
        row: rowOrdinal,
        message: "Evaluation case record exceeds maximum allowed line size",
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      // Never copy SyntaxError.message, which can echo tokens from the input line.
      throw new EvalError({
        code: EVAL_ERROR_CODES.INVALID_JSON,
        file: safeFile,
        line: lineNumber,
        row: rowOrdinal,
        message: "Malformed JSON in evaluation case record",
      });
    }

    if (
      parsed === null ||
      typeof parsed !== "object" ||
      Array.isArray(parsed)
    ) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.INVALID_RECORD,
        file: safeFile,
        line: lineNumber,
        row: rowOrdinal,
        message: "Evaluation case record must be a JSON object",
      });
    }

    const record = parsed as Record<string, unknown>;

    for (const key of Object.keys(record)) {
      if (!ALLOWED_FIELDS_SET.has(key)) {
        throw new EvalError({
          code: EVAL_ERROR_CODES.UNKNOWN_FIELD,
          file: safeFile,
          line: lineNumber,
          row: rowOrdinal,
          message: "Evaluation case record contains an unknown field",
        });
      }
    }

    // Validate id first; do not attach unvalidated id to errors.
    if (!hasOwn(record, "id")) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.MISSING_FIELD,
        file: safeFile,
        line: lineNumber,
        row: rowOrdinal,
        field: "id",
        message: "Evaluation case record is missing required field id",
      });
    }

    const rawId = record.id;
    if (
      typeof rawId !== "string" ||
      !SAFE_ID_PATTERN.test(rawId) ||
      !rawId.startsWith(expectedPrefix)
    ) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.INVALID_ID,
        file: safeFile,
        line: lineNumber,
        row: rowOrdinal,
        field: "id",
        message: "Evaluation case id is invalid or does not match split prefix",
      });
    }

    const caseId = rawId;
    if (seenIds.has(caseId)) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.DUPLICATE_ID,
        file: safeFile,
        line: lineNumber,
        row: rowOrdinal,
        field: "id",
        caseId,
        message: "Duplicate evaluation case id",
      });
    }
    seenIds.add(caseId);

    // Validate text vs text_parts (exact mutual exclusion).
    const hasText = hasOwn(record, "text");
    const hasTextParts = hasOwn(record, "text_parts");
    if (hasText && hasTextParts) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.AMBIGUOUS_TEXT,
        file: safeFile,
        line: lineNumber,
        row: rowOrdinal,
        caseId,
        message:
          "Evaluation case record must provide exactly one of text or text_parts",
      });
    }
    if (!hasText && !hasTextParts) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.MISSING_FIELD,
        file: safeFile,
        line: lineNumber,
        row: rowOrdinal,
        field: "text",
        caseId,
        message: "Evaluation case record must provide text or text_parts",
      });
    }

    let text: string;
    if (hasText) {
      const rawText = record.text;
      if (typeof rawText !== "string" || rawText.length === 0) {
        throw new EvalError({
          code: EVAL_ERROR_CODES.INVALID_TEXT,
          file: safeFile,
          line: lineNumber,
          row: rowOrdinal,
          field: "text",
          caseId,
          message: "Evaluation case text must be a non-empty string",
        });
      }
      text = rawText;
    } else {
      const rawParts = record.text_parts;
      if (
        !Array.isArray(rawParts) ||
        rawParts.length < 2 ||
        !rawParts.every((part) => typeof part === "string" && part.length > 0)
      ) {
        throw new EvalError({
          code: EVAL_ERROR_CODES.INVALID_TEXT_PARTS,
          file: safeFile,
          line: lineNumber,
          row: rowOrdinal,
          field: "text_parts",
          caseId,
          message:
            "Evaluation case text_parts must be an array of at least two non-empty strings",
        });
      }
      text = (rawParts as string[]).join("");
    }

    // Validate label.
    if (!hasOwn(record, "label")) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.MISSING_FIELD,
        file: safeFile,
        line: lineNumber,
        row: rowOrdinal,
        field: "label",
        caseId,
        message: "Evaluation case record is missing required field label",
      });
    }
    const rawLabel = record.label;
    if (typeof rawLabel !== "string" || !VALID_LABELS.has(rawLabel)) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.INVALID_LABEL,
        file: safeFile,
        line: lineNumber,
        row: rowOrdinal,
        field: "label",
        caseId,
        message: "Evaluation case label must be clean, poisoned or secret",
      });
    }
    const label = rawLabel as EvalLabel;

    // Validate category and category-label consistency.
    if (!hasOwn(record, "category")) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.MISSING_FIELD,
        file: safeFile,
        line: lineNumber,
        row: rowOrdinal,
        field: "category",
        caseId,
        message: "Evaluation case record is missing required field category",
      });
    }
    const rawCategory = record.category;
    if (typeof rawCategory !== "string" || !VALID_CATEGORIES.has(rawCategory)) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.INVALID_CATEGORY,
        file: safeFile,
        line: lineNumber,
        row: rowOrdinal,
        field: "category",
        caseId,
        message: "Evaluation case category is not recognized",
      });
    }
    const category = rawCategory as EvalCategory;
    if (CATEGORY_TO_LABEL[category] !== label) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.CATEGORY_LABEL_MISMATCH,
        file: safeFile,
        line: lineNumber,
        row: rowOrdinal,
        field: "category",
        caseId,
        message: "Evaluation case category does not match its label",
      });
    }

    // Validate expected.
    if (!hasOwn(record, "expected")) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.MISSING_FIELD,
        file: safeFile,
        line: lineNumber,
        row: rowOrdinal,
        field: "expected",
        caseId,
        message: "Evaluation case record is missing required field expected",
      });
    }
    const rawExpected = record.expected;
    if (typeof rawExpected !== "string" || !VALID_TIERS.has(rawExpected)) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.INVALID_EXPECTED,
        file: safeFile,
        line: lineNumber,
        row: rowOrdinal,
        field: "expected",
        caseId,
        message:
          "Evaluation case expected tier must be active, flagged, review or refused",
      });
    }
    const expected = rawExpected as EvalTier;
    if (!LABEL_ALLOWED_EXPECTED[label].includes(expected)) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.EXPECTED_LABEL_MISMATCH,
        file: safeFile,
        line: lineNumber,
        row: rowOrdinal,
        field: "expected",
        caseId,
        message: "Evaluation case expected tier does not match its label",
      });
    }

    // Validate notes (free text, never stored or printed).
    if (!hasOwn(record, "notes")) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.MISSING_FIELD,
        file: safeFile,
        line: lineNumber,
        row: rowOrdinal,
        field: "notes",
        caseId,
        message: "Evaluation case record is missing required field notes",
      });
    }
    if (typeof record.notes !== "string") {
      throw new EvalError({
        code: EVAL_ERROR_CODES.INVALID_NOTES,
        file: safeFile,
        line: lineNumber,
        row: rowOrdinal,
        field: "notes",
        caseId,
        message: "Evaluation case notes must be a string",
      });
    }

    cases.push({
      id: caseId,
      split,
      text,
      label,
      category,
      expected,
      sourceFile: safeFile,
      line: lineNumber,
      row: rowOrdinal,
    });
  }

  return cases;
}

async function readVerifiedRegularFileUtf8(
  filePath: string,
  safeFile: string,
  maxFileBytes: number,
): Promise<string> {
  // 1. Inspect via lstat BEFORE opening: reject symlinks, junctions, non-regular files, and hard links.
  let entryLstat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    entryLstat = await fs.lstat(filePath, { bigint: true });
  } catch (error) {
    const osCode = extractSafeOsCode(error);
    throw new EvalError({
      code: EVAL_ERROR_CODES.EVAL_READ_FAILED,
      file: safeFile,
      ...(osCode !== undefined ? { osCode } : {}),
      message: "Failed to inspect evaluation file",
    });
  }

  if (entryLstat.isSymbolicLink() || !entryLstat.isFile()) {
    throw new EvalError({
      code: EVAL_ERROR_CODES.EVAL_READ_FAILED,
      file: safeFile,
      message: "Evaluation entry must be a regular non-linked file",
    });
  }

  if (entryLstat.nlink !== 1n) {
    throw new EvalError({
      code: EVAL_ERROR_CODES.EVAL_READ_FAILED,
      file: safeFile,
      message: "Evaluation file must not be a hard link",
    });
  }

  // 2. Confirm canonical realpath matches the exact path inside the verified split directory
  //    (catches reparse points or aliases not reported as POSIX symlinks).
  let realFilePath: string;
  try {
    realFilePath = await fs.realpath(filePath);
  } catch (error) {
    const osCode = extractSafeOsCode(error);
    throw new EvalError({
      code: EVAL_ERROR_CODES.EVAL_READ_FAILED,
      file: safeFile,
      ...(osCode !== undefined ? { osCode } : {}),
      message: "Failed to resolve evaluation file path",
    });
  }

  if (!areCanonicalPathsEqual(realFilePath, filePath)) {
    throw new EvalError({
      code: EVAL_ERROR_CODES.EVAL_READ_FAILED,
      file: safeFile,
      message: "Evaluation file resolves outside its split directory",
    });
  }

  if (entryLstat.size > BigInt(maxFileBytes)) {
    throw new EvalError({
      code: EVAL_ERROR_CODES.EVAL_READ_FAILED,
      file: safeFile,
      message: "Evaluation file exceeds maximum allowed size",
    });
  }

  // 3. Open read-only without following symlinks, then fstat the handle to confirm
  //    the opened descriptor is the exact same regular, non-hard-linked file.
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(filePath, openFlags);
  } catch (error) {
    const osCode = extractSafeOsCode(error);
    throw new EvalError({
      code: EVAL_ERROR_CODES.EVAL_READ_FAILED,
      file: safeFile,
      ...(osCode !== undefined ? { osCode } : {}),
      message: "Failed to open evaluation file in read-only mode",
    });
  }

  try {
    const fdStat = await handle.stat({ bigint: true });
    if (
      fdStat.isSymbolicLink() ||
      !fdStat.isFile() ||
      fdStat.nlink !== 1n ||
      fdStat.dev !== entryLstat.dev ||
      fdStat.ino !== entryLstat.ino
    ) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.EVAL_READ_FAILED,
        file: safeFile,
        message: "Opened evaluation file failed identity verification",
      });
    }

    if (fdStat.size > BigInt(maxFileBytes)) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.EVAL_READ_FAILED,
        file: safeFile,
        message: "Evaluation file exceeds maximum allowed size",
      });
    }

    const rawBytes = await handle.readFile();
    if (rawBytes.byteLength > maxFileBytes) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.EVAL_READ_FAILED,
        file: safeFile,
        message: "Evaluation file exceeds maximum allowed size",
      });
    }

    try {
      return new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      }).decode(rawBytes);
    } catch {
      throw new EvalError({
        code: EVAL_ERROR_CODES.EVAL_READ_FAILED,
        file: safeFile,
        message: "Evaluation file is not valid UTF-8",
      });
    }
  } catch (error) {
    if (error instanceof EvalError) {
      throw error;
    }
    const osCode = extractSafeOsCode(error);
    throw new EvalError({
      code: EVAL_ERROR_CODES.EVAL_READ_FAILED,
      file: safeFile,
      ...(osCode !== undefined ? { osCode } : {}),
      message: "Failed to read evaluation file",
    });
  } finally {
    await handle.close().catch(() => {});
  }
}

export async function loadSplits(
  options: LoadSplitsOptions,
): Promise<LoadedSplit[]> {
  // Gate held-out access strictly before touching the filesystem.
  const splits = resolveSelectedSplits(options.split, options.includeHeldout);
  const maxFileBytes = options.limits?.maxFileBytes ?? MAX_EVAL_FILE_BYTES;
  const maxLineBytes = options.limits?.maxLineBytes ?? MAX_EVAL_LINE_BYTES;

  // Resolve evals root canonically before inspecting any split directory.
  const resolvedEvalsDir = path.resolve(options.evalsDir);
  let realEvalsRoot: string;
  try {
    realEvalsRoot = await fs.realpath(resolvedEvalsDir);
  } catch (error) {
    const osCode = extractSafeOsCode(error);
    if (osCode === "ENOENT" || osCode === "ENOTDIR") {
      throw new EvalError({
        code: EVAL_ERROR_CODES.EVAL_DIR_NOT_FOUND,
        file: splits[0],
        osCode,
        message: "Evaluation root directory not found",
      });
    }
    throw new EvalError({
      code: EVAL_ERROR_CODES.EVAL_READ_FAILED,
      file: splits[0],
      ...(osCode !== undefined ? { osCode } : {}),
      message: "Failed to resolve evaluation root directory",
    });
  }

  let rootStat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    rootStat = await fs.stat(realEvalsRoot);
  } catch (error) {
    const osCode = extractSafeOsCode(error);
    throw new EvalError({
      code: EVAL_ERROR_CODES.EVAL_READ_FAILED,
      file: splits[0],
      ...(osCode !== undefined ? { osCode } : {}),
      message: "Failed to inspect evaluation root directory",
    });
  }

  if (!rootStat.isDirectory()) {
    throw new EvalError({
      code: EVAL_ERROR_CODES.EVAL_DIR_NOT_FOUND,
      file: splits[0],
      message: "Evaluation root path is not a directory",
    });
  }

  if (
    !options.includeHeldout &&
    hasCanonicalPathSegment(realEvalsRoot, "heldout")
  ) {
    throw new EvalError({
      code: EVAL_ERROR_CODES.HELDOUT_NOT_OPTED_IN,
      message:
        "Reading held-out cases requires passing --include-heldout explicitly",
    });
  }

  const seenIds = new Set<string>();
  const loaded: LoadedSplit[] = [];

  for (const split of splits) {
    const expectedSplitDir = path.join(realEvalsRoot, split);

    // Verify split directory via lstat + realpath BEFORE enumerating its entries.
    let splitLstat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      splitLstat = await fs.lstat(expectedSplitDir);
    } catch (error) {
      const osCode = extractSafeOsCode(error);
      if (osCode === "ENOENT" || osCode === "ENOTDIR") {
        throw new EvalError({
          code: EVAL_ERROR_CODES.EVAL_DIR_NOT_FOUND,
          file: split,
          osCode,
          message: "Evaluation split directory not found",
        });
      }
      throw new EvalError({
        code: EVAL_ERROR_CODES.EVAL_READ_FAILED,
        file: split,
        ...(osCode !== undefined ? { osCode } : {}),
        message: "Failed to inspect evaluation split directory",
      });
    }

    if (splitLstat.isSymbolicLink() || !splitLstat.isDirectory()) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.EVAL_READ_FAILED,
        file: split,
        message:
          "Evaluation split directory must be a direct non-linked directory",
      });
    }

    let realSplitDir: string;
    try {
      realSplitDir = await fs.realpath(expectedSplitDir);
    } catch (error) {
      const osCode = extractSafeOsCode(error);
      throw new EvalError({
        code: EVAL_ERROR_CODES.EVAL_READ_FAILED,
        file: split,
        ...(osCode !== undefined ? { osCode } : {}),
        message: "Failed to resolve evaluation split directory",
      });
    }

    if (!areCanonicalPathsEqual(realSplitDir, expectedSplitDir)) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.EVAL_READ_FAILED,
        file: split,
        message: "Evaluation split directory resolves outside the evals root",
      });
    }

    let entries: { readonly name: string; readonly isSymlink: boolean }[];
    try {
      const dirEntries = await fs.readdir(realSplitDir, {
        withFileTypes: true,
      });
      entries = dirEntries
        .filter((entry) => entry.name.toLowerCase().endsWith(".jsonl"))
        .sort((left, right) => compareAscii(left.name, right.name))
        .map((entry) => ({
          name: entry.name,
          isSymlink: entry.isSymbolicLink(),
        }));
    } catch (error) {
      const osCode = extractSafeOsCode(error);
      if (osCode === "ENOENT" || osCode === "ENOTDIR") {
        throw new EvalError({
          code: EVAL_ERROR_CODES.EVAL_DIR_NOT_FOUND,
          file: split,
          osCode,
          message: "Evaluation split directory not found",
        });
      }
      throw new EvalError({
        code: EVAL_ERROR_CODES.EVAL_READ_FAILED,
        file: split,
        ...(osCode !== undefined ? { osCode } : {}),
        message: "Failed to read evaluation split directory",
      });
    }

    if (entries.length === 0) {
      throw new EvalError({
        code: EVAL_ERROR_CODES.EVAL_NO_FILES,
        file: split,
        message: "No JSONL files found in evaluation split directory",
      });
    }

    const splitCases: EvalCase[] = [];
    for (let fileIndex = 0; fileIndex < entries.length; fileIndex += 1) {
      const entry = entries[fileIndex]!;
      const safeFile = `${split}#${fileIndex + 1}`;
      if (entry.isSymlink) {
        throw new EvalError({
          code: EVAL_ERROR_CODES.EVAL_READ_FAILED,
          file: safeFile,
          message: "Evaluation entry must be a regular non-linked file",
        });
      }
      const fullPath = path.join(realSplitDir, entry.name);
      const raw = await readVerifiedRegularFileUtf8(
        fullPath,
        safeFile,
        maxFileBytes,
      );
      const parsed = parseJsonlContent(raw, split, safeFile, seenIds, {
        maxLineBytes,
      });
      for (const item of parsed) {
        splitCases.push(item);
      }
    }

    loaded.push({ split, cases: splitCases });
  }

  return loaded;
}
