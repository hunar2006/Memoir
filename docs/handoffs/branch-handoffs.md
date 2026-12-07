# Handoff: branch handoffs

Date: 2026-12-07   Role: Builder   Model: SWE-2.1   Branch: feat/branch-handoffs   PR: pending

## Done
1. A save tagged `handoff` now supersedes only the latest active handoff with the same `git_branch` stamp in the same project.
2. `get_project` returns a dedicated `handoff` object and leads its text with the current-branch handoff or a clear other-branch message.
3. `memoir context` and the session hook select handoffs by branch and say when the latest handoff is from another branch.
4. Unstamped legacy handoffs remain usable as legacy project handoffs.

## Not done
1. Other-branch handoffs remain in the ordinary memory list; the dedicated handoff field and leading text are the branch-aware presentation.

## Tests run
| Command | Result |
|---|---|
| `pnpm typecheck` | passed |
| `pnpm lint` | passed |
| `npx vitest run tests/tools/supersede.test.ts tests/cli/add-context.test.ts` | passed: 14 tests |
| `npx vitest run tests/cli/add-context.test.ts` | passed: 9 tests |
| `pnpm test` | passed: 62 files, 697 tests passed, 11 skipped |

## Heavy commands skipped
none

## Spec or decision gaps
D-87 added.

## Risks
When no git branch can be determined, handoffs without stamps are treated as matching one another.

## Next step
Open the PR after the full suite.
