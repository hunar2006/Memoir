# Orchestrator handoff

Live state for whoever orchestrates next. Update it whenever a task moves. Last update: 2026-12-03, Opus 5.5 (took over from Fable 5.2 after its quota ran out).

## Team

| Role | Model | Notes |
|---|---|---|
| Orchestrator and Supervisor | Opus 5.5 high | plans, briefs, reviews, owns `evals/`, never writes feature code |
| Builder | Neon high (Antigravity `gemini-4-neon`) | most work; quota can run out, check before relying on it |
| Hard tasks, second reviews | Sol 6.2 high or xhigh (Codex `gpt-6.2-sol`) | |
| Owner | Hunar | heavy commands, safety merges, P1-06 manual check |

No model reviews its own code. Sol built P2-03 and P2-08, so Opus and Neon review them. Neon built P4-01, so Sol reviews it.

## Open PRs

| PR | Task | State | Next step |
|---|---|---|---|
| #20 draft | P2-03 stage 1 | Opus approved at 9ac1c0d; CI red only on `seed-0006` | Neon second review; stage 2 wires values after the calibration decision; owner OK |
| #21 draft | OQ-9, OQ-10 calibration proposal | docs only, CI green, not decided | Head and owner: accept 0.40 / 0.70 with profile off, or stop |
| #22 draft | P2-08, stacked on #20 | Opus approved at acb80d8; CI red only on `seed-0006` | Neon second review; merge after #20, rebase onto main |
| #13 | P4-01 git library | Sol requested changes twice at becd8eb (6 blockers) | Neon fix round after P2-05 and P2-06, then Sol re-review |

## In flight

- P2-05 permissions: Neon building on `feat/P2-05-permissions`.
- P2-06 result marking: Neon building on `feat/P2-06-result-marking`.
- Neon second review of #20 and #22.

## Waiting on the owner or the Head

1. Calibration (PR #21): accept the provisional cutoffs or stop. Blocks P2-03 stage 2 and P2-04.
2. `seed-0006`: extend the placeholder list or record it as a known refusal. This is the only CI failure on #20 and #22.
3. Head questions collected in PR #20, #21 and #22 comments and in the P2-03 and P2-08 handoffs: B1 three-view matching rule, emoji joiner and keycap exemptions, empty body refusal, stricter-of index rule, D-47 bare `dangerous-shell` mention, rule 8 and the seed author proposing cutoffs.
4. P1-06 manual check (owner plus Opus, Claude Desktop and Claude Code, both directions, Windows). Phase 1 code is all merged.

## Priority after that

P2-04, then P2-07 (ask before the full suite), then P2-09, P3-03 and the rest of TASKS.md.
