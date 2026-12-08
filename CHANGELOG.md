# Changelog

## Unreleased

- Shared per-store daemon and zero-SDK fast MCP startup (safety-reviewed draft S3, D-91, D-94, D-105): `memoir serve` starts through the zero-dependency stdio shim (`src/server/fast-stdio.ts`, lazy one-way SDK replay on unknown methods), uses exact zero-Ajv SPEC validators and strict canonical fast-paths for `permissions.yaml` and frontmatter (100% `yaml` fallback on non-canonical/malformed input), and routes warm stores through a shared per-store background daemon (`src/daemon/host.ts`, mutual HMAC-SHA256 over `client` and `projectDirs`, `MEMOIR_NO_DAEMON=1` escape hatch, clean auto-exit after last client disconnects). On the 10,000-note Windows benchmark (`MEMOIR_BACKGROUND_GIT=1`), cold start dropped from 5.8–20.5 s to ~103–123 ms, save p95 from 10.0 s to 81 ms (0 lock timeouts, 60/60 saves), stale-lock recovery from 31.0 s to 111 ms, and rebuild from 26.5 s to ~1.8–2.2 s; on 100,000 notes (5 × 20k projects), persistent scoped FTS5 search runs in 1.49 ms p95 (rare) and 6.64 ms p95 (1% df). Incorporates all 10 findings from the independent cross-model S1–S3 safety review.
- OS write lock, fast save path, and opt-in background git journal (safety-reviewed draft S2, D-92, D-93, D-104): `withWriteLock` now uses the OS-backed SQLite lock (`<store>/.lock/write.sqlite`) by default (`MEMOIR_LEGACY_LOCK=1` keeps the legacy guard lock) for immediate kernel lock release on crash; direct `.git/HEAD` and `.git/config` readers replace 4 per-save `git` spawns; `MemoryIndex.upsertMemoryRecord` indexes newly written saves directly; and `MEMOIR_BACKGROUND_GIT=1` enables durable journaled `git fast-import` background commits with synchronous flush before `delete`, `reject`, `approve`, `confirm`, `import`, `reindex`, and `activity` (refusing deletion if a note remains uncommitted).
- Index schema v6 (safety-reviewed draft S1, D-94, D-95, D-103): O(1) deferred read-only index open (`verify: "deferred"`, default in `ToolContext` with `MEMOIR_VERIFY_FULL=1` override) checking canonical core DDL hash, edge count, and scope registry at open time (~5 ms vs ~336 ms on 10,000 notes) while verifying every returned row's `body_hash`, `row_digest`, `is_instruction`, `git_branch`, and `memories_fts` presence on read, plus verify-on-hide for `memory_supersedes`. Adds lazily built persistent contentless scoped FTS5 tables (`fts_s_<id>`) with exact D-58 BM25 parity across inserts and deletes, O(P log N) recursive skip-scan project listing, late-materialized search with exact tie handling, and a lean `worker_threads` parallel rebuild cutting 10,000-note rebuild from 26.5 s to ~1.8–2.1 s on Windows.
- Added standalone, off-by-default performance building blocks (D-91, D-92, D-93, D-102): OS-backed SQLite write lock (`src/store/os-lock.ts`), durable git commit journal with batched hermetic `git fast-import` (`src/git/journal.ts`), zero-dependency MCP stdio shim with SDK differential parity (`src/server/fast-stdio.ts`), and shared per-store daemon with randomized pipe names and mutual HMAC-SHA256 authentication (`src/daemon/*`). Not yet wired into default paths; wiring lives in the safety-reviewed draft PR stack.
- Added read-only **Timeline** (`POST /api/timeline`, filtered by project/branch/writer/time with keyset pagination) and **Quality** (`POST /api/quality`, suggestions only) views to `memoir ui` with `textContent`-only DOM rendering and zero breaking API changes.
- Better recall (index schema v5): an FTS5 `code` column holds camelCase and letter/digit splits (`getById` -> `get by id`, `sha256Text` -> `sha 256 text`); search runs exact text first, then code-aware matches, then the OR fallback; inline `file:`, `symbol:`, `decision:`, `branch:`, `tag:`, `writer:` operators (no `project:`); and a row-local smart rerank (recency, current branch, active brief/pinned/decision notes, boosts capped at 1.35x, D-58 safe). `rank: "text"` keeps pure bm25 order. On the 25-query recall benchmark in `tests/index/recall.test.ts`, MRR@5 rose from 0.67 to 0.96 and Top-1 from 0.44 to 0.92. Adds optional local semantic search (`src/semantic/` and `memoir semantic`, off by default, no model download; D-101).
- Added `src/timeline/` and `memoir timeline` (plus additive `branch`, `since`, `until`, and `includeInstructions` keyset-paginated filters on `MemoryIndex.list()`): chronological view across projects, branches, and writers in plain text or `--json` (~0.7–1.6 ms p50, ~0.9–2.0 ms p95 on 1,000 notes; D-100).
- Added `src/quality/` and `memoir doctor` (100% read-only): flags near-duplicate clusters, heuristic contradictions, notes referencing deleted repo files, stale handoffs (> 7 days), and fresh brief draft suggestions, running in ~78 ms across 2,000 notes without modifying or locking the store (D-99).
- Added `memoir disconnect` (removes Memoir's MCP config entries, unmodified skills, session hooks, and Windows shortcuts with backups while leaving the memory store untouched), `memoir setup --verify` (isolated cross-tool save-and-search self-test), `scripts/build-sea.mjs` (Node SEA single-executable build script with `--check`, no downloads), and the Tauri 2 + WebView2 tray app design in `docs/design-tray-app.md` (D-98).
- `memoir ui` Review no longer scans every note in the store on load (`/api/left-in-place` now runs on demand from a "Scan for skipped files" button); `/api/held`, `/api/projects`, and `/api/activity` support `limit`/`offset` pagination with Load more buttons, and `/api/memories/get` uses O(1) `MemoryIndex.getById` instead of scanning project pages.
- Added `memoir continue` and `memoir handoff` with a structured handoff format (`Goal`, `Done`, `Decisions`, `Files`, `Next`, `Open`) that stays backward-compatible with free-text handoffs, detects branch mismatches and commit/file drift, and runs in ~95 ms p50 / ~140 ms p95 on a 1,001-note store (`scripts/bench-continuity.mjs`, 10/10 scenarios pass; D-97).
- Fixed `get_project` failing with `INTERNAL` on projects that contain a user-promoted agent instruction (`confirmed_by` and `confirmed_at` are now allowed in `GET_PROJECT_OUTPUT_SCHEMA`, D-96).
- Index schema v4 adds a normalized `memory_supersedes` edge table, a generated `is_instruction` column, SQL-aggregated project summaries, O(1) `getById`, and cached prepared statements. On a 1,000-note Windows store, `getProject` dropped from 32.7 ms to ~1 ms and `list` from 39.2 ms to ~0.5 ms.
- CLI startup now loads `init` lazily and enables Node's compile cache when available, cutting `memoir --version` startup time from ~247 ms to ~51–75 ms on Windows.

## 0.2.3 (2026-12-07)

- README, setup output and docs now state plainly where notes live, what connected apps may do with them, the measured secret-detection miss rate, git's optional role, and how deleted notes remain in history.
- Added `scripts/bench.mjs` and `docs/performance.md` with a local three-process, 10,000-note benchmark covering cold start, concurrent saves, lock timeouts, cross-process visibility and crash recovery.
- Session-start hooks can load a bounded project-rules block where supported. Setup enables it by default, `--no-session-start` turns it off, and `memoir status` shows whether it is on.
- Handoffs are scoped by git branch: a new handoff replaces only the previous one on the same branch, and readers say when the latest handoff belongs to another branch.
- Automatic project detection now uses a stable git remote or path identity, so unrelated same-named repos no longer share a project; valid linked worktrees still share their main repo's project.
- `memoir setup` shows each connected app's read and write access before writing configs. New stores still get full access by default; `memoir setup --scoped` limits new tools to the current project plus reading `global`, and a client entry can narrow writes with `write_projects`.

## 0.2.2 (2026-12-06)

0.2.1 was never published; its change is included here.

- Agent-written instructions are now shown as suggestions, not rules. The user can promote one in `memoir ui`; only user-written or promoted instructions export as rules. Agents cannot write global instructions or replace user-owned instructions and briefs.
- On Windows, `memoir setup` adds a Memoir icon to the Start menu and desktop that opens the Memoir page with no PowerShell window.
- `memoir init` and `memoir setup` refuse a store folder that is already a code repository, so Memoir never commits into your project's history. Point `MEMOIR_HOME` at an empty folder instead.
- The Activity view no longer runs a program set in the store's git config.
- A flagged brief is marked flagged in `memoir context`, the session hook, Copy context and `get_project`.
- Setup no longer fails on an empty JSON config, and keeps exactly one `memoir` entry in a Codex config that had an inline or quoted one.
- Cleanup: dead code removed, help, docs and skill text brought up to date. The skill again explains how to set a project brief.
- Contributor rules that code can check now run in CI (`pnpm check:rules`).

## 0.2.0 (2026-12-06)

- New guide, docs/setup/other-apps.md: which apps can use Memoir, how to add another tool by hand, how to paste your context into web chats, and fixes when a tool does not see Memoir.
- `memoir setup` names the ChatGPT desktop app next to Codex, since the app reads Codex's config, and says Memoir works in its Codex threads but not in normal online chats.
- Nothing waits for approval anymore. A note that looks like an attack is saved and marked flagged instead of held. Briefs and instructions an agent saves apply right away; flagged ones are marked for agents and shown with a Flagged chip in `memoir ui`. Secrets are still refused.
- Instructions are separate from memories: rules for one project or every project, set with `memoir instruct`, the UI or an agent, that agents get in their own list. `memoir export` writes instructions to AGENTS.md by default.
- The Memories view can filter by tag.
- Fixed: a brief proposed by an agent and approved in Review was never shown.

- Memoir acts only when you ask: agents read, search or save it when your request says so, never on their own at the start of a session.
- In a code repo, agents can leave out the project: Memoir works it out from the folder. `memoir link` picks another name.
- Each project can have a brief, a short summary agents get first (`memoir brief`, or Pin in the UI).
- A new note can replace an outdated one, and a handoff note replaces the previous handoff. Saves record the repo's branch and commit.
- `memoir ui` adds Projects (brief, copy context, add a note) and Activity, and lets you edit a note or pin it as the brief.
- `memoir export` writes your notes into AGENTS.md or another rules file, and `memoir import repo` brings a repo's rule files in.
- An optional Claude Code hook (`memoir setup --hooks`) shows the project's brief when a session opens.

- Agents use Memoir without being told: the server sends a short published description to every tool, and `memoir setup` installs a Memoir skill for Claude Code, Codex and Cursor.
- `memoir add` saves a note yourself, and `memoir context` prints a project's notes to paste into ChatGPT or claude.ai.
- `memoir import chatgpt-memories` brings in what ChatGPT says it remembers, pasted as text.
- Saving a note that closely matches an existing one still saves it, but returns a `SIMILAR` warning with the close notes' ids.

Also a redesigned `memoir ui`, plus fixes from its first Windows run.

- Larger, more legible text in Atkinson Hyperlegible Next and Mono, bundled with Memoir, and fewer words on every screen.
- Approve and Reject carry equal weight on a held note, so neither choice is nudged.
- Each held note's row says why it was held in plain words, and the detail follows as you move with j and k.
- Active filters in Memories show as chips you can remove, and a strip at the bottom of each list shows the keys.
- The Tools page no longer shows a stray "null" above the table.
- `memoir ui` builds the search index on start when a fresh store has none, instead of asking you to rebuild it.
- The page keeps a readable width on wide screens.
- A note's details sit in a side column next to it, and Review ends with a short count of what's in your store.
- The MCP tools now say which of them only read (search_memory, get_project, list_memories), so clients that honor the hint can skip approval prompts for them. The server also reports its real version.
- The page has a tab icon, and the store summary reads in the right order with a screen reader.
- A new look with one accent color, heavy titles against light headings, no boxes or per tool colors, and a loading skeleton. The rules are in DESIGN.md.
- Icons on the tabs, buttons, statuses and search field, and a plain icon for each kind of tool (window, terminal, pointer, code).
- `memoir --help` describes every command, and `memoir --version` prints the version.
- `memoir status` on a brand new store shows zero notes and an index that builds on first use, instead of "missing" and "unknown".
- The idle timer only counts the page's own requests, so another website can't keep `memoir ui` open.
- The approve, reject and delete preview in the terminal also escapes C1 control characters.

## 0.1.0 (2026-12-04)

First release. One local memory shared by Claude Desktop, Claude Code, Cursor and Codex.

Install: `npm install -g https://github.com/hunar2006/Memoir/releases/latest/download/memoir.tgz`, then `memoir setup`.

- MCP stdio server with four tools: `save_memory`, `search_memory`, `get_project`, `list_memories`.
- Memories are markdown files in a folder you own, indexed with SQLite full text search.
- `permissions.yaml` controls what each tool can read and write, per project. Missing or broken means everything is denied.
- Every save is checked: secrets are refused, likely attacks are flagged or held in a review folder no tool can read, and every recalled memory is marked with its writer and status.
- Git history: one commit per save, authored by the tool that made it. Works without git, minus history.
- `memoir setup` finds your installed tools and adds Memoir to each one's config, with a backup.
- `memoir ui` opens a local page to review held notes (approve or reject), search and delete memories, and see each tool's access. It runs only on 127.0.0.1, with a one time link, and stops after 15 minutes unused.
- CLI: `memoir status`, `memoir approve`, `memoir reject`, `memoir delete`, `memoir init`, `memoir import claude`, `memoir reindex`. Approve, reject and delete ask you to type y in a terminal.
- Held out results for the pattern checks are in the README, stated as measured.

Not in this release: importing a ChatGPT data export (the safe ZIP reader is built; which parts become memories is still open).
