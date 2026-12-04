# Handoff: held-reply Save reply says when a note is held

Date: 2026-12-04   Role: Head   Model: Claude Opus 5.5   Branch: fix/held-for-review-reply   PR: see PR body

## Done
1. A `save_memory` call whose note goes to review now replies "Held memory <id> for review in <project>." instead of "Saved memory ...".
2. A duplicate of a held note replies "Already held memory ...". Active and flagged replies are unchanged.
3. Structured content is unchanged (`status: "review"`, `searchable: false`).

## Not done
1. Nothing else. The wording is the owner's decision: do not merge until Hunar picks it.

## Tests run
| Command | Result |
|---|---|
| `npx vitest run tests/safety/pipeline/save.test.ts` | pass (10 of 10) |
| `pnpm typecheck` | pass |
| `pnpm lint` | pass |

## Heavy commands skipped
Full test suite (left to CI).

## Spec or decision gaps
SPEC section 7 fixes the structured output, not the text line, so no spec change is needed.

## Risks
Touches the save pipeline file, so D-51's safety merge path applies even though no tier logic changed.

## Next step
Owner picks the wording, then review and merge.
