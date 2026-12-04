# Handoff: test-save-git-timeouts Explicit 30 s timeouts for multi-save tests

Date: 2026-12-03   Role: Builder   Model: Gemini 4 Hydrogen (High)   Branch: test/save-git-timeouts   PR: pending

## Done
1. Added explicit `30_000` ms timeouts to the four multi-save tests in `tests/safety/pipeline/save.test.ts` that perform 2–5 saves through the real git path (`writes and indexes active and flagged notes`, `holds both forced and score-based reviews out of all three read tools`, `deduplicates on the stored body and tag set for active and flagged saves`, and `skips the duplicate check for a client that can write but not read the project (D-57)`), with no assertion changes.
2. Audited all test files under `tests/tools/`: `git-wiring.test.ts`, `server.test.ts`, `marking/read-tools.test.ts`, and `sdk.test.ts` already have `>= 30_000` ms timeouts on all save/server tests, and `marking/render-memory.test.ts` has only synchronous unit tests, so none needed changes.

## Not done
1. No changes to production code, assertions, or single-save/no-save tests.

## Tests run
| Command | Result |
|---|---|
| `pnpm vitest run tests/safety/pipeline/save.test.ts tests/tools` | pass (6 files: 59 passed, 4 POSIX-only skipped of 63) |
| `pnpm typecheck` | pass |
| `pnpm lint` | pass |

## Heavy commands skipped
`pnpm test` (full test suite requires owner OK per `AGENTS.md` section 8; not run).

## Spec or decision gaps
none

## Risks
1. A genuine hang in the four updated `tests/safety/pipeline/save.test.ts` cases now takes 30 s to fail instead of 5 s.
2. Single-save tests in `tests/safety/pipeline/save.test.ts` (1 save each, ~850 ms locally) retain Vitest's 5 s default.

## Next step
Review and merge into `main` once CI passes on Windows and Ubuntu.
