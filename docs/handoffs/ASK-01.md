# Handoff: ASK-01 Quality contradictions and get_project description

Date: 2026-12-11   Role: Builder   Model: SWE-2.1   Branch: fix/ask-quality   PR: not opened

## Done
1. Quality now treats normalized, otherwise equivalent opposite directives such as `Always use pnpm.` and `Never use pnpm.` as contradictions even when the phrase is too short to have two shared subject tokens.
2. Duplicate clustering no longer joins the direct edge between those opposite directives; same-polarity repeated directives still cluster as before, and different-context directives are not paired.
3. `get_project`'s tool description is the approved sentence with the curly apostrophe, and the MCP tools golden matches it.

## Not done
1. SPEC.md still has the prior `get_project` description; the Head owns that file.
2. Full test suite not run, per the task limits.

## Tests run
| Command | Result |
|---|---|
| `node node_modules/vitest/vitest.mjs run tests/quality/quality.test.ts --maxWorkers=2` | pass (17 of 17) |
| `node node_modules/vitest/vitest.mjs run tests/compat/mcp-tools.compat.test.ts --maxWorkers=1` | pass (2 of 2) |
| `node node_modules/typescript/bin/tsc --noEmit` | pass |
| `node node_modules/eslint/bin/eslint.js src/quality/analyze.ts tests/quality/quality.test.ts src/tools/schemas.ts` | pass |
| `node scripts/check-agent-rules.mjs` | pass |

`pnpm exec vitest ...` was tried first, but pnpm attempted a modules-directory sync in this fresh worktree and aborted before installing or testing. No install ran; the existing parent `node_modules` was junctioned as allowed and binaries were invoked directly.

## Heavy commands skipped
Full test suite.

## Spec or decision gaps
SPEC.md and the implemented tool description temporarily differ until the Head lands the approved SPEC edit.

## Risks
The equivalence check is literal after normalization: paraphrases and synonyms can still be missed, and the contradiction heuristics remain regex based.

## Next step
Head updates SPEC.md with the approved `get_project` sentence; Supervisor reviews the quality heuristic diff.
