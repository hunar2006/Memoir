# Handoff: git integration test timeouts

Task: Windows runner flakiness fix (no task id). Built by the Head; handoff added by the Orchestrator after Sol's review.

## Done
- `tests/git/integration.test.ts`: removed five per-test 15 s timeouts that overrode the 30 s describe limit added in P4-01. One of them ("supports hold, import, adopt, catchup, and approve commits") timed out at 15 s on Windows Node 24 in PR #39.
- No assertion changed.

## Not done
- No change to the git library.

## Tests run
- CI: Windows and Ubuntu, Node 22 and 24.

## Heavy commands skipped
- None.

## Risks
- A real hang in these tests now takes 30 s to surface instead of 15 s.

## Next step
- None.
