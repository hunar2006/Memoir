# Handoff: perf/index-queries-and-edges Index query speedups and supersedes edges (D-95, PR 3)

Date: 2026-12-07   Role: Builder   Model: Claude Opus 5.5   Branch: t3/perf/index-queries-edges   PR: not opened (per brief)

## Done
1. `INDEX_SCHEMA_VERSION = 4`. A v3 index fails `isDatabaseUsable` and is rebuilt on start; read-only open of a v3 index returns `INDEX_FAILED` as before.
2. New `memory_supersedes` table and `idx_memory_supersedes_lookup` index, plus `idx_memory_supersedes_superseder (superseder_id)` so deletes stay indexed. The table holds rows only for `status = 'active'` superseders (D-78). One query (`DERIVED_SUPERSEDES_EDGES`) feeds bulk rebuild, single upsert and the open-time check. Deletes (upsert replacement, reconcile removal, `excludeRecord`) go through one `deleteMemoryRow` that removes the edges, the FTS row and the memories row.
3. `SUPERSEDED_BY_EXPR` now reads the edge table. Hidden-note filters use `NOT EXISTS` against the lookup index, and `NOT_INSTRUCTION` is now `m.is_instruction = 0`.
4. `memories.is_instruction` is a **generated VIRTUAL column** computed from `tags`, not a stored `DEFAULT 0 CHECK` column. Reason: `tests/index/schema-and-lifecycle.test.ts` pins the exact `PRAGMA table_info(memories)` list, and that file is outside this PR's allowed files. SQLite leaves generated columns out of `table_info` but lists them in `table_xinfo`, which `isDatabaseUsable` uses. The column also cannot drift from `tags`. The expression matches `,"instruction",` inside the compact `JSON.stringify` array, so it never false-matches escaped quotes (tested against `x","instruction`, `instructions` and backslash edge cases). Indexes `idx_memories_project_instr_created` and `idx_memories_instr_created` were added as specified.
5. `isDatabaseUsable` keeps every existing check. It also requires a `memory_supersedes` table with exact columns, `is_instruction` equal to `JSON.parse(tags).includes("instruction")` on every row, and the edge table equal to what the rows imply (`EXCEPT` run in both directions). `row_digest` is unchanged (12 columns).
6. `readProjectSummary` gets counts with `SUM` in SQL and checks `active + flagged = total`, so a status outside the two allowed values still fails. Writers come from `DISTINCT writer` and tags from `DISTINCT tags` sets. Blob decoding and JSON validation still run on every distinct value, so the NUL and malformed-JSON tests still fail closed.
7. `MemoryIndex.getById(id)` does a primary-key lookup and returns `superseded_by`, or `null` when the id is missing.
8. A per-connection prepared-statement cache (`WeakMap<DatabaseSync, Map<sql, StatementSync>>`) serves `getById`, `listProjects`, `findDuplicate`, `readProjectSummary`, list/search/getProject SQL and the upsert/delete paths. It is cleared on `closeDbQuietly`, on rebuild-in-place and on connection replacement.
9. CLI: `init.js` now loads only for `memoir init`. `module.enableCompileCache?.()` is called inside `try/catch` at startup.

## Benchmarks (1,000 notes, one project, 10% instruction-tagged, 20% superseding; temp store removed afterwards)
Script: an ad hoc scratch file (not committed) that seeds the store with `writeMemoryFile`, opens with `openIndex`, averages 50 calls after 5 warmups, and times 12 spawns of `node dist/cli/main.js --version`. Windows 11, Node 24.18.0. Baseline = `de5f37d` built from the same tree.

| Operation | Before | After (run 1 / run 2) |
|---|---|---|
| `getProject` (limit 50) | 32.71 ms | 1.88 / 0.76 ms |
| `getProjectSummary` | 4.02 ms | 0.71 / 0.38 ms |
| `list` (limit 50) | 39.23 ms | 0.59 / 0.32 ms |
| `search("cedar")` | 516.00 ms | 3.00 / 1.06 ms |
| `search("cedar", project)` | 494.45 ms | 21.26 / 11.24 ms |
| `getById` | n/a | 0.03 / 0.01 ms |
| `memoir --version` (median of 12) | 246.6 ms | 74.5 / 50.9 ms |

Both targets are met (`getProject` < 5 ms, `--version` < 100 ms). Timings varied between runs because of machine load, so read the ratios, not the exact numbers. The scoped search that remains costs mostly the `temp.scoped_fts` copy, which is the persistent scoped FTS work in D-95 and is out of scope here.

## Not done
1. Persistent scoped FTS tables (second half of D-95). Not in this PR's brief.
2. O(1) open / verify-on-read (D-94). Belongs to safety PR S1. `isDatabaseUsable` is unchanged apart from the added checks.

## Tests run
| Command | Result |
|---|---|
| `pnpm typecheck` | pass |
| `pnpm lint` | pass |
| `pnpm check:rules` | pass |
| `pnpm build` | pass |
| `pnpm exec vitest run tests/index tests/compat --maxWorkers=2` | pass (108 passed, 1 skipped, 13 files); the skip is the existing conditional skip in `reconcile-and-scan.test.ts` |

No golden files changed. The D-58 oracle in `tests/compat/mcp-tools.compat.test.ts` passes.

## Heavy commands skipped
Full `pnpm test` (not run, per brief).

## Spec or decision gaps
1. `is_instruction` is generated rather than `DEFAULT 0 CHECK (...)` (see Done 4). The Head should confirm this matches D-95's intent.

## Risks
1. The open-time edge check adds two `EXCEPT` scans over `json_each(extra)`. Open stays O(N), the same order as the existing row loop.
2. `CAST(j.value AS TEXT)` and `j.atom IS NOT NULL` normalise non-string `supersedes` entries. The store's `supersedes` validation only lets ULID strings through, so this only matters for tampered rows, which the digest check already rejects.

## Next step
Supervisor review of `src/index/schema.ts` and `src/index/memory-index.ts`, then the persistent scoped FTS PR.
