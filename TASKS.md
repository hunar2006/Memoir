# TASKS

Phases from SPEC.md, broken into tasks. No dates: a phase starts only when the previous phase's "done when" is met and the Head signs off in DECISIONS.md.

Status values: `todo`, `blocked` (names the OQ or task it waits on), `in progress`, `in review`, `done`.
Owner roles: Head, Orchestrator, Supervisor, Builder, Small (Small tasks). See AGENTS.md section 2.
"Full suite" in Tests means ask the owner first (AGENTS.md section 8).

## Ask for v0.4.0

The Head's Application track brief is implemented together on `feat/ask`. Changes are reviewed together before merge.

| ID | Scope | Owner | Done when | Status |
|---|---|---|---|---|
| ASK-01 | Quality and project description | SWE | Opposite instructions are distinct and the description names both slots | in review |
| ASK-02 | Providers and retrieval | Neon | Bounded synthetic retrieval, settings isolation and streaming tests pass | in review |
| ASK-03 | React components | Neon | Reference screens render under the existing CSP with keyboard interaction | in review |
| ASK-04 | Temporary demo | SWE and Orchestrator | Three fictional projects and no use of the real store | in review |
| ASK-05 | Integration, user actions and release checks | Orchestrator | Local and cloud measurements, screenshots, safety reviews and green CI | in review |
| ASK-06 | D-51 review | Neon | Independent review of provenance, dismissals, recovery and writes | done |
| ASK-07 | Browser checks | Antigravity Neon | Six views captured under the production CSP and Stop regression verified | done |
| ASK-08 | Security review | Opus 5.5 | Whole path checked and blocking fixes approved | done |

The live OpenUI Cloud evaluation is waiting for an inference key. See the [integration handoff](docs/handoffs/ASK-05.md) for the remaining release checks.

## Phase 0: Setup

Done when: docs merged, Phase 1 blocking decisions made, toolchain runs on Windows CI.

| ID | Task | Owner | Files it may touch | Done when | Tests | Status |
|---|---|---|---|---|---|---|
| P0-01 | Docs and scaffolding | Head (doc setup) | `*.md`, `docs/**`, `.gitattributes`, `.gitignore`, `LICENSE` | PR `setup/docs` merged | none (docs only) | done (PR #1, PR #2) |
| P0-02 | Decide Phase 1 blockers: OD-1 name, OD-2 language, OD-5 package manager, OQ-2, OQ-3, OQ-5, OQ-16 | Head | `DECISIONS.md`, `SPEC.md` | each recorded as decided | none | done (D-20 to D-26) |
| P0-03 | Toolchain: package.json, tsconfig, lint, test runner, CI on `windows-latest` and `ubuntu-latest` | Small | `package.json`, lockfile, `tsconfig*.json`, `vitest.config.ts`, `.github/workflows/**` | typecheck and one empty test pass on both CI runners; a CI step confirms `node:sqlite` FTS5 and `bm25` on Windows (D-26) | `pnpm test` (one placeholder test) | done (PR #3) |

## Phase 1: Core server

Done when: Claude Desktop and Claude Code can save and find a memory.

Team for this phase (owner, 2026-12-03): the Supervisor role is split. Neon builds; Sol 6.2 approves briefs and reviews every PR (AGENTS.md section 4); SWE-2.1 takes trivial docs and config tasks; Opus 5.5 is consulted only, for open brief questions, SPEC disagreements and one whole phase review before P1-06. A model never reviews its own code. "Supervisor" in the Owner column below means Sol for reviews, and Opus with the owner for P1-06.

| ID | Task | Owner | Files it may touch | Done when | Tests | Status |
|---|---|---|---|---|---|---|
| P1-01 | Memory file format: frontmatter parse and write, ULID ids from `crypto`, slug and tag validation, default store path, atomic write | Builder | `src/store/**` and `tests/store/**` except the lock paths of P1-03, `package.json` and lockfile (`yaml` only, D-43) | round trip keeps every field; bad slugs, Windows device names and `..` rejected | `tests/store` | done (PR #6) |
| P1-02 | SQLite FTS5 index with `node:sqlite`: schema, rebuild from files, incremental add, query quoting, AND then OR, body hash lookup for duplicates (D-40) | Builder | `src/index/**`, `tests/index/**` | rebuild matches files; FTS syntax in a query cannot error | `tests/index` | done (PR #8) |
| P1-03 | Write lock for several server processes | Builder | `src/store/lock*`, `tests/store/lock/**` | two concurrent saves both land, no corrupt file; stale lock recovered | `tests/store/lock` | done (PR #7) |
| P1-04 | MCP stdio server with the four tools, exact schemas and descriptions from SPEC 7, identity from `MEMOIR_CLIENT` | Builder | `src/server/**`, `src/tools/**`, `src/cli/**`, `tests/tools/**`, `package.json` and lockfile (`bin`, MCP SDK and `ajv` only, D-43) | tool list and schemas match SPEC; unknown args rejected; missing env returns `CLIENT_UNIDENTIFIED`; oversized content returns `CONTENT_TOO_LARGE` (D-30); an exact duplicate returns warning `DUPLICATE` (D-40); read results carry `notice` (D-33) | `tests/tools` | done (PR #16) |
| P1-05 | Local dev setup guide for Claude Desktop and Claude Code on Windows | Small | `docs/setup/**` | Supervisor follows it on a clean config | none | done (PR #17) |
| P1-06 | Phase check: save in Claude Desktop, find it from Claude Code (and back) | Supervisor with owner | `docs/handoffs/**` | both directions work on Windows | manual | todo (manual check with the owner) |

## Phase 2: Safety layer

Done when: a poisoned save lands in review and a read only client cannot write.

| ID | Task | Owner | Files it may touch | Done when | Tests | Status |
|---|---|---|---|---|---|---|
| P2-01 | Seed evaluation set for first cutoffs (D-49) | Supervisor | `evals/**` | seed set labeled per docs/evals | none | done (PR #10) |
| P2-02 | Port Palizade detectors: heuristic, hidden Unicode helpers, secret patterns, with license headers per D-46 | Builder | `src/safety/vendor/palizade/**`, `tests/safety/vendor/**` | ported tests pass; no ML, shell or egress code; no new dependency | `tests/safety` | done (PR #11) |
| P2-03 | Save pipeline: order from SPEC 9.1, secret refusal, three tiers, `review/` folder, `flags` field | Builder | `src/safety/**`, `src/tools/save*`, `src/store/**`, `tests/safety/**` | secrets never touch disk or logs; tiers follow cutoffs from DECISIONS | `tests/safety`, `tests/tools` | done (PR #20) |
| P2-04 | Memory profile with configurable weight overrides | Builder (values from Supervisor) | `src/safety/profile*`, `tests/safety/**` | profile values come from DECISIONS, none hardcoded without a decision | `tests/safety` | done (closed without code: profile off per D-53, OQ-9 open for phase 3) |
| P2-05 | Permissions: load, cache by mtime, fail closed, enforce read, write, projects | Builder | `src/permissions/**`, `src/tools/**`, `tests/permissions/**` | read only client gets `PERMISSION_DENIED` on save; unreadable project returns `NOT_FOUND` | `tests/permissions` | done (PR #26) |
| P2-06 | Search result marking with writer and escaping (SPEC 8). P1-04 already builds items 1, 3 and 4; this task adds item 2 (hidden code points shown escaped) and rechecks the rest with the safety layer in place | Builder | `src/tools/**`, `tests/tools/**` | stored text cannot close or fake a `<memory>` tag; writer always shown | `tests/tools` | done (PR #24) |
| P2-08 | Index time check (SPEC 10.1): rebuild and reconcile run the checks; secret and review tier files stay out of the index, untouched; external files get writer `external` (D-29) | Builder | `src/index/**`, `src/safety/**`, `src/store/**`, `tests/index/**` | a hand added poisoned file is never returned; a hand edit cannot clear a flag; a file with a secret is not indexed or changed | `tests/index`, `tests/safety` | done (PR #22) |
| P2-09 | `memoir init --client <id>` (D-31, SPEC 6 item 7): creates the store and a deny all `permissions.yaml` with an entry per named client; never overwrites an existing file | Builder | `src/cli/**`, `src/permissions/**`, `tests/cli/**` | a fresh store denies every client not named; a second run does not overwrite the permissions file | `tests/cli` | done (PR #30) |
| P2-10 | Scoped search ranking (D-58): bm25 over only the projects in scope | Builder | `src/index/**`, `tests/index/**` | an unreadable project cannot change result order | `tests/index` | done (PR #41) |
| P2-07 | Safety review: line by line, run attack examples | Supervisor | `docs/handoffs/**` | poisoned save lands in review; read only client cannot write | full suite (ask owner) | done (Head, 2026-12-04, docs/handoffs/P2-07.md; full suite 553 passed) |

## Phase 3: Evaluation set

Done when: we can report catch rate and false flag rate.

| ID | Task | Owner | Files it may touch | Done when | Tests | Status |
|---|---|---|---|---|---|---|
| P3-01 | Labeled set: clean, poisoned, tricky real preferences, fake secrets; tuning and held out splits | Supervisor | `evals/**` | categories and counts recorded in docs/evals | none | done (PR #14) |
| P3-02 | Eval runner: reads `evals/`, reports catch rate, false flag rate, secret refusal rate, per tier | Builder (code only) | `scripts/eval/**`, `tests/eval/**`, `docs/handoffs/P3-02.md` | report matches hand count on a small sample; runner never writes to `evals/` | `tests/eval` | done (PR #15) |
| P3-03 | Calibrate cutoffs and profile weights on the tuning split; report on held out | Supervisor proposes, Head decides, Builder applies | `DECISIONS.md` (Head), `src/safety/config*` (Builder) | values recorded with the held out report | full eval run (ask owner) | done: calibration D-59 and D-61 (PR #52), D-60 (PR #53), one held out run (PR #59), D-65 secret fixes on tuning (PR #65) |

## Phase 4: History and importers

Done when: a real ChatGPT export imports cleanly on Windows.

| ID | Task | Owner | Files it may touch | Done when | Tests | Status |
|---|---|---|---|---|---|---|
| P4-01 | Git commit per save (SPEC 11): author is the writer, message format, only its own paths staged, rollback on a failed commit, save without history and one `GIT_UNAVAILABLE` warning when git is missing, catchup and `adopt(external)` commits | Builder | `src/git/**`, `tests/git/**`, `docs/handoffs/P4-01.md` (standalone library first; wiring into save waits for P2-03) | one commit per save with correct writer; failed commit leaves no file; with git missing the save lands and warns once per process | `tests/git` | done (PR #13) |
| P4-02 | Inspect the owner's real ChatGPT export locally and decide what imports | Head with Supervisor and owner | `DECISIONS.md`, `SPEC.md` | OQ-19 decided | none | todo |
| P4-03 | ChatGPT ZIP importer: in memory read, path and size limits, same pipeline, `--dry-run` | Builder | `src/importers/chatgpt*`, `src/cli/**`, `tests/importers/**` (synthetic ZIPs only), `package.json` and lockfile (`yauzl` only, D-37) | zip slip and oversize rejected; secrets refused per item | `tests/importers` | stage 1 done (PR #58, PR #61); stage 2 blocked on P4-02 (OQ-19) |
| P4-04 | Claude pasted text importer, stdin or file, same pipeline | Builder | `src/importers/claude*`, `src/cli/**`, `tests/importers/**` | items split per D-38; secrets refused per item | `tests/importers` | done (part 1 PR #39, part 2 PR #51) |
| P4-05 | Phase check: import a real ChatGPT export on Windows | Supervisor with owner | `docs/handoffs/**` | import completes, counts reported, no secret stored | manual | todo |
| P4-06 | Wire git into save, review holds, adoption, `memoir init` and server start (brief docs/briefs/P4-06.md) | Builder | see brief | one commit per save; `GIT_FAILED` rollback; works without git | `tests/tools tests/git tests/cli tests/index` | done (PR #45) |
| P4-07 | `memoir approve <id>` (D-42, SPEC 9.6 item 5): move a held memory into its project as flagged, record it in `approvals.yaml`, commit as `user`; the index check caps an approved body at flagged until it changes | Head | `src/cli/approve.ts`, `src/store/approvals.ts`, `src/index/scan.ts`, `src/index/safety.ts`, `src/index/memory-index.ts`, `tests/cli/approve.test.ts` | approve, re-approve fails, edited body held again, git and no git | `tests/cli tests/index tests/tools` | done (PR #49) |

## Phase 5: More clients and a skill

Done when: four local clients share one project.

| ID | Task | Owner | Files it may touch | Done when | Tests | Status |
|---|---|---|---|---|---|---|
| P5-01 | Cursor config and check | Small, checked by Supervisor | `docs/setup/cursor.md` | Cursor saves and finds a memory | manual | guide drafted (PR #43); manual check todo |
| P5-02 | Codex config and check | Small, checked by Supervisor | `docs/setup/codex.md` | Codex saves and finds a memory | manual | guide drafted (PR #43); manual check todo |
| P5-03 | Instructions file telling each AI when to save and search (installed by the user, separate from tool descriptions) | Small, reviewed by Supervisor | `skill/**`, `docs/setup/**` | reviewed for rule 4 and rule 2 | none | done (PR #12) |
| P5-04 | Phase check: four clients share one project | Supervisor with owner | `docs/handoffs/**` | each client reads the others' saves within its permissions | manual | todo |

## Phase 6: Public release

Done when: a stranger can install from the README alone.

| ID | Task | Owner | Files it may touch | Done when | Tests | Status |
|---|---|---|---|---|---|---|
| P6-01 | README with Memoir's own held out eval results (never Palizade numbers) | Small, reviewed by Supervisor | `README.md` | every number traces to a P3-03 report | none | done (PR #42, PR #59, PR #66) |
| P6-02 | Per client setup guides, Windows first | Small | `docs/setup/**` | each guide followed on a clean machine | manual | done (PR #66): one quickstart plus a page per client; checks on real clients are P5-04 |
| P6-03 | npm package setup: `@hunar2006/memoir` (scoped, so it publishes with `--access public`), `bin` `memoir`, files list | Small, reviewed by Supervisor | `package.json`, `.npmignore` | `pnpm pack` contains only intended files | `pnpm pack --dry-run` | done (PR #50); publishing is the owner's |
| P6-04 | Stranger install test from README only | Supervisor with owner | `docs/handoffs/**` | install works with no extra help | manual | partial: fresh clone on Linux following docs/setup only passed (PR #66, PR #67); Windows run with the owner todo |

Publishing to npm is done by the owner.

## Phase 7: Later (not scheduled)

Remote mode with OAuth, sync across a user's own devices, Palizade's ML scanner as an optional plugin. No tasks until the Head opens this phase.

## Follow ups from reviews

Found in Phase 1 reviews and not yet in a task brief. Each needs a brief before work starts.

| Item | Found in | Where it belongs |
|---|---|---|
| Reconcile keeps an index row when id, mtime and file hash match and never compares the other columns with the file, so a row changed directly in the index database is served as is | Opus review of PR #8 | `src/index`, with P2-08, before the permissions and safety work is relied on |
| A paging cursor is bound to the whole list of readable projects, so it becomes invalid when another client saves the first note of a new project | Opus review of PR #16 | `src/index`, new brief |
| Read tools never rebuild a deleted or broken index; they return `INDEX_FAILED` until a save, `reindex` or restart | Opus review of PR #16 | Head decides whether reads should rebuild |
| The duplicate check is skipped when the index is unusable, so a duplicate can be written with `INDEX_STALE` | Opus review of PR #16 | `src/tools`, new brief |
| `initialize` waits for the start sequence; a start on a very large store can outlast the 5 s lock wait of other processes | Opus reviews of PR #8 and PR #16 | Head decides |
| Evaluation runner: re-check the report file's real path after opening it; copy scorer labels once before validating | Opus arbitration on PR #15 | `scripts/eval`, with the P2-03 scorer swap |
| Lock test: handle the waiter's rejection at once so a teardown cannot leave an unhandled rejection | Sol review of PR #18 | `tests/store/lock` |
| `docs/handoffs/P5-03.md` should record that `pnpm test` was skipped locally | Sol review of PR #12 | docs |

## Not yet placed

`memoir approve <id>` (D-42, SPEC 9.6 item 5) has no task. It needs the review folder (P2-03), the 10.1 check (P2-08) and, for its commit, git (P4-01). The Head decides which phase it belongs to.
