# Handoff: compat-harness v0.2.3 backward/forward compatibility harness

Date: 2026-12-07   Role: Test sub-agent (reviewed by Neon)   Model: SWE-2.1 + Gemini 4 Neon   Branch: test/compat-harness   PR: pending

## Done
1. `tests/compat/fixtures/v0.2.3-store.json`: byte-exact v0.2.3 store manifest (20 files) covering every v0.2.3 artifact — gitignore/gitattributes, permissions.yaml with all four client tiers, project-identities.yaml, links.yaml, approvals.yaml (one approval matching the flagged note), active/superseded/superseding/brief/user-instruction/promoted-instruction/unpromoted-suggestion notes in alpha, two branch handoffs, a flagged note, a beta note invisible to cursor/codex, global instruction + note, and a legacy held review note.
2. `tests/compat/helpers.ts`: `materializeV023Store` (temp dir, optional git history, optional index build, cleanup), `snapshotDiskFiles` (byte-exact md/yaml map for disk-immutability assertions), `normalizeText`/`Golden` with `<STORE>/<HOME>/<REPO>/<NODE>/<CLI>/<ISO>/<SHA>/<SHA12>/<AGE>/<SESSION>` placeholders so snapshots pass identically on Windows and Linux, and the D-58 `assertScopedRankingMatchesTempOracle` differential oracle comparing `index.search` order against a fresh temp FTS5 table scoped to the same projects.
3. `tests/compat/mcp-tools.compat.test.ts` + golden: tools/list, get_project, search_memory (scoped/unscoped/tags/include_superseded + D-58 oracle assertion), list_memories (filters, status, cursor paging, codex project visibility), save_memory (normal, duplicate, flagged, secret refusal, permission denials, CONTENT_TOO_LARGE, CLIENT_UNIDENTIFIED, INVALID_INPUT).
4. `tests/compat/cli.compat.test.ts` + golden: real CLI subprocesses for help/version/unknown, init + rerun PERMISSIONS_EXISTS, status, add (+duplicate), brief, instruct, context (+--short, +--hook JSON for claude-code/cursor/codex), link show/set/remove, export dry-run and --yes, import claude/chatgpt-memories dry+real and import repo dry-run, reindex, setup --dry-run, approve/reject/delete non-TTY CONFIRMATION_REQUIRED.
5. `tests/compat/ui-api.compat.test.ts` + golden: session exchange, overview, held list/get, memories unfiltered/filtered/get, projects, projects/context, tools, activity, and 401/403/400 auth failures, with HOME/USERPROFILE/APPDATA/XDG_CONFIG_HOME/CODEX_HOME isolated to a temp home for deterministic output.
6. `tests/compat/upgrade.compat.test.ts`: materialized v0.2.3 store with git history; reads/search/list/status/context leave every on-disk file byte-for-byte identical; `.index/` deleted and rebuilt from v0.2.3 files with all 13 active/flagged notes verified including supersede links and the held note; a new save_memory into alpha lands alongside v0.2.3 notes without mutating any pre-existing file.
7. `scripts/bench.mjs` extensions: `--search-notes <N>` runs a dedicated search p95 benchmark (rare `seedtoken{n}` vs common `benchmark`, scoped queries) over its own seeded, git-committed, reindexed temp store and always removes it; `--long-words` switches concurrent save bodies to 12 distinct words to exercise findSimilar; the hardcoded `await sleep(31_000)` is replaced by honest measurement — the replacement server polls a real save every 50 ms (35 s cap) and `recoveryWaitMs` is the actual elapsed time from kill to first successful write (still ~30 s on v0.2.3); `searchP95Ms` rare/common is measured over 20 mixed queries on the seeded store. Existing flags and report rows are preserved.

## Not done
1. No push and no PR, per the brief.
2. Full-suite run and 10,000-note benchmark not run (laptop rule; only small smoke runs of bench.mjs: `--notes 50 --saves 2 --search-notes 100 --long-words`).

## Tests run
| Command | Result |
|---|---|
| `pnpm test -- --maxWorkers=2` | pass (66/66 files, 712 passed, 11 skipped) |
| `pnpm exec vitest run tests/compat --maxWorkers=2` | pass (5 tests, 4 files) |
| `node scripts/bench.mjs --notes 50 --saves 2 --search-notes 100 --long-words` | pass; recovery measured 31.1 s, search bench store removed |
| `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm check:rules` | pass (313 tracked files) |

## Heavy commands skipped
Full 10,000-note benchmark (not changed by this test-only PR).

## Spec or decision gaps
1. Real defect found, not fixed (src/ is out of scope for this task): `get_project` fails with `INTERNAL` for any project containing a user-promoted agent instruction, because the rendered output includes `confirmed_by`/`confirmed_at` fields that the tool's output schema forbids (`additionalProperties: false`). The harness captures this honestly in the golden; a follow-up fix task should either add the fields to the schema or stop emitting them.
2. The golden files encode current behavior verbatim, including the above; after the fix lands, regenerate with `COMPAT_UPDATE_GOLDEN=1`.

## Risks
1. Goldens are strict; any intentional output change requires `COMPAT_UPDATE_GOLDEN=1 pnpm exec vitest run tests/compat --maxWorkers=2` and a careful review of the diff.
2. bench.mjs `--search-notes` seeds and git-commits its dedicated store before reindexing; without that commit, reindex adopts each untracked note with an individual git commit (~750 ms/note on Windows) and the benchmark would measure adoption, not indexing.
3. CLI compat test spawns real subprocesses (~20 s on Windows); keep `--maxWorkers=2`.

## Next step
Review the branch, then decide the `get_project` schema fix (emit vs schema) as its own task; regenerate goldens after it lands.
