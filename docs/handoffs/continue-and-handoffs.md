# Handoff: continue-and-handoffs (core modules)

Date: 2026-12-07   Role: Builder (implementation sub-agent)   Model: Claude Opus 5.5   Branch: t3/continue-handoff-briefing (PR branch to be `feat/continue-and-handoffs`)   PR: not opened (integration pending)

## Done
1. `src/tools/handoff-format.ts`: `parseHandoff`, `formatStructuredHandoff`, `renderHandoffBriefing`. Handoffs stay plain markdown with the `handoff` tag, so the store format does not change. Sections are `Goal`, `Done`, `Decisions`, `Files`, `Next` and `Open questions`. Each can be written as a `## Heading`, a `Label:` line or a `**Label:**` line. Items can be bullets, numbered lines or inline lists: `;` separates items, and `,` separates file paths. Fewer than two sections means the note is `structured: false` (legacy freeform). Formatter output uses LF, is at most 8,000 code points (it drops items from the longest section until it fits) and round-trips through the parser. Rendering escapes hidden code points with `displayHiddenCodePoints` / `flattenDisplayLine`.
2. `src/cli/continue.ts`: `buildContinueBriefing`, `formatContinueBriefing`, `continueBriefingJson`, `runContinueCommand` and `gitHere`. The index is read only and no write lock is taken. Project detection and `git rev-parse` run in parallel. Git checks use the working folder's own toplevel and branch, so a linked worktree gets its own branch and project identity still comes from the main checkout. Repo checks run only when the working folder resolves to the requested project. The briefing includes:
   - rules: user-written or user-confirmed active rules only. Unconfirmed tool instructions go in `suggestions` and are left out of `--short` (D-85).
   - the brief.
   - the branch handoff: active notes first, then flagged ones marked `[flagged]` with a warning. Review notes are never shown. An other-branch handoff is labeled with its branch.
   - `commitsSinceHandoff`, from `git rev-list --count` with a 2 s timeout and a hex-validated commit.
   - `missingFiles`, plus `unsafeFiles` for paths that resolve outside the repo root. Those paths are never stat'd.
   - up to 5 active `decision` notes on this branch or unstamped.

   Text output caps: `--short` 1,500 characters, full 6,000, cut at whole lines with a marker. `--json` returns every field. Hidden code points in stored strings are escaped there too.
3. `src/cli/handoff.ts`: `runHandoffCommand` saves through `runImport` as writer `user`, so the secret refusal and safety tiers apply. It detects the project from cwd and stamps `git_branch`/`git_commit` from the working folder. `--from-git` adds up to 15 paths from `git status --porcelain` and `git diff --name-only HEAD~1..HEAD`, all run in the detected repo. The new note supersedes the latest active handoff on the same branch only (D-87).
4. `src/importers/run.ts`: optional `git_branch` and `git_commit` on `ImportItem`, passed through to the file. Behavior is unchanged when they are absent.
5. `tests/cli/continue.test.ts`: 4 format tests and the 10 scenarios from the brief.
6. `scripts/bench-continuity.mjs`: standalone, uses temp dirs and cleans up. Run `pnpm build` first.

## Not done
1. CLI dispatch in `src/cli/main.ts` and the `--help` golden in `tests/compat/golden/` are left for integration (Neon), as the brief says. Wire it like this: `continue` → `runContinueCommand(rest)` and `handoff` → `runHandoffCommand(rest)`.
2. No MCP tool or `get_project` change uses the parser yet.

## Tests run
| Command | Result |
|---|---|
| `pnpm typecheck` | pass |
| `pnpm lint` | pass |
| `pnpm check:rules` | pass (318 tracked files) |
| `pnpm exec vitest run tests/cli/continue.test.ts --maxWorkers=2` | pass (14 of 14) |
| `pnpm build && node scripts/bench-continuity.mjs` | 10/10 scenarios. Latency on 1,001 notes, 50 runs: p50 94.5 ms, p95 139.9 ms (target < 150 ms, Windows 11) |

## Heavy commands skipped
Full test suite (`pnpm test`), not run per the brief.

## Spec or decision gaps
1. A flagged handoff can be selected when no active handoff fits at that tier, for example a flagged exact-branch note beating an active unstamped one. It is always shown with `[flagged]`. `selectHandoff` (used by `context` and the hook) still ignores flagged notes, so the two selections differ on purpose.
2. Notes written into the store without a Memoir commit are adopted as writer `external` on a git-backed rebuild and excluded as untrusted. The tests save other-branch handoffs through the CLI for this reason.

## Risks
1. Most of the latency is git process spawns on Windows (2 to 3 per run). p95 is close to 150 ms on this machine.
2. `detectProject` can record a new project identity in the store on first run in a repo. That matches the existing `context` hook behavior.

## Next step
Integrated by Neon on `feat/continue-and-handoffs`: wired `continue` and `handoff` into `src/cli/main.ts`, recorded `D-97` in `DECISIONS.md`, updated `tests/compat/golden/cli.golden.json`, `docs/cli.md`, `CHANGELOG.md`, and `skill/memoir/SKILL.md` (opening paragraph unchanged). Ready for full suite verification and PR merge.
