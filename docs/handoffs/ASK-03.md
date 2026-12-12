# Handoff: ASK-03 Ask screen components

Date: 2026-12-11   Role: Builder   Model: Gemini 4 Neon   Branch: feat/ask-screens   PR: none (local branch for integration)

## Done
1. Implemented all 14 named React screen components in `ask/cards/*` and re-exported them from `ask/components.tsx`: `ProjectOverview`, `MemoryList`, `MemoryCard`, `DecisionTimeline`, `ChangesSince`, `ReviewQueue`, `InstructionList`, `DuplicatePairs`, `HandoffCard`, `ToolStatus`, `Stat`, `ProposedNote`, `ProposedRule`, and `Projects`.
2. Added `ask/components.css` scoped under `.ask` using Memoir design tokens, Atkinson Hyperlegible Next and Mono, 8px spacing rhythm, responsive layouts, sunken monospace note frames, hidden Unicode chips, and `prefers-reduced-motion` support, with zero inline styles.
3. Wired all reads to existing read endpoints plus `POST /api/decisions` and `/api/memories` (`since`, `tags`, `limit`) via `useAsk` from `./context`, refreshing on `version`, and routed every write strictly through `action(...)` (`approve`, `reject`, `edit`, `delete`, `confirm`, `pin`, `fine`, `merge`, `add`, `instruct`).
4. Covered loading, empty, error with retry, index not ready, and not found boundaries across all components, with inert text rendering and `<bdi>` isolation.

## Not done
1. Browser rendering and end to end integration checks (deferred until shell, `ask/context`, and React dependencies are wired together by the integrator).
2. No runtime installs or full test suite runs (skipped per brief and AGENTS.md section 8).

## Tests run
| Command | Result |
|---|---|
| `tsc -p <scratch>/tsconfig.ask.json` (strict, `noUnusedLocals`, `noUnusedParameters`, React + `context` shims) | pass (0 errors) |
| `eslint -c C:/Users/hunar/Memoir/eslint.config.js ask` | pass (0 errors, 0 warnings) |
| `prettier --check ask` | pass |
| `node scripts/check-agent-rules.mjs` | pass |
| Static security, scoping, LF, export, and copy audit (`ask/*`) | pass |

## Heavy commands skipped
Full `pnpm test` suite and dependency installation (not approved and out of scope for ASK-03).

## Spec or decision gaps
1. `POST /api/projects` returns all projects without a `project` filter; `ProjectOverview` and `InstructionList` currently filter `items` client side. Optional server filter `{ project }` would avoid scanning all projects for single project views.
2. `HandoffCard` selects the branch handoff from `POST /api/timeline` (falling back to `POST /api/memories` tagged `handoff`); a dedicated `POST /api/handoff` wrapping `buildContinueBriefing` would enable commit drift and missing file warnings later if desired.
3. `MemoryList` passes `limit` to `POST /api/memories` and also caps the initial page client side so `limit` is honored even if the server keeps its default page size of 100.
4. `DuplicatePairs` dismiss is local component state with a restore toggle; if dismissals should persist across sessions, a small persistence route or local storage key can be added in the shell.
5. `MemoryCard` falls back to `POST /api/held/get` when `POST /api/memories/get` returns `NOT_FOUND`, so held notes opened from `ReviewQueue` render seamlessly.

## Risks
1. `ask/cards/*.tsx` imports `useAsk` from `../context` (resolving to `ask/context`); verify the integrator's bundler resolves extensionless `../context` to `ask/context.ts` or `ask/context.tsx`.
2. `Stat` for `refName="tools"` counts tools where `configFound` is true or the tool is listed with read or write access; confirm this matches the desired home metric.
3. Verify `/api/memories` accepts `tags` (and tolerates `tag` in `HandoffCard` fallback) alongside `since` and optional `limit`.

## Next step
Integrate `feat/ask-screens` with the React shell, `ask/context`, OpenUI bindings, and modal action handlers, then run live browser verification against a test store.
