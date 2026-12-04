# Handoff: windows-ci-timeouts Fewer Windows CI timeouts

Date: 2026-12-04   Role: Head   Model: Claude Opus 5.5   Branch: test/windows-ci-timeouts   PR: see PR body

## Done
1. New `vitest.config.ts`: on Windows only, 2 workers, 30 s test and hook timeouts. Linux is unchanged.
2. The 1,000-note import and catchup test gets 120 s instead of 60 s.

## Not done
1. No test logic changed. If a test still times out with 2 workers, that test needs its own look.

## Tests run
| Command | Result |
|---|---|
| `pnpm typecheck`, `pnpm lint` | pass |
| `npx vitest run tests/safety/pipeline/save.test.ts` | pass (config loads) |

## Heavy commands skipped
Full suite (CI runs it on Windows).

## Spec or decision gaps
none

## Risks
Windows CI gets slower (about 3 min before; expect 4 to 5). The 15 minute job limit leaves room.

## Next step
Watch the next few PRs' Windows jobs.
