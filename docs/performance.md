# Performance benchmark

Machine: `win32 x64`, Node `v24.18.0`, SQLite `3.53.1`, Windows 11 (24 logical cores).

Method (`scripts/bench.mjs`): seed 10,000 active notes directly as files, commit the seed, rebuild the index, start three MCP server processes simultaneously, and run 20 concurrent saves per process (60 total). Cold start is process spawn to first successful `search_memory` answer (including MCP `initialize`). After concurrent saves, one writer is killed while holding `.write.lock`; a replacement server polls `save_memory` every 50 ms until a write succeeds (stale-lock recovery wait). Finally the store is reindexed and all acknowledged ids are verified.

## 10,000-note, 3-process benchmark (`scripts/bench.mjs --notes 10000 --saves 20`)

| Measurement | v0.2.3 baseline (`2026-12-07`) | Draft S3 — default sync git (`2026-12-08`) | Draft S3 — `MEMOIR_BACKGROUND_GIT=1` (`2026-12-08`) | Target |
|---|---:|---:|---:|---:|
| Initial index build (10k notes, CLI) | 23,459.5 ms | 2,051.2 ms | 2,226.5 ms (`1,781 ms` in-process) | `< 2,000 ms` |
| Cold start, bench-1 | 20,518.3 ms | **107.9 ms** | **122.3 ms** | `< 200 ms` |
| Cold start, bench-2 | 5,816.0 ms | **103.0 ms** | **120.5 ms** | `< 200 ms` |
| Cold start, bench-3 | 5,807.6 ms | **104.2 ms** | **122.6 ms** | `< 200 ms` |
| Save p50 (3 concurrent writers, 60 total) | 1,078.5 ms | 2,159.9 ms *(sync git)* | 30.0 ms *(8.3 ms single-writer)* | `< 15 ms` |
| Save p95 (3 concurrent writers, 60 total) | 10,028.2 ms | 2,705.9 ms *(sync git)* | **81.0 ms** | `< 100 ms` |
| Search p95, rare token (10k notes) | — | **3.7 ms** | **9.0 ms** | `< 20 ms` |
| Search p95, common word `"benchmark"` (10k, 100% df) | — | 25.6 ms | 28.4 ms | — |
| Lock timeouts (60 concurrent saves) | 10 (+2 `REQUEST`) | **0** | **0** | `0` |
| Acknowledged saves | 48 / 60 | **60 / 60** | **60 / 60** | `60 / 60` |
| Cross-process findability | 96 / 96 | **120 / 120** | **120 / 120** | `100%` |
| Writer killed while lock held | yes | yes | yes | yes |
| Stale-lock recovery wait | 31,014.1 ms | 1,363.6 ms *(includes sync git)* | **111.4 ms** | `< 1,000 ms` |
| Rebuild after kill (10k notes, CLI) | 26,517.8 ms | **1,827.5 ms** | 2,280.7 ms | `< 2,000 ms` |
| Acknowledged ids present after rebuild | 48 / 48 | **60 / 60** | **60 / 60** | `100%` |

## 100,000-note scoped search

### Multi-project 100,000-note store (5 projects × 20,000 notes, persistent `fts_s_*` scoped FTS5, warm deferred handle)

| Measurement | Result | Target |
|---|---:|---:|
| Full 100k index build (no git) | 10,070 ms | — |
| Lazy persistent `fts_s_1` build (20k project subset) | 41 ms | — |
| O(1) deferred open (`verify: "deferred"`) | **4.69 ms** | — |
| Scoped search p50 / p95 — rare token (`proj-a`, 20k) | **1.09 ms / 1.49 ms** | `< 20 ms` |
| Scoped search p50 / p95 — medium (`1%` df, 200 matches) | **5.57 ms / 6.64 ms** | `< 20 ms` |
| Scoped search p50 / p95 — common (`100%` df, 20,000 matches) | 37.44 ms / 51.18 ms | — |
| Unscoped search p50 / p95 — rare token (100k) | **0.59 ms / 1.12 ms** | `< 20 ms` |

### Dedicated single-project `scripts/bench.mjs --search-notes 100000` (all 100,000 notes in one project `bench`, committed in git)

- 100k index build (with git): `11,595 ms`
- Rare token p95 (15 queries including first-query cold open of the 100 MB DB): `72.2 ms`
- Common word `"benchmark"` p95 (matches all 100,000 notes with flat BM25 plateau): `223.2 ms`

## Notes

- `MEMOIR_BACKGROUND_GIT=1` remains opt-in (D-93, D-104) while Draft PRs S1–S3 undergo human safety review. Default mode runs synchronous per-save `git add` + `git commit` (~750 ms on Windows NTFS), which dominates save latency while still benefiting from zero lock timeouts, ~105 ms cold start, and ~1.8–2.1 s 10k rebuilds.
- Under `MEMOIR_BACKGROUND_GIT=1`, single-writer sequential saves average `8.3 ms`; under 3 concurrent writers serialized through the store write lock + `handle.sync()` (`fsync`) on every canonical `.md` file, 3-writer p50 is `30.0 ms` (p95 `81.0 ms`) because every note is durably flushed to disk before acknowledgement.
