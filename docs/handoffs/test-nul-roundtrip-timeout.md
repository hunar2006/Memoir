# Handoff: NUL round trip test timeout

Task: ORCHESTRATOR.md follow up 3 (no task id). Built by the Head; handoff added by the Orchestrator after Sol's review.

## Done
- `tests/index/nul-roundtrip.test.ts`: the describe block gets an explicit 30 s timeout, the same limit P4-01 uses for its git tests. It timed out at the 5 s default three times on Windows Node 24 (runner I/O stalls; each case takes about 20 ms on Linux).
- No assertion changed. Most of the diff is Prettier reindenting.

## Not done
- No change to the code under test.

## Tests run
- CI: Windows and Ubuntu, Node 22 and 24.

## Heavy commands skipped
- None.

## Risks
- A real hang in this block now takes 30 s to surface instead of 5 s.

## Next step
- None.
