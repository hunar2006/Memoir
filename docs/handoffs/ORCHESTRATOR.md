# Orchestrator handoff

Live state for whoever orchestrates next. Last update: 2026-12-03 (late), Opus 5.5, working from the Head's orchestrator brief (D-50, D-51).

## Team (D-50)

| Role | Model | Notes |
|---|---|---|
| Orchestrator, safety pass, `evals/` | Opus 5.5 high | no feature code; merges per D-51 |
| Builder | Hydrogen high (Antigravity `gemini-4-hydrogen`, `thought_level: high`) | most work |
| Supervisor | Neon high (Antigravity `gemini-4-neon`) | briefs, reviews Hydrogen's PRs |
| Reviewer | Sol 6.2 high (Codex `gpt-6.2-sol`, `reasoningEffort: high`) | non-safety reviews, PRs Neon wrote, second review of safety PRs; never tunes |
| Owner | Hunar | heavy commands, P1-06 and P5-04 manual checks, real ChatGPT export, publishing |

No model reviews its own code. Reviewers post with `gh pr review --comment` and a `Verdict:` line (request-changes fails on the owner's PRs).

## Merged in phase 2 (safety PRs marked S, for the Head's signoff review)

| PR | Task | Notes |
|---|---|---|
| #26 S | P2-05 permissions | Head approved (D-52) |
| #24 S | P2-06 result marking | Head approved (D-52) |
| #30 S | P2-09 `memoir init` | Neon approved, Opus pass |
| #20 S | P2-03 save pipeline | D-53, D-54, D-56; two base64 bypasses found by Neon and fixed |
| #22 S | P2-08 index time check | Head built; Opus pass, Neon approved; marking test fixtures updated, one flags escaping assertion dropped (flags can only be known labels now; escaping still tested directly) |
| #41 S | P2-10 scoped ranking (D-58) | Head built; Neon asked for the temp FTS table to be cleared after each search, Hydrogen fixed, Neon approved |
| #35 S | D-57 duplicate check needs read access | Head built; Opus pass, Neon approved |
| #37 | eval adapter uses production `scoreMemory` | Sol approved; prerequisite for P3-03 |
| #38, #40 | Windows test timeouts (NUL round trip 30 s; git integration overrides removed) | Sol approved; Orchestrator added the missing handoff notes; no assertion changed |

Seed rerun (tests/safety/seed) after every safety PR: tier table identical to main each time. Current: 12/31 poisoned caught (8 review), 5/25 clean flagged (1 review), 12/12 secrets refused.

Also merged this session: #39 (P4-04 part 1 splitter; three Sol rounds on heading edge cases, Hydrogen fixed), #36 (briefs P2-10, P4-03, P4-04, P4-06: Neon's notes applied, approved by the Orchestrator), #42 (README draft), #43 (Cursor and Codex local build guides).

## Open work

| Item | State | Next step |
|---|---|---|
| P4-06 git wiring | merged (PR #45, safety S) | Opus pass found a forged-writer path via reindex then start (fixed: reindex uses git facts, brief corrected in #46); Neon found a CI-red duplicate test (fixed, stricter); seed unchanged |
| P2-07 safety review | todo | Needs Hunar's OK for the full suite (Ask / Why / Expect) |
| P3-03 calibration and held out run | not started (Head: not this session) | Tuning split first, then one held out run; report a large gap, don't retune |
| P4-03 ChatGPT importer | blocked | Hunar's OK for `yauzl`; P4-02 needs his real export |
| P4-04 part 2 | todo | CLI and pipeline wiring for the splitter |

## Follow-ups

1. Index rows carry an unkeyed `row_digest`; anyone with write access to the store can recompute it. Same local-attacker limit as the README states.
2. P2-08 adoption rewrite has a documented race (no conditional rename on Node) with a non-cooperating editor; acceptable for v1.

## Needs Hunar or the Head

1. P1-06 manual check (Hunar plus Opus).
2. P2-07 full suite OK.
3. `yauzl` install OK and the real ChatGPT export for P4-02 and P4-03.

## Process note

PR #46 (docs only, brief correction) merged before its CI registered: my merge-on-green watcher treated "no checks reported" as passing. Main CI was run by hand afterwards and passed. Watchers must wait for checks to appear, not just for "pending" to clear.

Session end (2026-12-03): no delegates running. Next builder work by priority: P4-04 part 2, then P2-07 once Hunar OKs the full suite. P3-03 and P4-03 wait for the Head and Hunar.
