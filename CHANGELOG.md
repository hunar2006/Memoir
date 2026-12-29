# Changelog

## 0.5.6 (2026-12-29)

- Review and `memoir doctor` now show when two current notes replaced the same older note, even after several changes. Home points you to the pair. Choose Keep both to dismiss it.
- When you ask an app to save a decision, the Memoir skill tells it to include your reason if you gave one.
- Typing on Home shows matching notes right away, even when your question also opens another screen or a local model is slow.
- Long notes no longer push the Ask button off the side of Home.

## 0.5.5 (2026-12-26)

Mostly from your feedback after launch.

- **Memoir warns when notes may disagree.** If a new note seems to contradict an older one, or two apps replace the same note with different answers, the app is told which notes to show you so you can pick one. It matches words, so it can miss contradictions that are worded differently. If both notes are right, choose Keep both in Review.
- **Fixed: a decision that changed back was lost.** Going from S3 to R2 and back to S3 said "Already saved" and search kept showing R2.
- **More passwords are refused,** such as "The API key is ..." written in a sentence. Passwords made only of letters or only of numbers can still get through, so don't put them in notes.
- Notes show which git branch they came from.
- Home tells you when old or conflicting notes are worth a look in Review.
- `memoir status` tells you when a newer Memoir is available.
- The README shows what a note looks like.

## 0.5.4 (2026-12-26)

- **Project links are safe when a file is damaged or busy.** If Memoir could not read `links.yaml` or `project-identities.yaml`, the next change could erase the links already in it. Now Memoir leaves the file alone and tells you which one to fix.
- If you edit one of these files by hand and leave a bad entry, Memoir stops updating it until you fix the entry. Before, it skipped the entry.

## 0.5.3 (2026-12-25)

If you use Memoir on Windows, please update.

- **Security, Windows:** Memoir no longer looks in the folder you are working in for the tools it runs, such as Git and PowerShell.
- **Safer saves:** Memoir catches more secrets that are split across lines or encoded, and more links that carry one. Existing notes are checked again once after the update.
- **`memoir` works in Windows PowerShell right after a new install.** With PowerShell's default settings it could fail with "running scripts is disabled on this system". If you already have Memoir and see that message, run `memoir.cmd` instead, or run the installer again.
- **Session start on Windows:** your global rules now load in Grok Build, and in Claude Code without Git Bash. Updating replaces the old hook.
- A typo during `memoir setup` asks the question again instead of canceling setup.
- `memoir continue` and `memoir export` no longer read your global Git settings. If a repo only opens in Git because of a global `safe.directory`, `memoir continue` shows no branch.
- Docs: the `claude mcp add` command and the example for adding another app by hand now work as written.
- Removed about 1,000 lines of unused code.

## 0.5.2 (2026-12-25)

A cleanup release. Your notes, apps and settings stay as they are.

- Removed `memoir semantic`. It said semantic search was enabled, but search never used it. Search works exactly as before.
- Removed the unfinished single file `memoir.exe` build, which no release ever included.
- Removed old test notes, benchmarks and unused styles from the repo.

## 0.5.1 (2026-12-25)

- **Continue in T3 Code** names the exact handoff in the draft, so the new chat reads the one you clicked, or the newer one that replaced it.
- Home says where that chat opens: in your project when Memoir knows its GitHub, GitLab, Bitbucket or Codeberg repo, or without a project when it doesn't.
- The note counts apps get, and the ones in `memoir status`, leave out replaced notes, like the Memoir page does.
- The T3 Code guide says Antigravity keeps its thread too.

## 0.5.0 (2026-12-24)

Memoir now fits into [T3 Code](docs/setup/t3-code.md).

- A note saved by Claude Code or Codex in T3 Code remembers its thread. T3 Code doesn't give Grok Build its thread id, so its notes have no thread link. The next agent gets the short handoff, and can open the full thread with T3 Code's own tools if it needs more.
- Home has **Continue in T3 Code**, which opens a draft that picks up your latest handoff, and **Open thread**, which opens the thread it came from.
- `memoir handoff` in a T3 Code terminal remembers the thread too, and `memoir continue` shows it.
- Editing a handoff on the page keeps its branch and thread.
- Memoir doesn't read or copy your threads. Nothing changes if you don't use T3 Code.

Restart your apps after updating. The search index is rebuilt once.

## 0.4.9 (2026-12-23)

Fixes from a first time user test of 0.4.8.

- Deleting a note that replaced an older one no longer brings the old one back by surprise. You choose whether the older versions go too, on the page and in `memoir delete`.
- When a note can't be saved, the window stays open with your text and says why.
- Persian, Hindi, Punjabi, Bengali and related scripts keep the invisible joiners that are part of their words. They used to be removed. Notes saved before this update stay as they are. Restart your apps after updating: one still on 0.4.8 may hide such notes until you do.
- Handoffs stay separate on branches with names in any language.
- Search finds simple word forms, so `photo` finds photos and `cached` finds cache. Exact matches come first.
- Home answers "Where did I leave off?" with your latest handoff, and "Why did we choose sqlite?" with the matching notes, even if no app tagged them as decisions.
- Home says when suggested rules or new apps need your OK. A flagged suggestion shows its flag, `memoir instruct` marks suggestions, and History credits you for making one a rule.
- `memoir doctor` no longer suggests deleting a handoff because its files are on another branch.
- In a narrow window you can go back from a note to the list.
- Clearer messages when Memoir isn't set up yet, a project has no notes, or another app is saving.
- `memoir update` also refreshes the search index, so `memoir doctor` and `memoir timeline` work right after it.

## 0.4.8 (2026-12-23)

- Updating Memoir now also updates the skill file your apps read. A skill file you changed yourself is left alone.
- `memoir disconnect` also removes a skill file left by an older version.
- After an update, notes saved by an app you hadn't restarted yet are checked with the new safety rules once an updated app starts.

## 0.4.7 (2026-12-22)

- Agents working for you, such as subagents started by an orchestrator, may now use Memoir for your request. Memoir used to tell apps to act only when you asked them yourself, so some refused. It still reads and saves nothing on its own, and each app keeps the access you gave it.

## 0.4.6 (2026-12-22)

- `memoir update` works on macOS and Linux. It used to stop with "This copy runs from a source folder". If you have 0.4.5 there, run the installer once to get this fix.
- If an update installs but an app can't be reconnected, Memoir says that instead of "The update didn't finish".
- Opening a note on a laptop sized window shows its text at a readable width, with the details below it.
- Apps no longer wait for Memoir to check every note before it starts. With 5,000 notes the wait went from about 3 s to under half a second.
- The first question on Home no longer fails while Ollama is still loading the model.
- Private keys pasted without their last line are refused, like complete ones. After the update, a note that holds one is no longer shown to your apps, but its file and Git history stay: delete the note and replace that key.

## 0.4.5 (2026-12-19)

- Setup shows which apps get full access and asks once before connecting. `memoir setup --yes` and the installers' `--yes` skip the question for unattended installs.
- Apps shows Connected only after an app has really used Memoir, with when it last did. Claude Desktop shows Finish setup until its plugin is uploaded, and warns when the plugin needs uploading again.
- Home leads with the latest handoff across all projects, and setup ends with a first handoff to try.
- save_memory replies start with a plain line saying what happened, such as Saved to lantern or Not saved: this looks like a secret.
- Settings has Check now for updates, and an open page asks you to reopen it after an update.
- Setup and disconnect leave app configs alone when they can't be read safely (duplicate keys, odd numbers, bad text) instead of rewriting them.
- Home and Review load much faster on big stores: Review went from about 14 s to under 1 s at 5,000 notes.

- Each release now carries its own `install.ps1` and `install.sh`, pinned to that version, plus `SHA256SUMS`. The installers, `memoir update` and Update now download `memoir.tgz`, check it against `SHA256SUMS` and install nothing if it does not match.
- The Review badge counts only new apps, flagged notes and rules, and suggested rules. Duplicates, old handoffs and quality findings move to a Housekeeping group with its own count, and opening the app no longer runs a quality scan just for the badge.
- Update now hides itself once the update is done, so a second click can't show a confusing "already latest" next to the old version number.

## 0.4.4 (2026-12-17)

- The Apps page says Not on this computer for apps that aren't installed, instead of Blocked until you allow it, which is now only for apps found but not allowed yet.

## 0.4.3 (2026-12-17)

- Five tabs instead of eight: Home, Review, Notes, Projects and Apps, with Settings at the bottom. Timeline is now Notes by date, Quality opens from Review, and history, the skipped files scan and the answer model live in Settings. Nothing was removed.
- Review lists everything that needs you (new apps, flagged notes and rules, suggested rules, duplicates) and each item clears in place. The badge counts all of it. Duplicates show both notes in full with the different words marked, and Keep both is remembered.
- Home leads with what needs you, flagged notes show the reason first and the note text in a box, and the handoff has a Copy for another app button.
- Without a model, Home still answers: where did I leave off opens the latest handoff, decision questions list decisions, and other questions show the notes that match.
- Apps shows one status per app (Connected, Needs your OK, Not connected) and access in words. The demo shows all three.
- A project looks the same from Home, Projects and Review, and gains Add note, Add rule, and Edit, Delete or Dismiss on each rule.
- Each page has its own address, so reload and Back keep your place. Notes opened from another page have a Back link.
- Narrow windows and phones get a bottom tab bar; nothing scrolls sideways.
- One word per thing: notes, rules, apps, Saved by and You. App names replace ids everywhere, and the Timeline app filter works with Grok Build.
- Dates read Today, Yesterday or Dec 13 with the time, with the full date on hover. Decisions group by your own day, not UTC.
- History reads in plain words, such as Grok Build saved a note in lantern.
- Notes use the normal text font, headings share one weight, and the selected tab is easier to see in light mode.
- Setup writes `memoir.plugin` to your Downloads folder. Newer Claude apps only start Memoir from an uploaded plugin, so connecting Claude is now one upload: Settings > Plugins > Add > Upload plugin. The plugin also brings the Memoir skill.
- Updates from the page: Memoir checks GitHub at most once a day, shows when a new version is out, and Update now in Settings installs it and reconnects your apps (`memoir update` does the same from a terminal). Turn the check off in Settings.
- The Apps page can save the Claude plugin to your Downloads, so connecting Claude needs no terminal.
- On Windows, setup now writes Claude Desktop's config where the app reads it. The usual install (from claude.ai, the Microsoft Store or WinGet) reads a folder under `%LOCALAPPDATA%\Packages`, so Memoir never appeared there before.
- The sidebar shows the Memoir logo next to the name, and Home always shows This week instead of Since your last visit.

## 0.4.2 (2026-12-15)

- On macOS, setup adds Memoir.app to your Applications folder; on Linux, a Memoir entry in the app menu. Both open `memoir ui`, and `memoir disconnect` removes them (only if setup made them).
- The Linux and macOS installer explains how to fix an EACCES error from npm and finds `memoir` even when npm's folder is not on PATH yet.
- Tests now run on macOS too.
- Releases ship an `npm-shrinkwrap.json`, so every install gets the same dependency versions the release was checked with, and the release job installs the package the way users do before attaching it.
- Removed the unwired background daemon, fast stdio server, git journal and OS lock (about 4,000 lines nothing ran). They are kept on the `archive/daemon-wiring` branch until wiring starts.
- Setup and every other rewrite keep a file's permissions, so a private config such as `~/.claude.json` stays private (it was left readable by all accounts).
- A broken percent escape elsewhere in a note no longer switches off the check for a percent encoded token.
- Branch names are limited to printable ASCII and escaped before Memoir prints them, so a branch name cannot pose as Memoir's own words.
- Tokens in a git remote URL are no longer copied into `project-identities.yaml`; old entries are cleaned on the next write.
- A `.tmp` file left by a crash no longer blocks later writes to an existing file, and Windows saves also retry on EACCES.

## 0.4.1 (2026-12-15)

- Saves refuse more secret formats: GitHub fine grained tokens, GitLab, npm, Hugging Face, SendGrid, and database URLs with a real password. Anthropic keys are labelled `secret:anthropic`.
- Setup remembers your answer about session start rules, so a later run, the installer or Connect apps no longer turns them back on.
- Setup warns when the store folder looks like a code project.
- App logos have no background; Codex notes show the ChatGPT logo; black logos turn white in dark mode.
- Notes show each app's own logo and name. Cursor is shown as Grok Build, its new name; its id stays `cursor`.
- Memories lists notes as rounded cards; headings use one weight; empty panes center their hint.
- When no model answers, Ask shows numbered steps to install Ollama and get the model, with Try again.
- `memoir setup --verify` no longer stops to ask about session start rules.

## 0.4.0 (2026-12-15)

- Ask opens with recent changes, pending review and your project briefs. Pick a shortcut or ask for a decision history, handoff or duplicate comparison.
- Try `memoir ui --demo` with three fictional projects in a temporary store.
- Ask uses local Ollama by default. Remote providers are experimental: before each question, Ask shows the exact text it would send and waits for you to choose Send.
- Mark a flagged version as fine without changing what tools see. Compare two similar notes and confirm a merge to keep both originals in history.
- Review and Memories count current notes consistently. Activity describes new user saves. The project tool description names the brief and handoff.
- Memories distinguishes your notes from tool saves. Quality catches opposing instructions such as "Always use a checklist" and "Never use a checklist".
- Single note saves update the relevant index entry. Ordinary UI writes no longer require a full index rebuild.
- An app connected after your store exists stays blocked until you click Allow for it in Review or Tools. Allowing gives it the same full access setup gives new installs.
- One line installers (`scripts/install.ps1`, `scripts/install.sh`) install Memoir and connect every supported app. In `memoir ui`, Tools has a Connect apps button that does the same as `memoir setup`.
- `memoir setup` connects Antigravity. Its app, IDE and CLI share one config file, so one entry covers all three.
- A new look: navigation moves to a left sidebar of icons, statuses show as icons with the words in tooltips, and dark mode gets a calmer palette.
- Review shows how many notes are flagged, with a button to list them, and keeps the skipped file scan under Maintenance.
- Quality names notes by their sentence, writer and date instead of ids. Timeline and Quality entries open the full note in Memories.
- Ask continues your most recent project from its home screen, and answers questions such as "where did I leave off" from your notes without calling a model.
- Fixed a console error from Ask's schema checks under the page's script policy.
- The README is shorter, with install first; [the docs index](docs/README.md) splits using Memoir from working on it.

See [Ask and privacy](docs/ask.md), [the screen measurements](https://github.com/hunar2006/Memoir/blob/v0.5.1/docs/ask-results/README.md) and [the five minute Windows check](https://github.com/hunar2006/Memoir/blob/v0.5.1/docs/ask-windows-checklist.md).

## 0.3.0 (2026-12-09)

Highlights: pick up work in another tool with `memoir continue` and `memoir handoff`, much better search, `memoir doctor` and `memoir timeline`, safe `memoir disconnect`, a narrower session start that loads only your global rules, and much smaller project reads. Upgrading rebuilds the index once on first start.

- `get_project` uses far fewer tokens on busy projects: whole recent notes within a size budget, with a cursor for more. On a 64 note test project, a startup read dropped from about 6,900 tokens to about 1,500 (D-107).
- Fixed `get_project` losing the project brief from its text when few notes were requested, and sending the handoff twice. The brief and handoff now have their own place in both forms of the reply.
- Search returns long notes as the passage around the match, marked `excerpt_of`; pass `ids` to `search_memory` to get chosen notes whole.
- Each instruction in `get_project` now says whether it is a `rule` or a `suggestion`.
- Note text is no longer over escaped: only `&` and `<` become entities, so code in notes reads as written. The same escaping now applies to the brief, handoff and rule lines in `get_project`, `memoir context` and `memoir continue`, so pasted context cannot fake a note.
- Handoffs saved by tools are limited to 2,000 characters, and saves over 600 characters return a `LONG` warning.
- The server instructions no longer claim nothing is read at session start.

- The session start hook now sends only your global rules, the ones you wrote or promoted. Project briefs, handoffs and tool suggestions load only when you ask for them (D-106).
- Fixed a save retried while the search index was unusable writing a second copy and a second commit; it now returns `DUPLICATE`. A save that replaces notes is refused until the index is back, so a protected rule can't be replaced unchecked.
- Your own briefs and rules can no longer be pushed out of project context by many newer tool written notes.
- The other apps guide now says to paste context into a chat message, not into custom instructions.
- Secret detection now refuses hyphenated AI provider keys: Anthropic (`sk-ant-api03-…`) and OpenAI project, service account and admin keys (`sk-proj-…`). Before, they were saved like normal notes. Existing stores rescan on next start, so a key saved earlier drops out of search; it stays in git history, so rotate any key that was saved.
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
