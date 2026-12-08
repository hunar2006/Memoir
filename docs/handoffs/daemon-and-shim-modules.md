# Handoff: PR 10 standalone daemon, fast stdio shim, OS lock and git journal modules

Date: 2026-12-07   Role: Lead Engineer / Orchestrator   Model: Neon (`gemini-4-neon`)   Branch: `feat/daemon-and-shim-modules`   PR: pending

## Done
Implemented all four standalone, off-by-default 100x performance building blocks following Fable 5.2 Consultation #3 (recorded in `DECISIONS.md` D-102):

1. **`src/store/os-lock.ts`** (+ `tests/store/os-lock.test.ts`, 6/6 pass):
   - OS-backed per-operation write lock via `node:sqlite` (`BEGIN EXCLUSIVE` ... `ROLLBACK` on `<store>/.lock/write.sqlite` in DELETE journal mode, `timeout: 0` with in-process FIFO and async jitter retry).
   - Heartbeated `os-v1` legacy `.write.lock` sentinel managed exclusively under the SQLite lock so v0.2.3 writers fail safe with `LOCK_TIMEOUT` while active legacy locks block new writers cleanly.
   - Real 3-process concurrency test (45 updates, 0 timeouts, 0 lost updates) and hard-kill `SIGKILL` recovery test (< 1,000 ms).
   - `acquireSingletonLock` helper for `.lock/daemon.sqlite` and `.lock/git.sqlite`.
2. **`src/git/journal.ts`** (+ `Buffer` stdin support in `src/git/runner.ts`, `tests/git/journal.test.ts`, 5/5 pass):
   - Standalone durable journal `<store>/.journal/commits.sqlite` (WAL, `synchronous = FULL`), separate `.lock/git.sqlite`.
   - Flushes pending saves via one hermetic `git fast-import --done --date-format=raw --export-marks` into temporary `refs/memoir/batch-<uuid>`, two-phase `prepared` durability + single `update-ref --stdin` atomic CAS + idempotent `merge-base`/`ls-tree` replay.
   - Safe `.git/index` sync via `update-index -z --index-info` ONLY for paths absent or matching pre-batch HEAD (never `read-tree HEAD`, preserving unrelated user staged edits).
   - Verified 25 saves batched in 1.3 s with 25 exact SPEC 11.4 commits, external-edit skip, idempotent replay, and unborn repo support.
3. **`src/server/fast-stdio.ts`** (+ `tests/server/fast-stdio.test.ts`, 3/3 pass):
   - Zero eager `@modelcontextprotocol/sdk` import; raw `Buffer` `0x0A` framing (16 MiB cap, multibyte UTF-8 safe); `params.arguments` passed by reference preserving `__proto__`; one-way lazy SDK replay on unknown methods; mid-save `ping` concurrency; `notifications/cancelled`; graceful EOF drain.
   - Differential corpus test proves deep-equal wire output against the pinned `@modelcontextprotocol/sdk` `Server` and exact `SUPPORTED_PROTOCOL_VERSIONS` parity.
4. **`src/daemon/` (`protocol.ts`, `server.ts`, `client.ts`, `index.ts`)** (+ `tests/daemon/daemon.test.ts`, 6/6 pass):
   - Randomized per-instance Windows named pipe (`\\.\pipe\memoir-<hash16>-<32hex>`) / POSIX `0700` socket with strict regex validation blocking pipe squatting and UNC `\\host\pipe\...` NTLM leaks.
   - Hardened `endpoint.json` (`lstat`, `O_NOFOLLOW`, 4 KiB cap, POSIX `0600`/uid/`nlink === 1`), `.lock/daemon.sqlite` OS singleton guard, mutual HMAC-SHA256 challenge-response (server proves token ownership first; token never crosses pipe), connection-bound `{ client, projectDirs }`, FIFO mutating-call queue, and idle auto-shutdown.

## Not done
None of these modules are wired into the default save pipeline, lock, or `memoir serve` yet; wiring happens in the safety-reviewed draft PR stack S1–S3 (labeled `needs safety review`, not merged).

## Tests run
- `pnpm exec vitest run tests/store/os-lock.test.ts tests/git/journal.test.ts tests/server/fast-stdio.test.ts tests/daemon/daemon.test.ts --maxWorkers=2`: pass (4/4 files, 20/20 tests)
- `pnpm typecheck`: pass
- `pnpm lint`: pass
- `pnpm check:rules`: pass (347 tracked files)

## Heavy commands skipped
Full suite (covered by GitHub CI on Windows & Linux Node 22/24 after opening PR, and locally on the full stack).

## Risks
- Modules are standalone and unused by default runtime paths, so risk to v0.2.3 behavior is zero until S2/S3 wire them in.

## Next step
Open PR #138 stacked on PR #136, land PRs #134–#136 + #138 once CI passes, then build safety draft stack S1 → S2 → S3 and run the full 10,000-note & 100,000-note benchmarks.
