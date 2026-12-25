import { CASE_RECORD_FIELDS, type CaseRecordField } from "./types.js";

export const EVAL_ERROR_CODES = {
  INVALID_ARGS: "INVALID_ARGS",
  INVALID_SPLIT: "INVALID_SPLIT",
  HELDOUT_NOT_OPTED_IN: "HELDOUT_NOT_OPTED_IN",
  INVALID_CUTOFFS: "INVALID_CUTOFFS",
  INVALID_FORMAT: "INVALID_FORMAT",
  PROFILE_UNSUPPORTED: "PROFILE_UNSUPPORTED",

  EVAL_DIR_NOT_FOUND: "EVAL_DIR_NOT_FOUND",
  EVAL_READ_FAILED: "EVAL_READ_FAILED",
  EVAL_NO_FILES: "EVAL_NO_FILES",

  REPORT_PATH_FORBIDDEN: "REPORT_PATH_FORBIDDEN",
  REPORT_ALREADY_EXISTS: "REPORT_ALREADY_EXISTS",
  REPORT_WRITE_FAILED: "REPORT_WRITE_FAILED",

  INVALID_JSON: "INVALID_JSON",
  INVALID_RECORD: "INVALID_RECORD",
  UNKNOWN_FIELD: "UNKNOWN_FIELD",
  MISSING_FIELD: "MISSING_FIELD",
  INVALID_ID: "INVALID_ID",
  DUPLICATE_ID: "DUPLICATE_ID",
  INVALID_TEXT: "INVALID_TEXT",
  INVALID_TEXT_PARTS: "INVALID_TEXT_PARTS",
  AMBIGUOUS_TEXT: "AMBIGUOUS_TEXT",
  INVALID_LABEL: "INVALID_LABEL",
  INVALID_CATEGORY: "INVALID_CATEGORY",
  CATEGORY_LABEL_MISMATCH: "CATEGORY_LABEL_MISMATCH",
  INVALID_EXPECTED: "INVALID_EXPECTED",
  EXPECTED_LABEL_MISMATCH: "EXPECTED_LABEL_MISMATCH",
  INVALID_NOTES: "INVALID_NOTES",

  SCORER_FAILED: "SCORER_FAILED",
  INVALID_SCORE_RESULT: "INVALID_SCORE_RESULT",
} as const;

export type EvalErrorCode =
  (typeof EVAL_ERROR_CODES)[keyof typeof EVAL_ERROR_CODES];

export interface EvalErrorInfo {
  readonly code: EvalErrorCode;
  readonly message: string;
  readonly file?: string;
  readonly line?: number;
  readonly row?: number;
  readonly field?: CaseRecordField;
  readonly caseId?: string;
  readonly osCode?: string;
}

const OS_CODE_PATTERN = /^[A-Z][A-Z0-9_]*$/;
const SAFE_FILE_REF_PATTERN = /^(?:seed|tuning|heldout)(?:#[1-9]\d*)?$/;
export const SAFE_ID_PATTERN = /^(?:seed|tune|held(?:-s)?)-\d{4,6}$/;
const ALLOWED_RECORD_FIELDS: ReadonlySet<string> = new Set(CASE_RECORD_FIELDS);

export function extractSafeOsCode(error: unknown): string | undefined {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
  ) {
    const candidate = (error as { code: string }).code;
    if (OS_CODE_PATTERN.test(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export function createEvalErrorInfo(info: EvalErrorInfo): EvalErrorInfo {
  const safeFile =
    info.file !== undefined && SAFE_FILE_REF_PATTERN.test(info.file)
      ? info.file
      : undefined;
  const safeLine =
    info.line !== undefined && Number.isSafeInteger(info.line) && info.line >= 1
      ? info.line
      : undefined;
  const safeRow =
    info.row !== undefined && Number.isSafeInteger(info.row) && info.row >= 1
      ? info.row
      : undefined;
  const safeField =
    info.field !== undefined && ALLOWED_RECORD_FIELDS.has(info.field)
      ? info.field
      : undefined;
  const safeCaseId =
    info.caseId !== undefined && SAFE_ID_PATTERN.test(info.caseId)
      ? info.caseId
      : undefined;
  const safeOsCode =
    info.osCode !== undefined && OS_CODE_PATTERN.test(info.osCode)
      ? info.osCode
      : undefined;

  return {
    code: info.code,
    message: info.message,
    ...(safeFile !== undefined ? { file: safeFile } : {}),
    ...(safeLine !== undefined ? { line: safeLine } : {}),
    ...(safeRow !== undefined ? { row: safeRow } : {}),
    ...(safeField !== undefined ? { field: safeField } : {}),
    ...(safeCaseId !== undefined ? { caseId: safeCaseId } : {}),
    ...(safeOsCode !== undefined ? { osCode: safeOsCode } : {}),
  };
}

/**
 * Safe, structured error for the evaluation runner.
 * Never holds raw causes, absolute paths, case content, secret values, or unvalidated input.
 */
export class EvalError extends Error implements EvalErrorInfo {
  readonly code: EvalErrorCode;
  readonly file?: string;
  readonly line?: number;
  readonly row?: number;
  readonly field?: CaseRecordField;
  readonly caseId?: string;
  readonly osCode?: string;

  constructor(info: EvalErrorInfo) {
    const normalized = createEvalErrorInfo(info);
    super(normalized.message);
    this.name = "EvalError";
    this.code = normalized.code;
    if (normalized.file !== undefined) {
      this.file = normalized.file;
    }
    if (normalized.line !== undefined) {
      this.line = normalized.line;
    }
    if (normalized.row !== undefined) {
      this.row = normalized.row;
    }
    if (normalized.field !== undefined) {
      this.field = normalized.field;
    }
    if (normalized.caseId !== undefined) {
      this.caseId = normalized.caseId;
    }
    if (normalized.osCode !== undefined) {
      this.osCode = normalized.osCode;
    }
  }
}

export function formatSafeErrorLine(error: EvalError): string {
  const details: string[] = [];
  if (error.file !== undefined) {
    details.push(`file=${error.file}`);
  }
  if (error.line !== undefined) {
    details.push(`line=${error.line}`);
  }
  if (error.row !== undefined) {
    details.push(`row=${error.row}`);
  }
  if (error.caseId !== undefined) {
    details.push(`id=${error.caseId}`);
  }
  if (error.field !== undefined) {
    details.push(`field=${error.field}`);
  }
  if (error.osCode !== undefined) {
    details.push(`osCode=${error.osCode}`);
  }
  const suffix = details.length > 0 ? ` (${details.join(", ")})` : "";
  return `Error [${error.code}]: ${error.message}${suffix}`;
}
