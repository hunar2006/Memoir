# Memoir 100x Speed and 200x Usefulness Roadmap

Baseline version: `0.2.3` (`9d7eb71`).
Owner platform: Windows 11 x64 (`win32`, Node 22.13+ / tested on Node v24.18.0), CI on Windows and Linux (Node 22 and 24).
Lead / Orchestrator: Neon. Advisor: Fable 5.2 (used selectively for architectural, safety, lock, format and tradeoff decisions).

---

## 1. Measured Baseline Profile (v0.2.3)

### 1.1 End-to-End Benchmark (`docs/performance.md`, 10,000 notes, 3 MCP processes, Windows)

| Metric | v0.2.3 Today | Target | Gap |
|---|---:|---:|---|
| Cold start to first search answer | 5,808 – 20,518 ms | < 200 ms | 29x – 103x |
| Save p50 | 1,078.5 ms | < 15 ms | 72x |
| Save p95 (3 concurrent writers) | 10,028.2 ms | < 100 ms | 100x |
| Lock timeouts (60 concurrent saves) | 10 of 60 (+2 request timeouts) | 0 | eliminate |
| Recovery after a killed writer | 31,014 ms | < 1,000 ms | 31x+ |
| Full rebuild, 10,000 notes | 26,518 ms | < 2,000 ms | 13x+ |
| Search p95 at 100,000 notes | not measured (~2,400 ms projected scoped) | < 20 ms | ~120x |

### 1.2 Micro-Profile Breakdown (Windows, Node v24.18.0, 1,000-note temp store)

| Operation | Measured (1k notes) | Projected (10k) | Root Cause |
|---|---:|---:|---|
| Bare `node -e 1` spawn | 71 ms | 71 ms | OS process floor |
| `memoir --version` | 129 – 146 ms | 140 ms | `main.ts` eagerly imports `init.ts` -> `yaml` (120 ms) |
| `import @modelcontextprotocol/sdk/server/index.js` | 474 ms | 474 ms | Transitive ESM waterfall (`zod` + SDK modules) |
| `import yaml` / `ajv` / `node:sqlite` | 120 / 4 / 1 ms | same | `yaml` is also loaded on permissions parse |
| `writeFileAtomic` (write + `fsync` + rename) | 2.3 ms med | 2.3 ms | Already fast even with `fsync` (0.8 ms without) |
| `withWriteLock` empty acquire + release | 14.1 ms | 14.1 ms | Directory-guard dance (~15 FS ops) + 25 ms polling |
| `git.commitSave` (1 file) | 889.4 ms | ~1,000 ms | 12–15 `git.exe` spawns + copying `.git/index` per save |
| `saveMemory` e2e (short, <8 words) | 1,126.5 ms | ~1,200 ms | Lock + `gitStamp` + `git.commitSave` + `addMemory` full-dir scan |
| `saveMemory` e2e (long, >=8 words) | 1,775.3 ms | ~2,000+ ms | Adds `findSimilar` -> `fillScopedFts` copy |
| `git.getReconciliationFacts` | 1,004 ms | ~10,040 ms | Sequential `fs.readFile` + SHA-1 over every note |
| `scanStoreForIndex` cold (no git) | 1,692.7 ms | ~16,927 ms | 8 sequential FS syscalls/file (`lstat`, `open`, `realpath`, `readFile`, ...) |
| `parseMemory` / `scoreMemory` (1k notes) | 92.8 / 51.1 ms | ~928 / 511 ms | CPU cost is small once parallelized |
| Parallel `fs.readFile` (1k files, conc=32) | 82.8 ms | ~830 ms | 20x faster than 8-syscall sequential scan |
| `openIndex` readonly (`isDatabaseUsable`) | 40.8 ms | ~408 ms (~4s @100k) | Full outer join + 2N SHA-256 + FTS `integrity-check` |
| `search` unscoped (1k rows) | 1.15 ms | ~2 ms | Fast native FTS5 |
| `search` scoped (`fillScopedFts`) | 23.94 ms | ~240 ms (~2.4s @100k) | Copies every row of scoped project(s) into `temp.scoped_fts` per query |
| `getProject` (1k rows) | 35.53 ms | ~3,500 ms | Correlated O(N²) `SUPERSEDED_BY_EXPR` + full JS summary scan |

Additional slow paths found in UI/CLI:
- `src/store/user-actions.ts` (`approveHeld`, `confirmInstruction`, `deleteMemory`) and `src/importers/run.ts` (`memoir add`, UI add/edit/pin) invoke a full `rebuildIndex` (26.5 s at 10k notes) after changing 1 note.
- `src/ui/data.ts:listLeftInPlace` scans and safety-scores all 10,000 files on disk whenever the Review tab opens.
- `src/ui/data.ts:findIndexed` pages through 100 notes at a time to locate one note by ID.
- `src/ui/projects.ts` and `/api/activity` are unpaged.

---

## 2. Architecture Options, Tradeoffs, and Fable 5.2 Consultation

We consulted Fable 5.2 (Consultation #1, recorded in `DECISIONS.md` D-91 to D-95) on five core architecture and safety tradeoffs.

### 2.1 Process Model, Stdio Transport, and Cold Start (< 200 ms)

| Option | Cold Start | Save p95 (3 writers) | Recovery | Complexity | Verdict |
|---|---:|---:|---:|---|---|
| **A. Shared per-store daemon (named pipe / Unix socket) + zero-dep MCP stdio shim + direct fallback** | ~90–140 ms | < 40 ms | < 200 ms | Medium | **Chosen (D-91)** |
| B. Single-file bundle keeping eager `@modelcontextprotocol/sdk` + daemon | ~250–350 ms | < 40 ms | < 200 ms | Medium | Rejected (misses 200 ms cold floor) |
| C. Direct multi-process only (no daemon) + OS lock | ~140 ms | > 150 ms under contention | < 200 ms | Low | Rejected (cannot serialize 3 writers + batch git cleanly) |

**Chosen design (following Fable's Q1 refinements):**
1. **Lightweight MCP stdio shim (`src/server/fast-stdio.ts`)**: handles `initialize`, `notifications/initialized`, `ping`, `tools/list`, and `tools/call` directly from static constants with zero eager dependency imports (~10 ms above bare 71 ms Node spawn). Any unrecognized MCP method is transparently replayed into a lazily imported `@modelcontextprotocol/sdk` `Server` over an in-memory transport, preserving full protocol fidelity. Ships behind `MEMOIR_FAST_STDIO` until proven by a shim-vs-SDK conformance suite, then becomes default in the safety draft stack.
2. **Shared per-store background daemon (`src/daemon/`)**:
   - Transport: Windows Named Pipe (`\\.\pipe\memoir-<storeHash>-<rand>`) or Unix domain socket in a store-adjacent runtime path.
   - Election & auth: binding the pipe/socket is the single-instance mutex; the winner atomically writes an endpoint file containing `{ pid, endpoint, token, version, safetyRulesVersion }` (32-byte random token, mode `0600` on POSIX). Every client connection must present the token and match exact `version` and `safetyRulesVersion` in the hello handshake, alongside client identity (`MEMOIR_CLIENT`) and project-detection folders (`MEMOIR_PROJECT_DIR`, `CLAUDE_PROJECT_DIR`, `cwd`).
   - Three-way cold-start race: when multiple MCP clients start simultaneously before a daemon exists, each shim attempts to connect, spawns a detached daemon on failure (losers exit cleanly), and **never blocks reads**: reads go straight to a fast O(1) read-only SQLite open while the daemon warms up; writes wait up to ~300 ms for the endpoint and otherwise run directly under the OS lock.
   - Fallback: `MEMOIR_NO_DAEMON=1` or any unreachable daemon falls back cleanly to direct mode.
   - Idle shutdown: daemon exits cleanly after idle timeout (flushing pending git journal first).
3. **CLI cold start & permissions**:
   - Remove eager `init.ts` import from `src/cli/main.ts` and enable `module.enableCompileCache()` when supported.
   - Measure cold-start permissions loading (`yaml` is 120 ms); if cold start without a warm daemon still exceeds 200 ms, add a validated JSON cache keyed by SHA-256 of `permissions.yaml` bytes (isolated in safety draft PR S3).

### 2.2 Write Lock and Crash Recovery (< 1 s)

| Option | Acquire+Release | Recovery after SIGKILL | Direct/CLI Coexistence | Verdict |
|---|---:|---:|---|---|
| Today's `.write.lock` directory-guard lease | 14.1 ms | 31,000 ms (30 s lease) | Yes | Replaced |
| Daemon-only in-memory lock | < 0.1 ms | Daemon death needs fallback | Breaks direct CLI | Rejected |
| **OS-backed SQLite exclusive transaction lock (`node:sqlite` dedicated lock DB) + daemon FIFO queue** | < 0.5 ms (0.05 ms inside daemon) | **< 50 ms** (kernel releases immediately) | **Full coexistence** | **Chosen (D-92)** |

**Chosen design (following Fable's Q1 lock design):**
- A dedicated tiny SQLite file (`.index/write.lock.sqlite` or `.lock.sqlite`, excluded from git and never unlinked by `reindex`) opened with `BEGIN EXCLUSIVE` per write operation (not held forever), using `PRAGMA busy_timeout` so the OS kernel (`LockFileEx` on Windows, `fcntl` on Linux) serializes writers and releases the lock instantaneously upon `SIGKILL` / `TerminateProcess`.
- Inside the daemon, an in-memory FIFO queue serializes client saves cleanly (0 lock timeouts across 3+ concurrent writers), taking the OS lock per batch/write so direct-mode processes and CLI commands (`memoir delete`, `memoir reindex`, `memoir add`) coexist safely.
- **Mixed-version safety**: while active, the OS lock / daemon maintains a heartbeated legacy `.write.lock` marker so any legacy `0.2.3` process fails safe with `LOCK_TIMEOUT` rather than racing; `DECISIONS.md` records mixed versions against one store as unsupported.
- Ships behind `MEMOIR_LEGACY_LOCK=1` fallback until proven.

### 2.3 Crash-Safe Background Git Commits (Save p50 < 15 ms, p95 < 100 ms)

| Option | Save p50 | Preserves 1 commit / save? | Crash Safe? | Verdict |
|---|---:|---|---|---|
| Synchronous `git.commitSave` (today) | 889+ ms | Yes | Yes | Fallback / sync mode |
| Synchronous minimal git spawn | ~60–120 ms | Yes | Yes | Rejected (cannot hit < 15 ms) |
| **Standalone SQLite durable commit journal + batched background committer** | **~4–8 ms** | **Yes (exact message & writer author)** | **Yes (WAL + `synchronous=FULL`)** | **Chosen (D-93)** |

**Chosen design (following Fable's Q2 refinements):**
- **Journal location**: standalone SQLite database at `<store>/.journal/commits.sqlite` (gitignored, `PRAGMA journal_mode = WAL`, `PRAGMA synchronous = FULL`), **never** inside `.index/index.sqlite` because `recreateIndexFile` unlinks `index.sqlite` and losing uncommitted intents would cause SPEC 10.1 to adopt those notes as `writer: external`.
- **Save critical path** (background-git mode):
  1. Validate, check permissions, run unchanged safety checks (`scoreMemory`, `classifyMemory`).
  2. Resolve cached git branch/commit stamp by reading `.git/HEAD` directly (avoiding 4 `git.exe` spawns per save).
  3. Under write coordination: check duplicate + supersedes + similar (using fast scoped FTS), write durable intent row into `.journal/commits.sqlite` (`id, rel_path, file_sha256, writer, project, status, flags, created`), write `<id>.md` atomically (`write + fsync + rename`, ~2.3 ms), insert directly into SQLite index using in-memory `ScannedMemoryRecord` (no redundant 10k `readdir` + re-parse + re-score!), acknowledge save!
- **Return contract (amends SPEC 7.1 / 11.2 / 11.6 in background mode)**: omits `commit` (already optional in `SAVE_MEMORY_OUTPUT_SCHEMA`, `additionalProperties: false` preserved). Synchronous rollback on `GIT_FAILED` applies in sync mode; in background mode, the file is never deleted after acknowledgement — failed commits stay queued in the journal with exponential backoff, stderr logging, status/UI pending count, and a one-time-per-process warning.
- **Batched background committer**: drains pending journal rows in order, committing each save with its exact original commit message and author identity (`<writer> <<writer>@memoir.invalid>`), verifying the file's SHA-256 still matches the journal entry (if modified externally before commit, it falls through to SPEC 10.1 `external` adoption). Uses `git fast-import` / batched plumbing to amortize process startup across batches.
- **Synchronous flush points**: `memoir delete`, `memoir reject`, `memoir approve`, `memoir import`, `memoir reindex`, `memoir ui` activity, and daemon shutdown flush the journal first under the write lock. `delete` refuses if the target path still has an uncommitted pending entry.
- **Crash recovery**: on daemon startup or next write lock acquisition, uncommitted intents are reconciled: if the file on disk matches `file_sha256`, ensure it is indexed and leave it for the committer; if the file is missing (crashed before rename), drop the intent.

### 2.4 Fast O(1) Startup, Verify-on-Read, and < 2 s Full Rebuild

| Option | Cold Open | Rebuild (10k) | SPEC 10.1 Safety | Verdict |
|---|---:|---:|---|---|
| Today's full-table verify + sequential 8-syscall scan | ~408 ms + ~20 s | 26.5 s | Sync at startup | Replaced |
| Mtime-only trust (skip hashing) | ~50 ms | ~2 s | Weakens 10.1 | Rejected |
| **O(1) open + verify-on-read + async daemon full verify/re-hash + parallel worker-pool rebuild** | **~2 ms** | **~1.2–1.6 s** | **Full 10.1 preserved** | **Chosen (D-94)** |

**Chosen design (following Fable's Q3 refinements):**
1. **O(1) index open**: check SQLite readable, table list, `schema_version`, and `safety_rules_version` (~2 ms).
2. **Verify-on-read**: verify `row_digest` and `body_hash` on every row returned by `search`, `list`, `getProject`, and `getById` (at most 50–200 rows/call, < 0.2 ms). Stronger than today's long-lived server which never rechecked after boot.
3. **Background full pass**: on every daemon startup, asynchronously run the full join + FTS integrity check + stat pass + full re-hash of all note files (no reliance on NTFS directory mtimes, which do not update on in-place edits). Because reads serve only previously vetted indexed content, unvetted files still cannot enter without `checkMemoryCandidate`.
4. **Full rebuild (< 2 s for 10,000 notes)**:
   - Single-pass bounded parallel file reads (concurrency 32–64) using `readdir({ withFileTypes: true })`, verifying each project directory once and computing both SHA-256 and git blob OID in one pass (eliminating the redundant `git.getReconciliationFacts` file-read pass).
   - `worker_threads` pool running the **exact existing `parseMemory` and `scoreMemory`** (zero parser differential, zero changes to `src/safety/`!).
   - Build into a single transaction with secondary indexes created after bulk insert.

### 2.5 Scoped BM25 at 100,000 Notes (< 20 ms p95) and Normalized Graph Tables

| Option | 100k Scoped Search p95 | D-58 Exactness | Rebuild Overhead | Verdict |
|---|---:|---|---|---|
| Today's `fillScopedFts` copy per query | ~2,400 ms | Exact | None | Kept only for small scopes (< 256 notes) |
| Hand-written BM25 in JS | ~15–60 ms (bad on common terms) | Approximate | None | Rejected |
| **Persistent contentless per-project FTS5 tables (`>= 256` notes) + per-scope tables for large multi-project `permissions.yaml` scopes + normalized `memory_supersedes` table** | **< 5–15 ms** | **Exact (verified by differential oracle)** | **Zero (built lazily)** | **Chosen (D-95)** |

**Chosen design (following Fable's Q4 refinements):**
1. **Normalized auxiliary tables (`INDEX_SCHEMA_VERSION = 4`)**:
   - `memory_supersedes(project, superseded_id, superseder_id, superseder_created, superseder_status)` indexed by `(project, superseded_id, superseder_status)` — replaces the O(N²) `SUPERSEDED_BY_EXPR` correlated subquery everywhere (`search`, `list`, `getProject`).
   - `is_instruction INTEGER NOT NULL` column on `memories` + composite indexes — replaces `NOT EXISTS (SELECT 1 FROM json_each(m.tags) ...)`.
   - Cached prepared statements per `MemoryIndex` instance + direct `getById(id)` + SQL `GROUP BY` `readProjectSummary`.
2. **Exact-corpus scoped FTS5 (D-58 preserved)**:
   - Unscoped or scope covering all indexed projects -> query `memories_fts` directly.
   - Single project with `< 256` notes or multi-project scope with `< 256` total notes -> existing `temp.scoped_fts` (takes < 1 ms).
   - Single project with `>= 256` notes -> persistent contentless FTS5 table (`content=''`, `fts_p_<hash>`) built lazily on first query / background and maintained incrementally in every write transaction; native C `bm25()` runs in < 5 ms at 100k notes!
   - Large multi-project scopes from `permissions.yaml` -> bounded cache (cap e.g. 16) of persistent contentless scope FTS5 tables built lazily and maintained in write transactions.
   - Verified with a **differential oracle test** asserting identical result IDs and identical ordering against the v0.2.3 temp-table path!

---

## 3. Ambition 2: 200x More Useful (Prioritized with Rationale & Evidence)

Core product promise: **stop in one tool, open another, say "continue", and it picks up accurately on the same branch.**

| Priority | Workstream | Why It Directly Serves the Goal | Measurable Evidence |
|---:|---|---|---|
| 1 | **Continue that just works** (`memoir continue`, `memoir handoff`, structured handoff parser) | Eliminates manual copy-paste and forgotten context when switching tools on a feature branch | `scripts/bench-continuity.mjs` + tests: < 150 ms time to complete attributed briefing; 100% extraction accuracy across 10 cross-tool scenarios (same branch, switched branch, worktree, stale commit, legacy freeform, flagged isolation) |
| 2 | **Better recall** (code/identifier tokens, smart recency+branch+pin ranking respecting D-58, inline query operators `file:`/`symbol:`/`decision:`/`branch:`, opt-in local semantic search module without model download) | Developers search by filenames (`lock.ts`), symbols (`withWriteLock`), decision IDs (`D-85`), and current branch work — raw `unicode61` BM25 misses these | Recall benchmark test suite measuring MRR@5 / Top-1 hit rate before vs after across 25 code/decision/branch queries + D-58 non-leakage + mock-embedder RRF tests |
| 3 | **Memory quality** (`memoir doctor`, `src/quality/`, UI Quality tab) | Long-lived stores accumulate duplicates, contradictions, references to deleted files, and stale briefs; surfacing actionable suggestions keeps recall sharp without auto-editing user notes | Synthetic messy-store benchmark measuring precision/recall on duplicate clusters, contradictions, deleted-file references, and brief-freshness detection |
| 4 | **Timeline** (`memoir timeline`, `src/timeline/`, UI Timeline view) | Shows chronologically per project & branch what each tool (Claude Code, Cursor, Codex, user) did, decided, handed off, and superseded | Functional + paging tests + latency target (< 20 ms paged query on 10k notes) |
| 5 | **Zero friction install** (`memoir disconnect`, guided `memoir setup --verify` self-test, Node SEA `scripts/build-sea.mjs`) | Removes install/uninstall anxiety and proves cross-tool save->read works immediately after setup | End-to-end tests verifying clean disconnect (configs/skills/hooks/shortcuts removed, store intact) and setup verification roundtrip |
| 6 | **Lightweight tray app (Tauri + WebView2)** | Always-on quick access under 50 MB RAM idle | **Design-only (`docs/design-tray-app.md`)** — Rust/Tauri install (> 200 MB) skipped pending Hunar's approval, listed in final report |

All features uphold Principles 1–7: local-only, explicit saving, suggestions-not-rules, secrets refused / suspicious flagged, plain markdown source of truth, no AI brand names in product/package, and minimal prompts.

---

## 4. Workstreams, Team Assignments, and PR Order

### 4.1 Model Allocation
- **Neon (Lead)**: Architecture, roadmap, PR reviews, standalone shim / OS lock / journal / daemon modules, all safety-sensitive draft PRs (S1–S4), performance profiling and final benchmarking.
- **Opus 5.5 (medium effort)**: Well-scoped feature and query engineering PRs (PR 3 index edges/queries, PR 4 UI lazy paging, PR 5 continue/handoff, PR 6 better recall + semantic search, PR 7 memory quality, PR 8 timeline, PR 9 disconnect/setup-verify/SEA/tray design, S4 session-start hook).
- **SWE 2.1 Max (ultrafast)**: Mechanical / high-volume test and fixture work (PR 2 v0.2.3 compatibility harness from Neon's exact spec, benchmark extensions, UI/CLI snapshot updates, docs/changelog sweeps).
- **Fable 5.2 (advisor, sparingly)**: Consulted on major architecture/safety/lock/format/tradeoff calls (target 5–15 consultations total; recorded in `DECISIONS.md`).
- **Laptop limits**: Max 2 concurrent subagents (Fable consultations excluded); 1 heavy job at a time; Vitest `--maxWorkers=2`; clean up all temp stores.

### 4.2 Mergeable PRs (Squash-Merged to `main` Once Green + Reviewed)

| Order | Branch | Owner | Scope | Dependencies |
|---:|---|---|---|---|
| 1 | `docs/roadmap-100x` | Neon | This roadmap + `DECISIONS.md` D-91–D-95 + handoff | None |
| 2 | `test/compat-harness` | SWE 2.1 Max (Neon spec + review) | Golden snapshots (4 MCP tools, all CLI commands, UI APIs), byte-exact v0.2.3 store fixture manifest, upgrade roundtrip test, D-58 oracle, `scripts/bench.mjs` extensions (100k search, 8+-word save, real recovery timing) | PR 1 |
| 3 | `perf/index-queries-and-edges` | Opus 5.5 medium | `memory_supersedes` edge table, `is_instruction` column, SQL `readProjectSummary`, prepared statement cache, `getById`, lazy `main.ts` imports + compile cache | PR 2 |
| 4 | `perf/ui-lazy-paging` | Opus 5.5 medium | Paged `/api/projects`, `/api/activity`, `/api/held`, lazy `/api/left-in-place`, O(1) `memoryDetail`, UI pagination controls | PR 3 |
| 5 | `feat/continue-and-handoffs` | Opus 5.5 medium | Structured handoff parser/formatter, `memoir continue`, `memoir handoff`, continuation benchmark (`scripts/bench-continuity.mjs`) | PR 3 |
| 6 | `feat/better-recall` | Opus 5.5 medium | Code/identifier search tokens, D-58-safe smart ranking (recency/branch/pin), inline query operators (`file:`/`symbol:`/`decision:`/`branch:`), opt-in `src/semantic/` module (no model download) | PR 3 |
| 7 | `feat/memory-quality` | Opus 5.5 medium | `src/quality/` (duplicates, contradictions, stale file refs, fresh brief suggestion), `memoir doctor`, UI Quality tab, precision/recall tests | PR 4 |
| 8 | `feat/timeline` | Opus 5.5 medium | `src/timeline/`, `memoir timeline`, UI Timeline view with project/branch/writer filters & paging | PR 4 |
| 9 | `feat/zero-friction-install` | Opus 5.5 medium | `memoir disconnect`, `memoir setup --verify`, `scripts/build-sea.mjs`, `docs/design-tray-app.md` | PR 5 |
| 10 | `feat/daemon-and-shim-modules` | Neon | Standalone tested modules (off by default, zero save-pipeline/lock wiring yet): `src/server/fast-stdio.ts` + SDK conformance suite, `src/store/os-lock.ts`, `src/git/journal.ts`, `src/daemon/` | PR 3 |

### 4.3 Safety-Sensitive Draft Stack (Opened as **Draft PRs** Labeled `needs safety review`, NOT Merged)

Per the merge boundary (D-51 and mission rules), any PR touching `src/safety/`, `src/permissions/`, the save pipeline, the lock, trust/flagged marking, the index check, the session-start hook, or store format is opened as a draft labeled `needs safety review` and left for human safety review.

| Order | Branch | Base | Owner | Scope | Targets Hit |
|---:|---|---|---|---|---|
| S1 | `safety/fast-index-and-scoped-fts` | `main` | Neon | O(1) open + verify-on-read + async full check, parallel worker-pool rebuild (`parseMemory`+`scoreMemory` unchanged), persistent contentless per-project & per-scope FTS5 tables | Targets 6 & 7 (< 2 s rebuild, < 20 ms 100k search) |
| S2 | `safety/os-lock-and-bg-git` | `S1` | Neon | Wire OS SQLite lock (with legacy `.write.lock` sentinel + `MEMOIR_LEGACY_LOCK=1` fallback), wire standalone SQLite git journal + batched background committer into `save_memory` (flush on delete/reject/approve/import/reindex/activity), fast `.git/HEAD` stamp, direct in-memory index insert | Targets 2 & 5 (< 15 ms save p50, < 1 s recovery) |
| S3 | `safety/shared-daemon-and-fast-start` | `S2` | Neon | Wire shared background daemon + fast stdio shim (with `MEMOIR_NO_DAEMON=1` fallback) + optional SHA-256 permissions cache if cold start > 200 ms; run full 10k & 100k benchmarks | Targets 1, 3, 4 (all 7 targets green!) |
| S4 | `safety/session-start-continue-hook` | `main` | Opus 5.5 medium | Structured handoff + staleness indicator + fast startup in `memoir context --hook` (strictly keeping D-89 4,000-char cap and rules/brief/branch-handoff-only boundary) | Faster, richer session start |

---

## 5. Verification Gates (Every PR)

Every PR must pass before merge (or before marking draft ready for safety review):
1. `pnpm typecheck`
2. `pnpm lint`
3. `pnpm check:rules` (Windows-first scripts, LF line endings, no tracked store files or raw secrets, `AGENTS.md` untouched, approved runtime dependencies, synchronized `SERVER_INSTRUCTIONS`)
4. `pnpm test -- --maxWorkers=2` (full Vitest suite including `tests/compat/` golden snapshots & upgrade roundtrip)
5. Benchmark comparison (no metric regressed > 10% without a `DECISIONS.md` explanation; performance PRs report exact before/after numbers)
6. GitHub CI green on all matrix jobs (`windows-latest` and `ubuntu-latest`, Node 22 and 24)
7. Handoff note committed under `docs/handoffs/<slug>.md` and `CHANGELOG.md` ("Unreleased") updated for user-facing changes.
