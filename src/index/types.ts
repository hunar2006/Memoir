import type { StoreGit } from "../git/index.js";
import type { SaveSafetyConfig } from "../safety/config.js";

export const INDEX_SCHEMA_VERSION = 6;
export const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
export const DEFAULT_SEARCH_LIMIT = 10;
export const DEFAULT_LIST_LIMIT = 50;

export type IndexedMemoryStatus = "active" | "flagged";

export interface IndexedMemory {
  id: string;
  project: string;
  tags: string[];
  writer: string;
  created: string;
  status: IndexedMemoryStatus;
  flags: string[];
  content: string;
  supersedes?: string[];
  superseded_by?: string;
  git_branch?: string;
  git_commit?: string;
  confirmed_by?: string;
  confirmed_at?: string;
}

export interface IndexMeta {
  schemaVersion: number;
  safetyRulesVersion: string;
}

export type IndexLogger = (line: string) => void;

export interface IndexOptions {
  safety?: SaveSafetyConfig;
  /** Reasserts the caller's write lock. Without it, reconcile only updates the index. */
  assertWriteLock?: () => Promise<void>;
  /** Enables git-backed catchup and 10.1 external adoption when provided. */
  git?: StoreGit;
  busyTimeoutMs?: number;
  logger?: IndexLogger;
}

export interface OpenIndexOptions extends IndexOptions {
  /**
   * "start" (default) checks health/versions and rebuilds or reconciles.
   * "readonly" opens an existing valid WAL index without modifying it.
   * "readwrite" opens an existing valid WAL index for incremental writes without scanning disk.
   */
  mode?: "start" | "readonly" | "readwrite";
  /**
   * "full" (default) scans every row at open time.
   * "deferred" checks schema/DDL/edge metadata in O(1) at open time and
   * verifies every returned row's body_hash and row_digest on read.
   */
  verify?: "full" | "deferred";
}

export interface IndexSyncStats {
  indexed: number;
  added: number;
  updated: number;
  unchanged: number;
  removed: number;
  skipped: number;
}

export interface MemoryFilter {
  project?: string;
  projects?: readonly string[];
  tags?: readonly string[];
  writer?: string;
  status?: IndexedMemoryStatus;
  /** D-78: also return notes hidden by a newer active note. */
  includeSuperseded?: boolean;
  /** D-83: also return instruction notes without asking for them by tag. */
  includeInstructions?: boolean;
  /** Matches the git branch stamped on the note (D-79). */
  branch?: string;
  /** ISO-8601 timestamp; keeps notes created at or after it. */
  since?: string;
  /** ISO-8601 timestamp; keeps notes created at or before it. */
  until?: string;
}

export interface SearchMemoriesOptions extends MemoryFilter {
  /** Free text plus inline file:, symbol:, decision:, branch:, tag:, writer: operators. */
  query: string;
  limit?: number;
  /** Notes on this git branch get a small ranking boost. */
  currentBranch?: string;
  /** Request time in epoch ms for recency (default Date.now()). */
  now?: number;
  /** "smart" (default) reranks bm25 candidates; "text" keeps pure bm25 order. */
  rank?: "smart" | "text";
}

export interface SearchMemoriesResult {
  results: IndexedMemory[];
  truncated: boolean;
}

export interface ListMemoriesOptions extends MemoryFilter {
  limit?: number;
  cursor?: string;
}

export interface ListMemoriesResult {
  items: IndexedMemory[];
  nextCursor: string | null;
}

export interface ProjectCounts {
  active: number;
  flagged: number;
}

export interface ProjectSummary {
  project: string;
  counts: ProjectCounts;
  writers: string[];
  tags: string[];
}

export interface GetProjectOptions {
  project: string;
  allowedProjects?: readonly string[];
  limit?: number;
  cursor?: string;
  includeSuperseded?: boolean;
}

export interface GetProjectResult extends ProjectSummary {
  memories: IndexedMemory[];
  nextCursor: string | null;
}
