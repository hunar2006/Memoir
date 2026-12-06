# Handoff: instruction-audit Agent instruction audit

Date: 2026-12-06   Role: Builder   Model: SWE-2.1   Branch: chore/instruction-audit   PR: https://github.com/hunar2006/Memoir/pull/112

## Done
1. Added dependency-free static and pull request rule checks with violation-catching unit tests.
2. Wired the checks into package scripts and CI, including Windows and Ubuntu workflow-shape checks.
3. Shrunk AGENTS.md, CONTRIBUTING.md, the Memoir skill files and the PR template while keeping AGENTS.md section 1 byte-identical.
4. Added handoff, brief, branch, commit, PR, dependency, safety, instruction-copy, naming, artifact, line-ending and documentation-style enforcement where reliable.

## Not done
1. Model identity, reviewer independence, owner approval, heavy-command permission, natural-language quality and path-construction judgment cannot be enforced reliably by repository checks; shortened prose remains for those.

## Tests run
| Command | Result |
|---|---|
| `pnpm vitest run tests/repo/agent-rule-checks.test.ts` | pass (44 of 44) |
| `pnpm typecheck` | pass |
| `pnpm lint` | pass |
| `node scripts/check-agent-rules.mjs` | pass (291 tracked files scanned outside evals/) |
| `git diff --check` | pass |
| `pnpm test` | pass (701 passed, 10 skipped, 62 files) |

## Heavy commands skipped
None. The owner explicitly authorized one full `pnpm test` run for this task.

## Spec or decision gaps
This owner-directed audit did not fit the normal task-id/brief workflow. I used the ad hoc id `instruction-audit` and did not invent a TASKS.md entry or protected brief.

## Risks
The new PR checks are intentionally strict about commit identity, one task id, handoff format and machine-checkable brief scope. An early full-suite invocation was started before final edits and terminated before completion; only the later completed run should count.

## Next step
Hunar reviews the pull request and decides whether the strict PR workflow should keep the owner-directed ad hoc exception.

## Follow up

The pull request rule check (scripts/check-pr-rules.mjs) was removed before merge. It required task ids in titles and commits and a handoff file in every PR, which would block outside contributors and most existing PRs. Branch and commit naming are now conventions in AGENTS.md section 6. The content checks in scripts/check-agent-rules.mjs stay.
