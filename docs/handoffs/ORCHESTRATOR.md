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
| #20 draft | P2-03 stage 1 | approved by Opus and Neon at 9ac1c0d; CI red only on `seed-0006` | stage 2 wires values after the calibration decision; owner OK; rebase after #24 and #26 |
| #21 draft | OQ-9, OQ-10 calibration proposal | docs only, not decided | Head and owner: accept 0.40 / 0.70 with profile off, or stop |
| #22 draft | P2-08, stacked on #20 | approved by Opus and Neon at acb80d8; CI red only on `seed-0006` | merge after #20; rebase over #24 (memory-index.ts, schema.ts) |
| #24 draft | P2-06 result marking plus Node 22 NUL read fix | Sol findings closed, Opus safety approved at 3e8127b, CI green | owner OK, then merge |
| #26 draft | P2-05 permissions | Sol approved, Opus safety approved at 7669f8d, CI green | owner OK, then merge |
| #13 | P4-01 git library | Sol re-review 3 at 67fb61e: changes requested; Windows CI red | Neon (quota resets about 11:55 on 2026-12-03): rename-failure fallback to `git update-index`, case-insensitive on win32 and darwin, two Windows test failures. Full brief in the "Neon: P4-01 Windows fixes" thread |

Merge order: #24 and #26 in either order, then #20 (after values), then #22. Each later PR rebases on the earlier ones.

## Waiting on the owner or the Head

1. Calibration (PR #21). Blocks P2-03 stage 2 and P2-04.
2. `seed-0006`: extend the placeholder list or record it as a known refusal.
3. Owner OKs for #24 and #26.
4. P1-06 manual check (owner plus Opus).
5. Head questions: those in the comments on PR #20, #21 and #22; the stricter-of index rule; D-47's bare `dangerous-shell` mention; rule 8 and the seed author; the duplicate oracle for write-without-read clients (Opus recommends skipping dedup when the client cannot read the project, see PR #26); FTS5 bm25 corpus statistics leaking across projects (accept for v1 or fix before signoff); a literal escape code typed in note text looking the same as an escaped hidden character (PR #24).

## Follow-up tasks without briefs

1. Scoped bm25 or per-scope ranking in `src/index/**` (P2-05 blocker 2), after #22 and #24 merge. Move `get_project` cursors to the HMAC wrapper at the same time.
2. Export the pipeline's label vocabulary from P2-03 stage 2 and use it in P2-08 instead of sample-derived labels.

## Priority after that

P2-04, then P2-07 (ask before the full suite), then P2-09, P3-03 and the rest of TASKS.md.
