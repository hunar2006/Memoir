# Handoff: Draft PR S1 — O(1) fast index open, parallel rebuild, and persistent scoped FTS5

## Summary

Implements safety-sensitive Draft PR S1 (D-94, D-95, D-103) on top of index schema v5 (bumping to `INDEX_SCHEMA_VERSION = 6`). Kept as a **draft PR labeled `needs safety review`** because it modifies index verification, read-side tamper checks, supersession filtering, and parallel scanning.

## What was done

- **O(1) deferred open & verify-on-read (`src/index/types.ts`, `src/index/schema.ts`, `src/index/memory-index.ts`, `src/tools/context.ts`):**
  - Added `verify?: "full" | "deferred"` to `OpenIndexOptions` (defaulting to `"full"` on `openIndex` so existing callers and open-time tamper tests stay strict; `ToolContext.readIndex` passes `"deferred"` unless `MEMOIR_VERIFY_FULL=1`).
  - Added `meta` keys `schema_ddl_hash` (SHA-256 of canonical ordered core table and index DDL), `edge_count`, and `write_generation`.
  - Added `isDatabaseFastUsable()` for O(1) open checks and `MemoryIndex.verifyFull()` for background/explicit full verification.
  - Added `LEFT JOIN memories_fts` + full per-row verification (`row_digest`, `body_hash`, `fts_rowid !== null`, `is_instruction`, `git_branch`) in `mapRawRow()` when `verifyOnRead` is enabled; any failure throws `INDEX_FAILED` and fails the entire call.
  - Hardened `NOT_SUPERSEDED` and `SUPERSEDED_BY_EXPR` with verify-on-hide (joining `memories sup` to verify active status, same project, and `sup.extra.supersedes`).
- **Persistent contentless scoped FTS5 & fast search (`src/index/schema.ts`, `src/index/memory-index.ts`):**
  - Added `fts_scopes` registry and lazily created `fts_s_<table_id>` tables (`content=''`, `tokenize='unicode61'`, capped at 16 scopes, built on writable handles when a strict-subset scope reaches >= 256 notes and dropped below 128).
  - Maintained exact D-58 BM25 parity across inserts and deletes via the FTS5 `'delete'` command (reading old `(content, tags, code)` from `memories_fts` before deletion; verified empirically against a `temp.scoped_fts` differential oracle because `contentless_delete=1` drifted after deletes).
  - Kept `m.project` filtering in `WHERE` on every query so authorization never depends on scope table membership.
  - Added O(P log N) recursive skip-scan `listAllProjectsFast()` (0.13 ms vs 4.0 ms at 100k rows) to skip `temp.scoped_fts` when requested scopes cover all projects and speed up `listProjects()`.
  - Added late-materialized `WITH hits AS MATERIALIZED ... CROSS JOIN memories` search with exact K-doubling, strict `< cutoff_bm25` boundary checks, flat-plateau early break, and exact `tier1.length <= limit` tier-2 skipping.
- **Parallel rebuild (`src/index/scan-core.ts`, `src/index/scan-worker.ts`, `src/index/scan.ts`, `src/git/client.ts`):**
  - Split lean `scan-core.ts` so `scan-worker.ts` does not import `git/client.ts` or `node:sqlite`, executes synchronous verified per-thread file reads (`lstatSync` + `openSync(O_NOFOLLOW)` + `fstatSync` identity/version checks) running the exact `parseMemory` + `scoreMemory` pipeline (zero parser differential), and transfers results zero-copy via `ArrayBuffer`.
  - Deferred secondary indexes in `rebuildInPlace` until after bulk row inserts.
  - Parallelized `getReconciliationFacts` file reads in `src/git/client.ts` with bounded concurrency (32).
- **Tests & decisions:**
  - Added `tests/index/fast-index-s1.test.ts` covering deferred-mode tamper rejection across every read API, missing FTS partner detection, forged supersede edge blocking, DDL/edge-count tampering, `MEMOIR_VERIFY_FULL=1`, D-58 differential oracle parity across rebuild/add/delete/reconcile/multi-project scopes, and scope drop below 128 notes.
  - Updated schema v6 `meta` assertions in `tests/index/schema-and-lifecycle.test.ts` and `tests/index/edges-and-getbyid.test.ts`.
  - Recorded `D-103` in `DECISIONS.md` and updated `CHANGELOG.md`.

## Measured local numbers (Windows 11, Node v24.18.0, 10,000 notes across 5 projects)

- Full rebuild (`rebuildIndex`, 10,000 notes): **1,824–2,096 ms** (down from 26,518 ms in v0.2.3).
- Read-only open (10,000 notes): **5.03 ms** deferred vs **335.6 ms** full.
- Scoped search (`project: "alpha"`, 2,000 of 10,000 notes, deferred verify):
  - Rare term (`xylophone`): **0.94 ms p50 / 1.81 ms p95**.
  - Medium term (`quarterly`): **2.70 ms p50 / 3.64 ms p95**.
  - 100%-df multi-term (`cache invalidation`): **12.12 ms p50 / 14.22 ms p95** (`rank: "smart"`), **4.07 ms p50 / 4.39 ms p95** (`rank: "text"`).

## What was not done

- Not merged (held as draft PR awaiting safety review per AGENTS.md section 4 / D-51).
- OS write lock, background git journal, and shared daemon wiring live in Draft PRs S2 and S3.

## Tests run

- `pnpm typecheck`
- `pnpm lint`
- `pnpm check:rules`
- `pnpm build`
- `pnpm exec vitest run tests/index/ tests/compat/ tests/git/ --maxWorkers=2`

## Heavy commands skipped

- None beyond waiting for full-suite run on the combined S3 stack (see S3 handoff).

## Risks & review checklist

- **Safety review focus:**
  1. Verify `isDatabaseFastUsable()` + per-row `verifyOnRead` in `src/index/memory-index.ts` fail closed (`INDEX_FAILED`) on any tampered returned row, missing FTS partner, forged `memory_supersedes` row, or mutated core DDL.
  2. Verify `fts_s_<id>` table names are derived strictly from positive integer `table_id` (never project slugs) and `m.project` filtering remains in `WHERE` on every scoped query.
  3. Verify `scan-core.ts` / `scan-worker.ts` invoke the exact `parseMemory` + `scoreMemory` + `classifyMemory` pipeline with identical symlink/identity checks and deterministic fold order.

## Next step

- Safety review of Draft PR S1; Draft PR S2 stacks OS lock and background git journal wiring on top of S1.
