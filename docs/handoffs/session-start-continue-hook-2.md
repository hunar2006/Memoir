# Handoff: S4 session-start safety audit fixes

Date: 2026-12-07 · Role: Builder · Model: GPT-6.2 Sol · Branch: `fix/s4-audit` · [Draft PR #137](https://github.com/hunar2006/Memoir/pull/137)

## Done

1. The session hook selects an active handoff from the session worktree’s exact branch and counts commits against that worktree’s HEAD. Explicit reads retain legacy fallback.
2. A session resolved to `global` can load confirmed rules with read access. It skips briefs and handoffs.
3. The hook flattens displayed branch metadata and applies the 4,000-character cap to the complete context block.
4. Hook Git reads use an absolute executable and the hermetic Git environment. Structured handoff parsing accepts `Open:` and keeps notes with introductory text as free text.

## Not done

The commit stays local. Live client hooks and CI were outside this verification run.

## Tests run

| Command | Result |
|---|---|
| `pnpm typecheck` | Pass |
| `pnpm lint` | Pass |
| `pnpm check:rules` | Pass |
| `pnpm exec vitest run tests/cli/context-hook-structured.test.ts tests/cli/brief.test.ts tests/cli/continue.test.ts tests/cli/add-context.test.ts tests/tools/supersede.test.ts tests/store/links.test.ts --maxWorkers=2` | 66 passed in 6 files |
| `pnpm exec vitest run tests/git/validate-and-messages.test.ts --maxWorkers=2` | 12 passed in 1 file |

## Heavy commands skipped

Full test suite and evaluations. The offline lockfile install reused 218 packages and downloaded zero.

## Spec or decision gaps

Session start skips handoff selection when the branch is unavailable, including detached HEAD. The remote branch name was unavailable, so the fix uses the local tracking ref after confirming its SHA matched `refs/pull/137/head`.

## Risks

Hermetic remote lookup uses repository-local configuration. A global Git URL rewrite can produce a different remote identity than older versions, which still retain their recorded path identity.

## Next step

Send the local commit through the independent S4 review before updating the draft PR.
