# DECISIONS

Dated log. The Head owns this file. New decisions are added at the bottom of their table; nothing is deleted, superseded entries say so.

Spec level open questions (OQ-1 to OQ-25) live in [SPEC.md section 16](SPEC.md#16-open-questions). This file holds the project level ones (OD-n).

## Decided

| ID | Date | Decision |
|---|---|---|
| D-01 | 2026-12-03 | Product: a local, open source memory server so a person's AI tools share one memory, safely. |
| D-02 | 2026-12-03 | License: MIT, copyright Hunar Pasricha. |
| D-03 | 2026-12-03 | Transport: local MCP server over stdio. v1 clients: Claude Desktop, Claude Code, Cursor, Codex. ChatGPT is not a v1 target (read only on most plans). |
| D-04 | 2026-12-03 | Storage: plain markdown files with YAML frontmatter (id, project, tags, writer, created, status) in a folder the user owns; SQLite full text index rebuilt from the files. |
| D-05 | 2026-12-03 | History: every save becomes a git commit naming the tool that wrote it. |
| D-06 | 2026-12-03 | Tools: exactly four, `save_memory`, `search_memory`, `get_project`, `list_memories`. |
| D-07 | 2026-12-03 | Identity: each client is identified by its own MCP config entry (env var such as `MEMORY_CLIENT`), never by anything the model claims in tool arguments. Env var name set by D-20 (`MEMOIR_CLIENT`). |
| D-08 | 2026-12-03 | Permissions: a file sets read, write and projects per client. |
| D-09 | 2026-12-03 | Safety: every save is checked before storage; outcomes are store, store with a visible flag, or send to a review folder. Detected secrets are refused and never stored. |
| D-10 | 2026-12-03 | Importers: the user's own ChatGPT data export ZIP and pasted Claude memory text, through the same checks. |
| D-11 | 2026-12-03 | Search results are clearly marked as stored data with their writer. |
| D-12 | 2026-12-03 | v1 is local only: no remote mode, hosted service, embeddings, GUI or browser extension. |
| D-13 | 2026-12-03 | Safety port scope: reuse only Palizade's pattern based checks (heuristic.ts rules and scoring, hidden Unicode stripping that keeps real emoji, secret patterns from sensitive.ts). Not reused: ML detectors (PromptGuard 2, ONNX), shell command analysis, egress allowlist. |
| D-14 | 2026-12-03 | Add a memory setting that lowers weights for normal preference wording (for example "always answer in French"). |
| D-15 | 2026-12-03 | Cutoffs are set from an evaluation set, never guessed. |
| D-16 | 2026-12-03 | Palizade's numbers come from in sample fixtures and are never quoted as applying to this project. |
| D-17 | 2026-12-03 | Relicensing copied Palizade files to MIT requires checking Palizade's commit history for outside contributors; otherwise those files stay Apache 2.0 with license and notice. (Check done, see OD-4.) |
| D-18 | 2026-12-03 | Hard rules 1 to 9 and team roles as written in AGENTS.md. |
| D-19 | 2026-12-03 | Build phases 1 to 7 with "done when" gates, no dates, as in TASKS.md. |
| D-20 | 2026-12-03 | Name: Memoir. npm package `@hunar2006/memoir` (the unscoped `memoir-mcp` belongs to another MCP memory server and `memoir` was unpublished, so the scope avoids a clash). CLI command `memoir`. Env vars `MEMOIR_CLIENT` and `MEMOIR_HOME`. Closes OD-1 and OQ-1. Owner decision, PR #1 review. |
| D-21 | 2026-12-03 | Language: TypeScript on Node 22.13+. Closes OD-2. Owner decision, PR #1 review. |
| D-22 | 2026-12-03 | Package manager: pnpm. Closes OD-5. Owner decision, PR #1 review. |
| D-23 | 2026-12-03 | Default store when `MEMOIR_HOME` is unset: a visible folder named `Memoir` in the user's home directory. Closes OQ-2. Owner decision, PR #1 review. |
| D-24 | 2026-12-03 | Memory ids: ULID generated with Node's built in `crypto`, no new dependency. Closes OQ-3. Owner decision, PR #1 review. |
| D-25 | 2026-12-03 | `project` is required on save; `global` holds notes that apply everywhere. Closes OQ-5. Owner decision, PR #1 review. |
| D-26 | 2026-12-03 | SQLite through `node:sqlite`. FTS5 and `bm25` checked on Node 22 on Linux; P0-03's CI must confirm them on Windows, and this decision reopens if they fail there. Closes OQ-16. Owner decision, PR #1 review. Confirmed 2026-12-03: `tests/env/sqlite.test.ts` passed on `windows-latest` and `ubuntu-latest` with Node 22 and 24 (P0-03, PR #3), so it stays closed. |
| D-27 | 2026-12-03 | Files added or edited outside the server are checked when they enter the index. Secret or review tier files stay out of the index and are left untouched; external files get writer `user` (SPEC 10.1). Closes OQ-15. Owner decision, PR #1 review. Writer name superseded by D-29: external files now get writer `external`. |
| D-28 | 2026-12-03 | Git missing: save without history and warn once per server process (`GIT_UNAVAILABLE`), instead of deleting the file. The rollback on a failed commit (SPEC 11.6) applies only when git is present. Owner decision, PR #1 review. |
| D-29 | 2026-12-03 | Files added or edited outside the server get writer `external`, not `user` (SPEC 4, 5, 10.1, 11; TASKS P2-08, P4-01). Reason: the server can't tell whether a person or a coding agent with file access wrote the file, so `user` would claim more than it knows. `user` stays reserved for the planned `memoir approve` command (OQ-25); both are reserved client ids. Keep `MEMOIR_HOME` outside any folder a coding agent works in (SPEC 3 item 7, setup guides). Supersedes the writer name in D-27. Owner decision, Phase 0 finish request. |

## Open

| ID | Question | Options | Proposal |
|---|---|---|---|
| OD-1 | Product name (also npm package, CLI, env var prefix, default store folder) | Keep the working name Memoir; or pick another | **Decided 2026-12-03: D-20.** |
| OD-2 | TypeScript or Python | TypeScript; Python | **Decided 2026-12-03: D-21** (TypeScript on Node 22.13+). Reason: matches Palizade, so the ported detectors need no rewrite, and MCP clients launch Node servers with `npx`. |
| OD-3 | Copy or depend on Palizade's detectors | Copy the four files into `src/safety/vendor/palizade/`; depend on `@palizade/detectors` | **Copy.** The package's `package.json` depends on `@huggingface/transformers` and its index reexports the ONNX and PromptGuard modules, which D-13 excludes and which would make installs heavy. The four files have no npm imports. Cost: fixes in Palizade must be ported by hand. |
| OD-4 | License of copied files | Relicense to MIT; keep Apache 2.0 with LICENSE and NOTICE | See finding below. Owner decides. |
| OD-5 | Package manager | pnpm; npm | **Decided 2026-12-03: D-22** (pnpm, matching Palizade). |
| OD-6 | Who clicks merge | Owner merges after Supervisor approval; Supervisor merges | **Owner merges**, since pushes and merges run as `hunar2006`. |

### OD-4 finding (checked 2026-12-03)

Checked Palizade's GitHub history (`main`, 195 commits) and pull requests:

1. GitHub lists two contributors: `hunar2006` (185 commits) and `claude` (10 commits, AI agent commits).
2. Every commit that touched `heuristic.ts`, `sensitive.ts`, `metadata.ts` or `types.ts` was authored by `hunar2006`.
3. Two of those commits carry AI coauthor trailers: Claude (heuristic.ts `55fa483`, metadata.ts `68a9da9`) and Cursor (metadata.ts `cea85dd`). Elsewhere in the repo there are also Devin and CommandCodeBot trailers.
4. Outside human contributors: none merged. Two pull requests from forks exist (#7 by vku2018, #8 by cnYui), both open and unmerged, both adding policy presets, neither touching the detectors.

So no outside person holds rights in those four files as of this check. Whether the AI coauthor trailers matter for relicensing is the owner's call. If the owner relicenses, add a line here and copy the files with an MIT header; otherwise keep each file's Apache 2.0 header plus Palizade's LICENSE and a NOTICE in the vendor folder. Recheck if outside PRs touching those files are merged before the copy.

## Phase signoffs

| Phase | Date | Signed off by | Notes |
|---|---|---|---|
| 0 | | | |
