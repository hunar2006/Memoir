# Handoff: token efficiency (v0.3.1)

Date: 2026-12-09   Role: Orchestrator   Model: Claude Opus 5.5   Branch: feat/token-efficiency   PR: see branch

## Done
1. `get_project`: brief and handoff in their own slots in both channels, removed from `memories`; whole recent notes within a 6,000 character budget (floor 3); footer with the cursor; `kind` on each instruction.
2. Body escaping limited to `&` and `<` (SPEC 8 amended); attributes unchanged.
3. Agent handoffs capped at 2,000 characters; `LONG` warning over 600.
4. Server instructions and skill no longer say nothing is read at session start.
5. `tests/compat/token-budget.test.ts` with `gpt-tokenizer` (dev only): per surface budgets at +10%, busy startup at most 2,000 tokens per channel, quality gate on brief, next step and trust labels.
6. `docs/channel-test.md`: a no code test of which channel each app shows its model.
7. D-107, SPEC 7.3, CHANGELOG, both reviews saved.
8. Follow up branch `feat/search-passages`: long search hits return a 600 character passage marked `excerpt_of`; `search_memory` takes `ids` to return chosen notes whole (permission checked). Done in the tool layer rather than FTS5 `snippet()`, so ranking and the index are untouched.

## Not done
1. Run the channel test in each app (needs the owner's laptop).
2. Trim per note metadata and the `writers` and `tags` arrays: waits on the channel test; touches the structured schema.
3. The server instructions are still repeated as the skill's first paragraph (a test keeps them identical).

## Tests run
| Command | Result |
|---|---|
| `npx tsc --noEmit -p .` | pass |
| `npx vitest run tests/tools tests/compat tests/cli` | pass |

## Heavy commands skipped
Full suite (left to CI).

## Spec or decision gaps
`limit` is now an upper bound, not an exact page size, for `get_project`.

## Risks
A client that relied on the brief or handoff appearing inside `memories` will no longer find them there; they are in `brief` and `handoff`. Unescaped `>` and `"` in bodies are safe inside `<memory>` but change byte output.

## Next step
Run docs/channel-test.md in all four apps and record the results.
