# Handoff: P4-04 part 1, Claude text splitter

Task: P4-04 (part 1 of 2)   PR: pending

## Done
1. `splitClaudeMemoryText` in `src/importers/claude-split.ts` implements SPEC 12 item 8 (D-38): bullets and numbered lines lose their markers, indented lines join the bullet above, other lines are items, headings and lines ending in `:` are titles, a `[date] - ` prefix stays. CRLF, a leading BOM and blank lines handled; a blank line ends a bullet; a lone marker is dropped.
2. Table tests in `tests/importers/claude-split.test.ts`.

## Not done (part 2, needs P4-06 for commits)
The `memoir import claude` command: stdin or `--file`, input size cap, pipeline per item, `--dry-run`, one commit per run, summary counts.

## Tests run
`pnpm vitest run tests/importers` (10 passed), `pnpm typecheck`, `pnpm lint`.

## Risks
Pure function, no I/O. The join keeps a nested bullet's marker inside the parent item, which reads naturally.
