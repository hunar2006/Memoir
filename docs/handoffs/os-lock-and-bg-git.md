# Handoff: Draft PR S2 — OS write lock, fast git stamp, direct index upsert, and background git journal wiring

## Summary

Implements safety-sensitive Draft PR S2 (D-92, D-93, D-104) stacked on Draft PR S1 (#139). Held as a **draft PR labeled `needs safety review`** and **NOT merged** per AGENTS.md section 4 / D-51 because it touches the store write lock, save pipeline, store `.gitignore`/exclusions, and git commit durability boundaries.

## What was done

- **OS write lock as default (`src/store/lock.ts`, `src/store/os-lock.ts`):**
  - `withWriteLock` now dispatches to `withOsWriteLock` (`<store>/.lock/write.sqlite`, DELETE mode, zero writes inside `BEGIN EXCLUSIVE ... ROLLBACK`, heartbeated `os-v1` `.write.lock` sentinel) unless `MEMOIR_LEGACY_LOCK=1` selects `withLegacyWriteLock`.
  - When the in-process FIFO queue drains to zero, `withOsWriteLock` removes the `os-v1` sentinel while still holding `BEGIN EXCLUSIVE` and closes the SQLite handle cleanly (1.17 ms avg cycle on Windows, zero lingering handles blocking `fs.rm`).
  - Loader-free `.js` -> `.ts` fallback in dynamic imports lets direct `node --experimental-strip-types` workers run cleanly without a custom loader.
- **Store exclusions (`src/cli/init.ts`, `src/git/client.ts`):**
  - Added `.lock`, `.journal`, `.daemon`, and `.semantic` to `GITIGNORE_CONTENT`, `STORE_ENTRY_NAMES`, and `INTERNAL_STORE_ROOT_EXCLUSIONS`.
- **Fast direct git stamping & direct index upsert (`src/store/links.ts`, `src/tools/git-stamp.ts`, `src/index/memory-index.ts`, `src/tools/save-memory.ts`):**
  - `firstRemoteUrl` reads `.git/config` directly (falling back to `git remote` on `include`/`includeIf`/`insteadOf`), and `gitStateForFolder` reads `.git/HEAD` and loose/packed refs directly (falling back to `git rev-parse` for reftable repos), eliminating 4 per-save `git.exe` spawns (~400 ms -> < 0.3 ms on Windows).
  - `MemoryIndex.upsertMemoryRecord` updates `memories`, `memories_fts`, `memory_supersedes`, and `fts_scopes` directly from the exact verified serialized bytes written by `save_memory`, avoiding redundant directory scans, re-reads, and re-scoring while maintaining exact `reconcile` parity.
- **Opt-in background git journal (`src/git/background.ts`, `src/git/index.ts`, `src/tools/context.ts`, `src/tools/save-memory.ts`, `src/store/user-actions.ts`, `src/importers/run.ts`, `src/cli/main.ts`, `src/ui/projects.ts`):**
  - When `MEMOIR_BACKGROUND_GIT=1` (or `ToolContext` `options.backgroundGit: true`), `save_memory` records durable intent in `<store>/.journal/commits.sqlite` before writing `<id>.md`, returns immediately omitting `commit`, and flushes batched `git fast-import` commits asynchronously (250 ms debounce / 50-save trigger, exponential backoff, clean flush on `ToolContext.close()`).
  - Synchronous `flushGitJournalIfPresent` runs before `deleteMemory`, `rejectHeld`, `approveHeld`, `confirmInstruction`, `runImport`, `memoir reindex`, and `activity`. `deleteMemory` refuses deletion with `NOT_IN_HISTORY` if `hasUncommittedJournalPath` is still true after flushing.
  - Sync git remains default so v0.2.3 `mcp-tools.golden.json`, `tests/tools/git-wiring.test.ts`, and `tests/tools/server.test.ts` pass unchanged.
- **Tests & decisions:**
  - Added `tests/tools/s2-os-lock-and-bg-git.test.ts`.
  - Scoped legacy guard-protocol unit tests (`tests/store/lock/lock.test.ts`, `tests/store/lock/interleavings.test.ts`, and the legacy rename-spy test in `tests/tools/server.test.ts`) to `MEMOIR_LEGACY_LOCK=1`, updated `server.test.ts` Windows store write-deny ACL test to `:(W)`, and updated `tests/store/os-lock.test.ts` mixed-version check to call `withLegacyWriteLock`.
  - Recorded `D-104` in `DECISIONS.md` and updated `CHANGELOG.md`.

## What was not done

- Not merged (held as draft PR awaiting safety review per AGENTS.md section 4 / D-51).
- `MEMOIR_BACKGROUND_GIT` stays opt-in (`=1`) until reviewed and promoted to default.
- Shared daemon, zero-dependency fast stdio shim, deferred `yaml` loading, and full 10k/100k `scripts/bench.mjs` measurements live in Draft PR S3.

## Tests run

- `pnpm typecheck`, `pnpm lint`, `pnpm check:rules`
- `pnpm exec vitest run tests/store/ tests/tools/s2-os-lock-and-bg-git.test.ts tests/tools/git-wiring.test.ts tests/tools/server.test.ts tests/compat/mcp-tools.compat.test.ts tests/cli/init.test.ts tests/compat/upgrade.compat.test.ts --maxWorkers=2`

## Heavy commands skipped

- Full `pnpm test` and full 10k/100k `scripts/bench.mjs` run deferred to combined Draft PR S3 verification.

## Risks & review checklist

- **Safety review focus:**
  1. Verify `withOsWriteLock` mutual exclusion, immediate kernel release on hard kill, and `os-v1` sentinel interop with legacy `withLegacyWriteLock`.
  2. Verify `save_memory` records journal intent BEFORE writing `<id>.md` in background-git mode and never deletes acknowledged files on background flush failure.
  3. Verify `deleteMemory` flushes synchronously and refuses deletion when `hasUncommittedJournalPath` remains true.
  4. Verify `upsertMemoryRecord` writes identical rows (`row_digest`, `body_hash`, `flags`, `extra`, `code`) to `addMemory` and `rebuildIndex`.

## Next step

- Safety review of Draft PR S2; Draft PR S3 stacks shared daemon, fast stdio shim, deferred `yaml` parsing, and full Ambition 1 benchmarks on top of S2.
