# Handoff: ui-quality-and-timeline Quality and Timeline tabs in memoir ui

Date: 2026-12-07   Role: Builder   Model: Claude Opus 5.5   Branch: t3/ui-quality-timeline (worktree; intended `feat/ui-quality-and-timeline`)   PR: none (not pushed)

## Done
1. `POST /api/quality` (`{ project? }`): runs `analyzeIndexedProject` for one project or every indexed project on a read-only index; returns `{ index, projects, reports }`. A missing or unusable index returns `{ index: "missing" | "needs rebuild", projects: [], reports: [] }`.
2. `POST /api/timeline` (`{ project?, branch?, writer?, since?, limit?, cursor? }`): one keyset page from `readTimeline`, `limit` 1..200 default 30. `since` takes ISO or `24h`/`7d`/`30d` (via `resolveTimeArg`). A bad value, or an index `INVALID_FILTER`/`INVALID_CURSOR`, returns 400 `INVALID_INPUT`. A missing index returns an empty page.
3. Neither route takes the write lock. Both live in `src/ui/data.ts` (`qualityView`, `timelineView`). `withIndex` now awaits async callbacks, so the index stays open until the analyzer finishes. Existing callers are unchanged.
4. `ui/app.js` has two new tabs, Timeline and Quality, built with `h()`/`textContent` only.
   - Timeline: project, branch, writer and time-range filters, grouped by UTC date, with kind badge, branch chip, flagged chip, an expandable body and "Load more" by cursor.
   - Quality: a project selector, the "Suggestions only" banner, sections for near-duplicates, contradictions, stale handoffs and brief freshness, and an empty state reading "No quality issues found".
5. Tests: `tests/ui/quality-and-timeline.test.ts` (9 API tests) and one page test in `tests/ui/page.test.ts`.
   - The API tests cover auth, Origin, validation, filters, paging, the missing index, and a byte-for-byte store check.
   - The page test renders a hostile body in Timeline and Quality and checks that no element is created from it.

## Not done
1. `ui/index.html` is unchanged: the nav tabs are built in `app.js` (the page has no static nav), so there was nothing to add there.
2. The Quality view offers no inspect, delete or pin buttons. Users act on the ids it shows in Memories. Nothing in Quality writes.
3. The writer filter is a free-text input, not a dropdown. Invalid input returns 400, which shows the generic error notice.

## Tests run
| Command | Result |
|---|---|
| `pnpm typecheck` | pass |
| `pnpm lint` | pass |
| `pnpm check:rules` | pass |
| `pnpm exec vitest run tests/ui/ tests/compat/ui-api.compat.test.ts --maxWorkers=2` | pass (10 files, 63 passed, 1 skipped) |

## Heavy commands skipped
Full test suite (not requested).

## Spec or decision gaps
- The brief asked for a byte-for-byte store check. The test leaves out SQLite `-wal`/`-shm` sidecars, which a read-only open may create. `index.sqlite` and every note file are compared exactly.
- `src/ui/server.ts` now imports `resolveTimeArg` from `src/cli/timeline.ts`. `server.ts` already imports from `src/cli/status.ts`.

## Risks
- `/api/quality` with no project scans every project, up to 2,000 notes each, on every tab open. That is fine for personal stores; add paging or caching if it shows up as slow.
- `tests/compat/golden/` is unchanged and the compat test passes.

## Next step
Supervisor review, then push as `feat/ui-quality-and-timeline` and open the PR.
