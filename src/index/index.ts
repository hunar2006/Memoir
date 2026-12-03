export {
  INDEX_ERROR_CODES,
  IndexError,
  isIndexError,
  type IndexErrorCode,
} from "./errors.js";
export { haveSameTagSet, sha256Bytes, sha256Text } from "./hash.js";
export {
  INDEX_SKIP_REASON_CODES,
  defaultIndexLogger,
  formatSkipLogLine,
  sanitizeLogPath,
  type IndexSkipReasonCode,
  type SkipLogDetails,
} from "./log.js";
export {
  MemoryIndex,
  openIndex,
  rebuildIndex,
  startIndex,
  type StartIndexResult,
} from "./memory-index.js";
export {
  INDEX_DIR_NAME,
  INDEX_FILE_NAME,
  indexDir,
  indexFilePath,
  memoryRelativePath,
} from "./paths.js";
export {
  buildFtsMatchExpressions,
  quoteFtsTerm,
  splitQueryTerms,
  type FtsMatchExpressions,
} from "./query.js";
export {
  DEFAULT_BUSY_TIMEOUT_MS,
  DEFAULT_LIST_LIMIT,
  DEFAULT_SAFETY_RULES_VERSION,
  DEFAULT_SEARCH_LIMIT,
  INDEX_SCHEMA_VERSION,
  type AddMemoryOptions,
  type GetProjectOptions,
  type GetProjectResult,
  type IndexLogger,
  type IndexMeta,
  type IndexOptions,
  type IndexSyncStats,
  type IndexedMemory,
  type IndexedMemoryStatus,
  type ListMemoriesOptions,
  type ListMemoriesResult,
  type MemoryFilter,
  type OpenIndexOptions,
  type ProjectCounts,
  type ProjectSummary,
  type SearchMemoriesOptions,
  type SearchMemoriesResult,
} from "./types.js";
