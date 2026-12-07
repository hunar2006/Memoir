# Handoff: PR 6 better-recall

Date: 2026-12-07   Role: Builder   Model: Opus 5.5   Branch: feat/better-recall   PR: not opened (local commit only, per brief)

## Done
1. Index schema v5 (`INDEX_SCHEMA_VERSION = 5`): `memories_fts(content, tags, code)` and `temp.scoped_fts(content, tags, code)`, where `code = extractCodeTokens(content)` (camelCase humps and letter/digit splits, deduplicated, lowercase). A v4 index rebuilds on open.
2. Generated VIRTUAL `memories.git_branch` (text `extra.git_branch` or NULL) with `idx_memories_project_branch`.
3. `isDatabaseUsable` keeps every existing check and adds: `git_branch` in the exact `table_xinfo` list, `code` in the exact FTS column list, `f.code === extractCodeTokens(content)` per row, and `m.git_branch` equal to a JSON parse of `extra.git_branch`.
4. `parseSearchQuery`: closed lowercase operators `file: symbol: decision: branch: tag: writer:`, bare or `"quoted"` values, at most 16 operators of at most 200 characters (`INVALID_QUERY` past that). Unknown keys, empty values, uppercase keys, `http://…`, `ERR_CODE:123` and wholly quoted tokens stay literal. No `project:` operator.
5. Operator semantics: `tag:` joins the tags filter before `normalizeFilter`, so the D-83 gate stays in one place (inline `tag:instruction` returns exactly what `tags: ["instruction"]` returns). `writer:` and `branch:` narrow; conflicts return empty. `file:`/`decision:` are must-contain phrases in `{content tags}`, `symbol:` in `{content tags code}`, also as its camelCase split. Must-contain clauses also apply in the OR fallback. Operator-only queries return in-scope rows newest first with `limit`/`truncated`.
6. Tiered search: tier 1 is `{content tags}` AND (the old match exactly), tier 2 adds the code column and split query terms (new rows only, ranked after tier 1), tier 3 is the OR fallback, run only when tiers 1 and 2 are empty.
7. Smart rank (default; `rank: "text"` keeps pure bm25): `s * (1 + 0.15 rec + 0.10 branch + 0.10 kind)` over the top 200 bm25 candidates in each tier. `rec` uses a 90-day half-life against the request day (`now`, quantized to the UTC day). The kind boost goes only to active, non-`external` notes tagged brief, pinned or decision. Everything is row-local, so D-58 holds; a test with 40 out-of-scope notes shows the same order in both modes.
8. New options on `SearchMemoriesOptions`: `currentBranch`, `now`, `rank`. The MCP input schema is unchanged, so `search_memory` uses smart rank with no branch.
9. `tests/compat/helpers.ts` oracle now builds `oracle_fts(content, tags, code)`, mirrors the tiers through the shared `buildTieredMatchExpressions`, and checks both `rank: "text"` and `rank: "smart"` (it re-applies `smartRankScore` to the oracle's bm25).
10. `src/semantic/` (opt-in, off by default, no new dependency, no model): `EmbeddingProvider` interface, config at `<store>/.semantic/config.json`, vectors in `<store>/.semantic/embeddings.sqlite` (`memory_embeddings`, PK `(id, model)`), self-gitignored by `.semantic/.gitignore`. Also incremental `syncEmbeddings`, `cosineSimilarity`, rank-only `rrfFuse`, and `hybridSearch`, which scores only in-scope rows and ignores vectors whose `body_hash` is stale.
11. `src/cli/semantic.ts`: `runSemanticCommand` for `status | enable [--model <name>] | disable`. It writes only the config.

## Recall benchmark (25 queries, `tests/index/recall.test.ts`)
Baseline: an exact v4 replica (2-column FTS5 `content, tags`, no operators, AND then OR, bm25 then newest), given the operator values as plain text. Improved: v5 search, smart rank, `currentBranch: "feat/payments"`, fixed `now`.

| | MRR@5 | Top-1 |
|---|---|---|
| Before (v4 lexical) | 0.67 | 0.44 (11/25) |
| After (v5 smart + code + operators) | 0.96 | 0.92 (23/25) |

The two remaining misses are honest: `webhook retry` (the current-branch note loses to a shorter main-branch note) and `sqlite fts5 search` (the decision note loses to newer chatter). Both are bm25 gaps larger than the capped boost.

## Not done
1. `memoir semantic` is not wired into `src/cli/main.ts`, which the brief made off limits. The Head needs to approve wiring it.
2. Nothing passes `currentBranch` yet: the MCP server and CLI do not detect the caller's branch. The option exists for a follow-up.
3. No embedding provider ships, by design. `hybridSearch` is not called from any tool.
4. `hybridSearch` applies inline operators only to the lexical list. The semantic list uses the explicit filter arguments (documented in code).

## Tests run
| Command | Result |
|---|---|
| `pnpm typecheck` | pass |
| `pnpm lint` | pass |
| `pnpm check:rules` | pass (322 tracked files) |
| `pnpm exec vitest run tests/index/ tests/semantic/ tests/compat/mcp-tools.compat.test.ts --maxWorkers=2` | pass (12 files, 131 passed, 1 skipped as before) |

`tests/compat/mcp-tools.compat.test.ts` passed with `tests/compat/golden/` unchanged, so no golden ordering changed.

## Heavy commands skipped
The full test suite, per the brief. `pnpm install --frozen-lockfile --offline` ran from the store cache, with no downloads.

## Spec or decision gaps
1. SPEC 10.6 still describes plain AND/OR with bm25 order. The tiers, operators and smart rank need a SPEC amendment and a DECISIONS entry from the Head.
2. FTS5 `bm25()` counts document length across all columns, so the `code` column slightly lengthens notes full of camelCase. Scores move a little compared with v4; the oracle uses the same 3-column table, so the parity check stays exact.

## Risks
1. Default ranking changed for MCP `search_memory` (smart rank). The golden fixture did not move, but real stores will see recency and kind boosts.
2. Index rebuild on first open after upgrade (v4 to v5).
3. `syncEmbeddings`/`hybridSearch` load the whole scope into memory (marked `ponytail:`). That is fine to about 100k notes.

## Next step
Head review of the SPEC 10.6 amendment and DECISIONS entry, then decide on wiring `memoir semantic` and passing `currentBranch` from the server.
