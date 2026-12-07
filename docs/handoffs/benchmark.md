# Handoff: benchmark

Date: 2026-12-07
Branch: feat/benchmark

## Done
- Added `scripts/bench.mjs`, outside the test suite.
- The benchmark seeds 10,000 notes into a temporary store, starts three MCP server processes together, saves concurrently, measures cold start and save latency, checks cross-process visibility, kills one writer while it holds the write lock, waits for the lock lease to become stale, rebuilds the index, and checks every acknowledged id.
- A small smoke run used temp `MEMOIR_HOME`, `HOME` and `USERPROFILE` values and passed end to end.

## Not done / risks
- The benchmark waits about 31 seconds after the kill because the write-lock lease correctly remains fresh until its normal stale threshold.
- Results are single-machine measurements, not a performance guarantee.

## Tests
- Small smoke benchmark: 30 notes, 2 saves per process, 6/6 acknowledged saves present, 12/12 cross-process reader pairs, zero lock timeouts.
- Full 10,000-note run: cold starts 20,518.3/5,816/5,807.6 ms; save p50 1,078.5 ms, p95 10,028.2 ms; 10 lock timeouts and 2 client request timeouts in 60 attempts; 48 saves acknowledged; 96/96 cross-process reader pairs found; after kill/restart/rebuild 48/48 acknowledged ids present.
- Full suite passed: 62 files, 697 tests passed, 11 skipped.

## Heavy commands skipped
- None.
