# Handoff: memory-quality Memory quality analyzer and `memoir doctor`

Date: 2026-12-07   Role: Builder   Model: Claude Opus 5.5   Branch: t3/memory-quality-analyzer   PR: not opened (integration by Neon)

## Done
1. `src/quality/analyze.ts` (+ `index.ts`): read only analyzer over a project's active and flagged notes (superseded and held notes are never listed). Exports `analyzeProjectQuality`, `analyzeStoreQuality`, `analyzeIndexedProject`, `findDuplicates`, `findContradictions`, `extractFileRefs`, `hasFindings`.
2. Duplicates: 3 word shingle Jaccard >= 0.65 (min 6 words), candidates found via an inverted shingle bucket index (shingles in more than 50 notes are skipped), union find clusters, newest kept, older ones suggested.
3. Contradictions: opposite directives (always/use/prefer/enable vs never/avoid/don't/disable/turn off) on the same object, and different values for the same key (port, timeout, node, python, ...), or different tools in one category (npm/pnpm/yarn/bun, jest/vitest/mocha/ava). A pair needs >= 2 subject tokens in common (the claim key counts as one); capped at 50, ranked by shared tokens. A note naming two values for one key, or both polarities, is dropped as ambiguous.
4. Stale: repo relative paths in note bodies that `fs.stat` reports `ENOENT` under `repoRoot`; URLs, domains, absolute paths, `.`/`..` segments and anything resolving outside the repo are skipped. Handoffs older than 7 days are flagged with their age.
5. Brief suggestion: no brief and >= 5 active notes, or >= 15 active notes newer than the trusted brief. Draft <= 1,200 chars, hidden code points escaped, with `memoir brief --project <slug> "..."`.
6. `src/cli/doctor.ts` `runDoctorCommand(args, io)`: `[--project <slug> | --all] [--repo <dir>] [--json]`. Detects the project from cwd without writing (links, recorded identities, or a folder name that already has notes; `detectProject` is not used because it records new identities). Falls back to every project. Opens the index `readonly`, takes no lock; a missing or outdated index prints `INDEX_UNAVAILABLE: run memoir reindex` instead of rebuilding.
7. Not wired into `src/cli/main.ts` or the UI, per the brief.

## Precision and recall (tests/quality/quality.test.ts, synthetic store)
| Check | Planted | Found | Recall | Precision |
|---|---|---|---|---|
| Near-duplicate pairs (+10 unrelated notes) | 3 | 3 clusters, 0 extra | 3/3 (100%) | 3/3 (100%) |
| Contradictions (+10 agreeing pairs on the same subjects) | 4 | 4, 0 extra | 4/4 (100%) | 4/4 (100%) |
| Notes citing deleted files (+2 citing existing files, 1 traversal/URL note) | 2 | 2 | 2/2 | 2/2 |
| Stale handoffs (10 days old vs 1 day old) | 1 | 1 | 1/1 | 1/1 |
| Brief suggestion | no brief + 5 notes, outdated brief + 15 notes | both | 2/2 | 0 false triggers (4 notes no brief, fresh brief) |

Duplicates and contradictions over 2,000 synthetic notes: about 78 ms on the dev laptop (test asserts < 1 s to allow for slow CI). Byte for byte immutability of every store `.md`/`.yaml`, the index database and the repo folder is asserted across three doctor runs.

These numbers are from a hand-built fixture, not real stores; they show the heuristics behave as designed, not real world precision.

## Not done
1. `main.ts` wiring, help text, and the UI Quality panel (Neon, during integration).
2. No tuning on real notes; thresholds are first guesses like D-73's.

## Tests run
| Command | Result |
|---|---|
| `pnpm exec vitest run tests/quality/quality.test.ts --maxWorkers=2` | pass (15 of 15) |
| `pnpm typecheck` | pass |
| `pnpm lint` | pass |
| `pnpm check:rules` | pass |

## Heavy commands skipped
Full test suite (not requested).

## Spec or decision gaps
1. No DECISIONS.md entry yet for `memoir doctor`; the Head may want one (thresholds, cwd detection rules).
2. Store wide analysis (`--all` or no project) skips missing-file checks, since there is no repo root per project.
3. The duplicate suggestion prints `memoir delete <older id>`; a supersede based merge command does not exist yet.

## Risks
1. Contradiction heuristics are regex based: paraphrased negation ("we stopped relying on X") and "X on/off" phrasing are missed; generic `use X` vs `disable X` can pair unrelated senses of a word when two notes also share topic words.
2. Only the newest 60 notes per claim key are paired (bounds the scan); an older contradiction can be missed in very large projects.
3. Cwd detection does not run `detectProject`, so a repo seen for the first time under a new remote is only matched by link, recorded identity or folder name.

## Next step
Wire `memoir doctor` into `src/cli/main.ts` and the UI Quality panel, then try it on a real store and tune the thresholds.
