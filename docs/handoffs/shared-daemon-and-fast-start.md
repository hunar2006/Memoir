# Handoff: Shared Per-Store Daemon, Fast Zero-SDK MCP Startup & Review Hardening (Draft PR S3)

- **Branch:** `safety/shared-daemon-and-fast-start` (stacked on `safety/os-lock-and-bg-git` -> `safety/fast-index-and-scoped-fts` -> `main`)
- **Decision:** D-105 (implements D-91, D-94, D-102; also resolves all 10 findings from the independent cross-model S1–S3 safety review by Codex GPT-6.2 Sol)
- **Status:** Draft PR labeled `needs safety review` — **NOT merged** pending human safety signoff (D-51).

## What was done

1. **Zero-SDK fast MCP startup (`src/server/stdio.ts`, `src/server/fast-stdio.ts`, `src/cli/main.ts`, `src/tools/definitions.ts`, `src/tools/schemas.ts`)**
   - `memoir serve` starts through `startFastStdio` without importing `@modelcontextprotocol/sdk`, `ajv`, `yaml`, or `git/client.ts` on cold reads, engaging the full SDK one-way on any unknown method.
   - Replaced cold-path Ajv import (~149 ms) with exact zero-dependency SPEC.md validators (`src/tools/schemas.ts`, preserving `"__proto__"` rejection, zero coercion, and copy-on-default semantics).
   - Added strict canonical fast-path parsers for clean `permissions.yaml` (`src/permissions/fast-parse.ts`) and Memoir frontmatter (`src/store/fast-format.ts`), falling back 100% to the real `yaml` parser on any non-canonical syntax, comments, quotes, duplicates, unknown keys, or errors.
   - `memoir serve` uses `O(1)` deferred open on warm stores (`> 136 KiB` index) while keeping synchronous startup reconciliation on missing, corrupt, tiny (`<= 136 KiB`), or externally modified small stores (`<= 512 KiB`), plus idle background D-94 verification/reconciliation (`MEMOIR_BG_VERIFY_DELAY_MS`, default 30 s).

2. **Shared per-store background daemon (`src/daemon/host.ts`, `src/daemon/server.ts`, `src/daemon/client.ts`, `src/daemon/protocol.ts`, `src/cli/main.ts`)**
   - Added internal CLI entrypoint `memoir __daemon --store <path>` (excluded from public `--help` output).
   - Mutual HMAC-SHA256 challenge-response now binds both `client` and `projectDirs`; daemon env strips `MEMOIR_CLIENT`, `MEMOIR_PROJECT_DIR`, and `CLAUDE_PROJECT_DIR`; `writeHardenedEndpoint` rejects symlinked or escaped `.daemon` directories before writing the token.
   - Safe diagnostic stderr lines from `PermissionsLoader` are forwarded over RPC to the calling shim; `get_project` receives session-bound `projectDirs` for branch handoff detection; `save_memory` probes daemon liveness (`ping`, ~0.15 ms) before dispatch and fails closed (`INTERNAL`) if a live daemon drops mid-write (never replaying indeterminate writes).
   - `MEMOIR_NO_DAEMON=1` disables daemon use cleanly. Daemon auto-exits 150 ms after the last client disconnects, flushing `ToolContext` and draining OS write locks before releasing `.lock/daemon.sqlite`.

3. **All 10 findings from the independent Codex GPT-6.2 Sol safety review (S1–S3) addressed**
   - **P0 #1 (S1):** Restored post-read `realpath` containment (`fsSync.realpathSync.native` / `fs.realpath`) + `sameFileVersion` checks in `src/index/scan-core.ts` sync and async readers.
   - **P1 #2 (S1):** Added per-snapshot `(data_version, write_generation)`-cached verification of all `memory_supersedes` rows before evaluating `NOT_SUPERSEDED`/`SUPERSEDED_BY_EXPR`, plus `row_digest` verification of all rows contributing to `readProjectSummary` under `verifyOnRead`.
   - **P1 #3 (S1):** Added bidirectional `(id, sz)` corpus isolation verification (`verifyScopeCorpusMatches`) against `memories_fts_docsize` in `isDatabaseUsable` and on deferred scoped search, plus O(1) `_docsize` count check in `isDatabaseFastUsable`.
   - **P1 #4 (S2):** Split `BackgroundGitCommitter` into `stageSave` (durable intent before write without premature flush) + `markPublished` (schedule flush after `writeFileAtomic` completes), `skipPaths` in `GitJournal.flush()`, and journal flush/filter in `prepareGitScan`.
   - **P1 #5 (S2):** Added periodic unref'd `.write.lock` sentinel heartbeat inside `withOsWriteLock`.
   - **P1 #6 (S2):** Made `readIndexStageEntries` and `readTreeBlobOids` fail closed (`null` on error), skipped conflicted stages 1–3, and checked `.git/index.lock` + `.git/index` stat invariance before `update-index`.
   - **P1 #7 (S2):** Restricted `readFirstRemoteUrlFast` to 0–1 plain remote sections (multi-remote falls back to `git remote`); moved reftable detection before loose/packed refs, enforced strict Git refname grammar, and rejected symlinks/linked worktree files in `readGitStateFast`.
   - **P1 #8 (S3):** Scheduled idle background D-94 verify/reconcile in both `runStoreDaemon` and direct-mode `stdio.ts`.
   - **P1 #9 (S3):** Captured `daemonClient` per call, added pre-write `ping()` + `DaemonWriteNotSentError` tracking, and failed closed (`INTERNAL`) on indeterminate mid-flight `save_memory` disconnects.
   - **P1 #10 (S3):** Bound `projectDirs` into `computeClientMac`, forwarded `projectDirs` into `getProject`, and hardened `writeHardenedEndpoint` against symlinked `.daemon` directories.

4. **Single-pass `git ls-tree` rebuild & warm lock keepalive**
   - Added `StoreGit.getHeadBlobs` so full rebuilds (`existingByPath === null`) hash live bytes in worker memory without a second 10k-file disk read; added opt-in `keepWarmMs: 250` on `saveMemory`'s `withWriteLock` (drained on `ToolContext.close()`), preserving async `handle.sync()` durability in `writeFileAtomic` and fresh per-call `.git/HEAD` reads in `gitStamp`.
   - Fixed Round 2 Codex GPT-6.2 Sol follow-up catches: colon-whitespace enforcement in `src/permissions/fast-parse.ts` (`read:true` falls back to `yaml`), YAML non-string plain scalar rejection in `src/store/fast-format.ts` (`confirmed_by: true` falls back to `yaml`), Unicode code-point counting for `search_memory.query` in `src/tools/schemas.ts`, parent-directory identity checks in `src/index/scan-core.ts`, reverse deleted-superseder and requested-scope `projects_json` checks plus P2-05 scoped `listProjects` probing in `src/index/memory-index.ts`, staged-deletion and live-lock heartbeat deferral in `src/git/journal.ts`, `.git` worktree/comment fallbacks in `src/store/links.ts`, `writeStarted` indeterminate write classification in `src/daemon/client.ts`, Unix socket directory containment in `src/daemon/server.ts`, and idle-resetting direct-mode background verify in `src/server/stdio.ts`.

## Tests & benchmarks run

- `pnpm typecheck`, `pnpm lint`, `pnpm check:rules` (366 tracked files outside `evals/`), `pnpm build`: all passed.
- Full Vitest suite (`pnpm exec vitest run --maxWorkers=2`): **82/82 files passed (845 passed, 11 skipped, 0 failed)**.
- Post-Round-2 targeted re-verification (`tests/daemon/`, `tests/index/`, `tests/git/journal.test.ts`, `tests/permissions/`, `tests/store/`, `tests/tools/supersede.test.ts`, `tests/tools/marking/`, `tests/tools/s2-os-lock-and-bg-git.test.ts`, `tests/compat/`): **34/34 files passed (344 passed, 4 skipped, 0 failed)**; cold start measured `94.7–107.5 ms`.
- `scripts/bench.mjs --notes 10000 --saves 20` (both `MEMOIR_BACKGROUND_GIT=1` and default sync-git mode), `scripts/bench.mjs --notes 100 --saves 1 --search-notes 100000`, and 5 × 20k multi-project 100k scoped search benchmark: exact numbers recorded in `docs/performance.md`.

## What was not done / heavy commands skipped

- Did not merge Draft PRs S1, S2, S3, or S4 (all remain draft with `needs safety review`).
- Did not open `evals/heldout/` or run evaluation suites.
- Did not change any safety cutoff, weight, or detector in `src/safety/`.
- Did not install Rust, Tauri, `esbuild`, `postject`, or embedding models.

## Risks & next steps

- **Independent re-review:** Re-run independent safety review on the updated S1–S3 diffs and run the D-51 required attack comparison before removing draft status or enabling `MEMOIR_BACKGROUND_GIT=1` by default.
- **3-writer `Save p50` (30.0 ms vs 15 ms target):** Single-writer saves average `8.3 ms`, but under 3 concurrent writers serialized through durable per-file `handle.sync()` (`fsync`) on Windows NTFS, p50 is `30.0 ms` (p95 `81.0 ms` passes `< 100 ms`). Further reduction would require group-committing or relaxing per-note `fsync` (explicitly not done without owner approval).
- **Known residual architectural tradeoffs (flagged for safety review):** (1) A concurrent user `git add` in the microsecond window between `statGitIndexStamp` and `git update-index` inside `src/git/journal.ts` can still race `.git/index` (because Git acquires `.git/index.lock` internally); (2) short-lived daemon sessions that disconnect within 150 ms exit before the 30 s idle D-94 full verify fires (long-lived sessions and any write/reconcile still verify).
- **100k single-project 100%-df `"benchmark"` query (`223 ms`):** Rare (`1.49 ms` p95) and medium 1%-df (`6.64 ms` p95) scoped queries at 100k notes pass `< 20 ms`, while a worst-case 100%-df flat-BM25 word matching all 100k rows remains bounded by SQLite FTS5 scoring all 100k postings.
