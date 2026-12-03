# Orchestrator handoff

Live state for whoever orchestrates next. Last update: 2026-12-03, Opus 5.5, working from the Head's orchestrator brief (D-50, D-51).

## Team (D-50)

| Role | Model | Notes |
|---|---|---|
| Orchestrator, safety pass, `evals/` | Opus 5.5 high | no feature code; merges per D-51 |
| Builder | Hydrogen high (Antigravity `gemini-4-hydrogen`, `thought_level: high`) | most work |
| Supervisor | Neon high (Antigravity `gemini-4-neon`) | briefs, reviews Hydrogen's PRs; finishes its own P4-01 |
| Reviewer | Sol 6.2 high (Codex `gpt-6.2-sol`, `reasoningEffort: high`) | PR #13, PRs Neon wrote, second review of safety PRs, half or more of the phase 3 held out cases; never tunes |
| Owner | Hunar | heavy commands, P1-06 and P5-04 manual checks, real ChatGPT export, publishing |

No model reviews its own code. Sol built P2-03 stage 1 and P2-08 stage 1, so Neon and Opus review them.

## Merged in phase 2 (safety PRs marked S, for the Head's signoff review)

| PR | Task | Notes |
|---|---|---|
| #26 S | P2-05 permissions | Head approved (D-52) |
| #24 S | P2-06 result marking | Head approved (D-52); test fixture fix for P2-05 deny by default |
| #30 S | P2-09 `memoir init` | Neon approved, Opus pass; touches `src/permissions/` |
| #20 S | P2-03 save pipeline | stage 2: D-53 values, D-54, D-56 placeholders; two base64 bypasses found by Neon and fixed; seed 12/31 caught, 5/25 clean flagged, 12/12 secrets refused |
| #28, #29 | docs | Head decisions D-50 to D-56; P2-09 brief |

## Open PRs

| PR | Task | State | Next step |
|---|---|---|---|
| #22 | P2-08 index time check | main merged and `HEURISTIC_LABELS` used (head e169863); CI red on all four jobs | Hydrogen: marking tests write hostile notes that P2-08 now keeps out of the index (keep both properties); nul-roundtrip timeouts (check reconcile speed first); two other failures. Then Opus line pass, Neon review, merge |

Also merged since the last update: #13 (P4-01), #32 (112 held-out cases by Sol, D-55 met), #33 (eval adapter follows D-54).

## Builder quota (2026-12-03 evening)

Neon and Hydrogen are out on every provider: Antigravity resets about 3.5 h after 21:00 UTC; Cursor Gemini resets 2026-12-13; Devin weekly quota exhausted. Sol is paid and reserved for reviews and held-out cases, so building waits for Antigravity. Pending delegations to restart then: P2-08 CI fix (above) and Neon's briefs for P2-10, P4-03, P4-04, P4-06 (none were pushed).

## Follow-ups without briefs

1. Scoped bm25 or per-scope ranking in `src/index/**` (FTS5 corpus statistics include unreadable projects), plus HMAC cursors for `get_project`. After #22 merges. Orchestrator decision: fix before phase 2 signoff rather than accept.
2. The eval adapter scores with the raw vendored detectors, not `scoreMemory` (no D-34 union, no D-56 placeholders). Switch it to the production scorer before P3-03 reports numbers.
3. `tests/index/nul-roundtrip.test.ts` timed out once on Windows node 24 (5 s default); give heavy SQLite tests an explicit timeout.
4. P2-07 safety review: ask Hunar before the full suite.

## Needs Hunar or the Head

1. Duplicate oracle: D-40 returns `DUPLICATE` with the existing id, which tells a write-only client that a note exists in a project it cannot read. Opus recommends skipping dedup when the client cannot read the project. This changes D-40, so it needs the Head.
2. P1-06 manual check (Hunar plus Opus).

Decided by the Orchestrator (technical, inside SPEC): the index check keeps the stricter of the computed and stored tier; a literal `\u{...}` typed in note text looking like an escaped hidden character is accepted for v1 and noted in the README limits.
