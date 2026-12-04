# Handoff: init-commit memoir init commits its setup files

Date: 2026-12-04   Role: Head   Model: Claude Opus 5.5   Branch: feat/init-commit   PR: see PR body

## Done
1. `memoir init` commits `.gitignore`, `.gitattributes` and `permissions.yaml` as `init(user): store setup`, authored by `user`, right after `ensureRepo`.
2. The store's working tree is clean after init. The first save commits on top of it.
3. If that commit fails, init still exits 0 and prints `[memoir] GIT_FAILED: setup files were not committed`; the store works and the next save commits normally. Without git, nothing changes.

## Not done
1. No SPEC or DECISIONS change: this waits on the owner's decision.

## Tests run
| Command | Result |
|---|---|
| `npx vitest run tests/cli/init.test.ts` | pass (31, 2 skipped) |
| `pnpm typecheck` | pass |
| Manual: init, one save over MCP, `git log` | 2 commits, clean status |

## Heavy commands skipped
Full test suite and tests/git/integration.test.ts (left to CI).

## Spec or decision gaps
SPEC is silent on whether init commits. `permissions.yaml` in git means permission edits show up in `git status` until someone commits them.

## Risks
New `StoreGit.commitInit` reuses `commitWithWorkspace` with three paths; reviewers should check it on Windows CI.

## Next step
Owner decides; if yes, record it in DECISIONS.md and SPEC section 11, then review and merge.
