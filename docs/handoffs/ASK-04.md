# Handoff: ASK-04 Temporary demo

Date: 2026-12-11   Role: Builder and Orchestrator   Model: SWE 2.1 priority and Codex   Branch: feat/ask-demo integrated into feat/ask

## Done
SWE prepared the demo seed and CLI. Codex took over the worktree changes, integrated the server types, reviewed and ran them. Three fictional projects use a temporary store and a separate temporary provider configuration. The demo supplies review, handoff, decisions, instructions, a duplicate pair and activity.

## Not done
Abrupt process termination can leave a temporary folder. No cleanup of unrelated folders is attempted.

## Tests run
| Command | Result |
|---|---|
| `pnpm build` | pass |
| `vitest run tests/ui/demo.test.ts tests/ui/cli.test.ts tests/compat/cli.compat.test.ts --maxWorkers=1` | 6 passed |
| `node dist/cli/main.js ui --demo --no-open` | opened the default Ask tab with the demo label and three projects |

## Heavy commands skipped
Full suite belongs to the integration pass.

## Spec or decision gaps
None.

## Risks
Without Git, the demo can be browsed but actions that require history may be unavailable.

## Next step
Check the six browser states and the full suite on the integrated branch.
