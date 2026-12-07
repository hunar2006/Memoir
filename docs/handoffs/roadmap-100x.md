# Handoff: roadmap-100x Plan 100x speed and 200x usefulness roadmap

Date: 2026-12-07   Role: Lead / Orchestrator   Model: Gemini 4 Neon   Branch: docs/roadmap-100x   PR: pending

## Done
1. Profiled v0.2.3 on Windows (1,000-note temp store) to pinpoint exact cold-start, save, rebuild, and search bottlenecks.
2. Consulted Fable 5.2 (Consultation #1) on daemon/shim architecture, OS-level lock, crash-safe background git journal, O(1) index open + worker-pool rebuild, D-58 scoped FTS5 at 100k scale, and safety-review PR partitioning.
3. Authored `docs/roadmap-100x.md` documenting baseline measurements, architecture options and tradeoffs, Ambition 2 prioritized usefulness workstreams with measurable evidence, model assignments, and the PR execution order.
4. Recorded Decisions D-91 through D-95 in `DECISIONS.md`, including Fable 5.2's advice and why it was followed.

## Not done
1. Code changes begin after this roadmap PR lands and the v0.2.3 compatibility harness (PR 2) is merged.

## Tests run
| Command | Result |
|---|---|
| `pnpm typecheck` | pass |
| `pnpm lint` | pass |
| `pnpm check:rules` | pass |

## Heavy commands skipped
Full Vitest suite not needed for docs-only PR; CI will run all matrix jobs.

## Spec or decision gaps
None.

## Risks
1. Safety-sensitive PRs (S1–S4) are intentionally kept as unmerged draft PRs labeled `needs safety review`; rebase maintenance against `main` must stay disciplined by keeping mergeable PRs cleanly modular.

## Next step
Open PR 1 (`docs/roadmap-100x`), verify CI is green, squash-merge, then launch SWE 2.1 Max on PR 2 (`test/compat-harness`) from an exact compatibility harness spec.
