# Handoff: timeline PR 8 timeline filters, engine and CLI

Date: 2026-12-07   Role: Builder   Model: Opus 5.5   Branch: feat/timeline   PR: not opened (local commit only)

## Done
1. `MemoryIndex.list()` takes optional `branch` (`json_extract(m.extra, '$.git_branch')`), `since`, `until` (ISO-8601, normalized to the stored `created` form, `>=` / `<=`) and `includeInstructions`. Bad values throw `IndexError(INVALID_FILTER)`.
2. Cursor scope binds `branch`, `since`, `until` and `includeInstructions` only when set; unset filters give the exact pre-change scope key (tested against a hand-built legacy hash).
3. `src/timeline/index.ts`: `readTimeline`, `formatTimelineText`, `classifyKind` (instruction, brief, handoff, decision from tags; then leading `Handoff` / `Decision:` / `D-<n>` markers; else note). Default limit 25, capped at 200.
4. `src/cli/timeline.ts`: `runTimeline(args, io)` with `--project`, `--here`, `--branch`, `--writer`, `--since` (ISO, `24h`, `7d`, `2w`, `today`, `yesterday`), `--until`, `--limit`, `--cursor`, `--include-superseded`, `--json`, `--full`. Opens the index read only and never builds it; prints `INDEX_UNAVAILABLE ... Run memoir reindex.` when the index is missing or outdated and notes exist; an empty store prints an empty timeline.
5. Text output starts with `MEMORY_NOTICE`; bodies go through `flattenDisplayLine` / `displayHiddenCodePoints`.

## Not done
1. Not wired into `src/cli/main.ts`, UI, docs, DECISIONS.md or compat goldens (left for integration per brief).
2. `includeInstructions` has no CLI flag; only the engine option exists.

## Tests run
| Command | Result |
|---|---|
| `pnpm typecheck` | pass |
| `pnpm lint` | pass |
| `pnpm check:rules` | pass |
| `pnpm exec vitest run tests/timeline/timeline.test.ts tests/index/edges-and-getbyid.test.ts tests/index/paging-and-duplicates.test.ts tests/index/search-and-filters.test.ts tests/index/schema-and-lifecycle.test.ts tests/index/no-leak.test.ts --maxWorkers=2` | pass (45 of 45) |

Latency (1,000 notes, 5 projects, 4 writers, 3 branches; 25 `readTimeline` calls across all-store, per-project, per-branch, project+since and cursor paging; Windows 11 dev laptop): p50 0.66 to 1.56 ms, p95 0.89 to 1.97 ms over four runs. The test asserts p95 < 20 ms.

## Heavy commands skipped
Full test suite (not requested).

## Spec or decision gaps
1. No DECISIONS.md entry yet for the timeline command or the new `list()` filters.
2. Times print in UTC (the stored form); `today` / `yesterday` resolve to local midnight.
3. `includeInstructions` is bound into the cursor scope when true, unlike `includeSuperseded`, which stays unbound as before.

## Risks
1. `search()` shares `normalizeFilter`, so it also accepts the new fields. MCP tool schemas use `additionalProperties: false`, so tool callers can't pass them.
2. `branch` filtering uses `json_extract` with no index; that's fine at 1,000 notes but scans more rows on large stores.

## Next step
Integrate: add `timeline` to `src/cli/main.ts` help and dispatch, then add a DECISIONS.md entry.
