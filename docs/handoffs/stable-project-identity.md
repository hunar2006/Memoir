# Handoff: stable project identity

Date: 2026-12-07   Role: Builder   Model: SWE-2.1   Branch: feat/stable-project-identity   PR: pending

## Done
1. Automatic project detection now uses the first git remote URL, falling back to the resolved repo root path, and persists identity-to-slug mappings in `project-identities.yaml`.
2. Same-named unrelated repos receive distinct generated slugs; clones sharing a first remote share a project.
3. Valid linked worktrees resolve to the main checkout only when the `.git` file, worktree location and `commondir` all agree; malformed and submodule `.git` files keep the old behavior.
4. Conflicting explicit and stored identities detect nothing and tell the user to run `memoir link`.

## Not done
1. No attempt is made to recognize the same remote under different URL spellings or protocols.

## Tests run
| Command | Result |
|---|---|
| `pnpm typecheck` | passed |
| `pnpm lint` | passed |
| `npx vitest run tests/store/links.test.ts` | passed: 11 tests |
| `pnpm test` | passed: 62 files, 699 tests passed, 11 skipped |

## Heavy commands skipped
none

## Spec or decision gaps
D-86 added.

## Risks
Windows short (8.3) paths are canonicalized with realpath before comparing worktree metadata and path identities.
The first remote is whatever `git remote` prints first; different spellings of one remote are different identities.

## Next step
Open the review PR.
