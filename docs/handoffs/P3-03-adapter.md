# Handoff: eval adapter uses Memoir's production scorer

Task: P3-03 prerequisite (ORCHESTRATOR.md follow up 2)   PR: pending

## Done
1. `createProductionAdapter()` in `scripts/eval/adapter.ts` wraps `scoreMemory`, so eval numbers include the D-34 union rule, D-56 placeholders and any memory profile.
2. The eval CLI now uses it by default; the interim vendor adapter stays exported for its existing tests.
3. Test: the adapter matches `scoreMemory` on clean, hidden Unicode, placeholder and tagged inputs, and passes `validateScoreResult`.

## Not done
No eval run on the full set (heavy command, needs Hunar's OK). Phase 3 numbers come from P3-03.

## Tests run
`pnpm vitest run tests/eval` (50 passed), `pnpm typecheck`, `pnpm lint`.

## Risks
None known. Does not touch `evals/` or `src/`.

## Next
Sol review, merge, then P3-03 runs tuning then held out once.
