# Handoff: PR 4 perf/ui-lazy-paging

Date: 2026-12-07   Role: Builder   Model: Claude Opus 5.5   Branch: perf/ui-lazy-paging   PR: not opened (local commit only)

## Done
1. `memoryDetail` uses `index.getById(id)` instead of paging through the project. The row counts only when it is what `index.list({ project })` would have returned: same project, not superseded, not an instruction, so the result is unchanged.
2. `POST /api/held` no longer runs `listLeftInPlace` (the full `scanStoreForIndex`) by default; `leftInPlace` is `[]` unless `includeLeftInPlace: true`. New `POST /api/left-in-place` returns `{ items }` on demand.
3. `/api/held`, `/api/projects`, `/api/activity` accept optional `limit` (integer 1..200) and `offset` (integer 0..100000). Anything else, including `null`, strings and floats, is 400 `INVALID_INPUT`. A non-boolean `includeLeftInPlace` is also 400. With neither field set, responses are the v0.2.3 shapes (`ui-api.compat` golden passes unchanged).
   - held paged: `{ items, leftInPlace, total, nextOffset }`; projects paged: `{ items, total, nextOffset }`; activity paged: `{ items, nextOffset }` (server asks `git log` for `limit + 1` rows; `--skip` is added only when offset > 0, so the default git command line is unchanged).
4. `listProjectRows(store, { limit, offset })` (and new `listProjectPage` returning `total`) builds the project list first (index order, `global` appended when absent, same as before) and only queries the visible page. The second instruction query (`trustedInstructions`) is gone: the single 500-row instruction list is reused as `rules.slice(0, 50).filter(isTrusted)`, which is exactly what `trustedInstructions(index, project, false)` returned (same filter and order, limit 50, D-84 trust filter). D-85 `confirmed` is unchanged.
5. `ui/app.js`: Review loads 50 held at a time with "Load more", and the pane count shows `total`. The "Scan for skipped files" button calls `/api/left-in-place` and draws the existing "Left in place" section, or a "No skipped files" line. Projects (50) and Activity (60) also get "Load more". All DOM is still built through `h()`/`textContent`; no `innerHTML`, and CSP and the security headers are untouched.
6. New `tests/ui/ui-perf.test.ts` (7 tests): lazy scan, paging for all three routes, bad limit/offset, 1,000 note `memoryDetail` timing, and D-83/D-84/D-85 counts and instructions from `listProjectRows`.

## Changed existing test expectation
- `tests/ui/page.test.ts` "lists a skipped secret file by path and family only": it now clicks "Scan for skipped files" before waiting for "Left in place". This is the only existing test that relied on `/api/held` returning `leftInPlace`.

## Not done
1. `listMemories` is unchanged. Every call has to return `projects`/`writers`/`tags`/`total`, so the per-project summary loop can't be skipped without changing the `MemoryList` values. It is O(projects) SQL, not O(notes).
2. Paged `/api/held` still reads every held file to sort by `created` (O(held), not O(store)). Fine unless review/ grows to thousands.

## Tests run
| Command | Result |
|---|---|
| `pnpm typecheck` | pass |
| `pnpm lint` | pass |
| `pnpm check:rules` | pass (315 files) |
| `pnpm exec vitest run tests/ui/ tests/compat/ui-api.compat.test.ts --maxWorkers=2` | pass (9 files, 53 passed, 1 skipped) |

Timing: `memoryDetail` on the 1,000 note temp store (4 projects, oldest note) has a median of 23-28 ms over 5 runs. The old loop measured about the same on this store (24.7 ms), because 250 notes per project is only 3 list pages and the time goes to opening the index and reading the file. The gain from `getById` grows with project size (old loop: one 100-row page per 100 notes in the project).

## Heavy commands skipped
Full test suite (not requested). `pnpm install --frozen-lockfile --offline` ran to populate the worktree's node_modules (lockfile only, no downloads).

## Spec or decision gaps
- If only one of `limit`/`offset` is given, the other defaults (held/projects limit 50, activity 60, offset 0).
- Rejecting a non-boolean `includeLeftInPlace` is my addition, for strict input validation.

## Risks
- `tests/ui/projects.test.ts` has a Prettier warning that predates this branch (file not touched).
- Approve/reject and project actions reload page 1, so rows already loaded with "Load more" collapse back to the first page.

## Next step
Supervisor review, with attention to the `findIndexed` equivalence (superseded/instruction exclusion) and the instruction-list reuse in `listProjectPage`.
