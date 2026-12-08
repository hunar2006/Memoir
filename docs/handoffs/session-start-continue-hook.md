# Handoff: S4 session-start hook renders structured handoffs with staleness

Date: 2026-12-07   Role: Builder (implementation sub-agent)   Model: Claude Opus 5.5   Branch: t3/structured-handoff-staleness (intended PR branch `safety/session-start-continue-hook`)   PR: none yet (draft, `needs safety review`)

## Done
1. `memoir context --hook` (`src/cli/context.ts`) renders a structured handoff (D-97) as single lines in priority order: `Latest handoff (<writer><staleness>): Goal: ...`, then `Handoff next:`, `Handoff open:`, `Handoff done:`, `Handoff decisions:`, `Handoff files:` (empty sections omitted). The cap therefore drops Done/Files before Goal/Next.
2. Freeform (legacy) handoffs render exactly as before: `Latest handoff (<writer><staleness>): <flattened content>`.
3. Every handoff field, and the handoff writer, goes through `flattenDisplayLine`, so a newline, U+2028, CR or bidi control inside a field can't start a new `Rule (` or `Global rule (` line.
4. Staleness suffix: `, N commit(s) since`, `, stale: Nd old`, or both; empty when fresh. Commit count comes from `hookCommitsBehind`: `git -C <folder> rev-list --count <hash>..HEAD` only when the stored `git_commit` matches `/^[0-9a-f]{7,64}$/i`, skipped when it equals the current HEAD, 1,500 ms timeout, `windowsHide`, hermetic env (`buildHermeticGitEnv`), and any error gives no count.
5. `formatSessionStartContext` takes a new optional trailing `meta` argument (`{ now?, commitsBehind? }`); existing positional callers are unchanged. New exports: `SessionStartMeta`, `handoffStalenessNote`, `hookCommitsBehind`.
6. The hook now reads the index first, closes it, and then runs the git count and formats. Selection logic (rules, brief, handoff filters and permission checks) is unchanged.

## D-89 boundary check
- Cap `CONTEXT_HOOK_LIMIT` 4,000, whole lines only, and the first line that doesn't fit stops output: unchanged.
- Content sources: project, branch, active user-confirmed rules (project, plus global only with `canReadProject(permission, "global")`), active trusted brief, current-branch active handoff. No new source added.
- `canReadProject(permission, found.project)` gate, silent exit 0 on any error, and the cursor, codex and plain framings: unchanged.

## Not done
1. Rule and brief labels still print `writer` unflattened, as before. Writers come from the index, not free text, so this PR leaves them alone.
2. Did not push or open the PR (as briefed).

## Tests run
| Command | Result |
|---|---|
| `pnpm typecheck` | pass |
| `pnpm lint` | pass |
| `pnpm check:rules` | pass |
| `pnpm exec vitest run tests/cli/context-hook-structured.test.ts tests/cli/add-context.test.ts tests/cli/brief.test.ts tests/cli/continue.test.ts tests/cli/setup.test.ts --maxWorkers=2` | pass (56 of 56) |

The brief names `tests/cli/context.test.ts`, which doesn't exist. The existing hook tests are in `add-context.test.ts`, `brief.test.ts` and `setup.test.ts`, so I ran those.

## Heavy commands skipped
Full test suite and evals (not requested). `pnpm` installed packages from the lockfile in this fresh worktree before running typecheck. Nothing was installed beyond the lockfile.

## Spec or decision gaps
1. A structured handoff with no `Goal:` (for example only Done and Next) renders `Goal: (none)`. This choice is mine; the spec doesn't cover it.
2. Handoffs of any age are still shown by the hook (as before; `selectHandoff` has no age cutoff there). Old ones now carry the `stale:` tag rather than being hidden.

## Risks
- Adds one `git` child process to session start, but only when the handoff commit differs from HEAD. It is bounded at 1.5 s, so worst-case hook latency goes up by that much.
- Neon review hardening applied: `hookCommitsBehind` passes `-c core.fsmonitor=false -c core.hooksPath= -c protocol.allow=never` in addition to `buildHermeticGitEnv()` so repo-local `.git/config` cannot invoke `fsmonitor` or hooks during session start.

## Next step
Opened as a **draft PR** labeled `needs safety review` (not merged). Awaiting D-51 safety review before merge.
