# Memoir command line

Every command reads the store location from `MEMOIR_HOME` (default: a `Memoir` folder in your home directory). Errors print one line to stderr as `[memoir] CODE: message` and exit with code 1.

| Command | What it does |
|---|---|
| `memoir setup [--dry-run] [--yes] [--no-skill] [--hooks] [--no-session-start] [--scoped] [--verify]` | Asks which apps to connect, creates the store if needed, backs up and updates the selected apps' configs, and prepares their skills and the Claude Desktop plugin. `--yes` opts into unattended setup. `--verify` runs an isolated cross-app save and read check. |
| `memoir disconnect [--dry-run] [--keep-skills] [--keep-hooks] [--keep-shortcuts]` | Removes Memoir's MCP entries, unmodified shipped skill files, session hooks, shortcuts and the generated Claude plugin file while keeping your store. Remove any uploaded plugin in Claude itself. |
| `memoir init --client <id> [--client <id> ...]` | Creates the store and a `permissions.yaml` that gives the named clients full access and denies everyone else. Never overwrites an existing permissions file. |
| `memoir` or `memoir serve` | Runs the MCP server over stdio. Your AI tool starts this; you rarely run it yourself. Needs `MEMOIR_CLIENT`. |
| `memoir reindex` | Rebuilds the search index from the files, checking every file again. |
| `memoir import claude --project <slug> [--file <path>] [--dry-run]` | Imports pasted Claude memory text, one memory per bullet or line. Reads stdin when `--file` is missing. |
| `memoir import chatgpt-memories --project <slug> [--file <path>] [--dry-run]` | Imports what ChatGPT says it remembers, pasted as text, split the same way as Claude's. |
| `memoir add "<text>" --project <slug>` | Saves one note yourself, through the same checks as any save. |
| `memoir context --project <slug> [--short]` | Prints a project's instructions, brief, current-branch handoff and active notes to paste into a tool that can't run Memoir. |
| `memoir continue [--project <slug>] [--branch <name>] [--short] [--json]` | Prints a ready-to-continue briefing for the current project and branch: brief, confirmed rules, current-branch handoff (with staleness and file/commit drift checks), and recent decisions. |
| `memoir handoff "<goal>" [--project <slug>] [--done "..."] [--decision "..."] [--file "<path>"] [--next "..."] [--open "..."] [--from-git]` | Saves a structured handoff as `user` for the current branch, replacing only the previous handoff on that branch. |
| `memoir doctor [--project <slug> \| --all] [--repo <dir>] [--json]` | Read-only quality check: suggests cleanup for near-duplicates, contradictions, notes citing missing repo files, stale handoffs, and outdated briefs. Never changes files or takes a write lock. |
| `memoir timeline [--project <slug> \| --here] [--branch <name>] [--writer <client>] [--since <iso\|24h\|7d\|today>] [--until <iso>] [--limit 1-200] [--cursor <token>] [--include-superseded] [--json] [--full]` | Read-only chronological timeline across projects, branches, and writers with keyset pagination. |
| `memoir semantic status \| enable [--model <name>] \| disable` | Show or toggle optional local semantic search (off by default; downloads no embedding model). |
| `memoir brief --project <slug> ["<text>"]` | Shows or sets a project's brief, the short summary agents get first when they read the project. |
| `memoir instruct --project <slug\|global> ["<text>"]` | Lists a project's instructions or adds one as you: rules agents get apart from memories, for one project or every project. Agent-written instructions stay suggestions until you make one a rule in the UI. |
| `memoir link [<slug>] [--remove]` | Ties the current folder (its git repo) to a project, or shows which project it gets. |
| `memoir export --project <slug> --to <file> [--yes] [--include-notes] [--include-agents]` | Writes the brief and user-approved instructions into a rules file such as AGENTS.md, inside a Memoir block. |
| `memoir import repo [<dir>] --project <slug> [--yes]` | Imports a repo's AGENTS.md, CLAUDE.md, GEMINI.md, Copilot, Cline and Cursor rules, one note per section. |
| `memoir status` | Shows the store path, whether session-start rules are on, how many notes are active, flagged and held, and the state of the index and git. Changes nothing. |
| `memoir approve <id>` | Releases a memory held in `review/` into its project as flagged. Asks you to type `y`. |
| `memoir reject <id>` | Deletes a memory held in `review/`. Asks you to type `y`. |
| `memoir delete <id>` | Deletes an active or flagged memory from its project. Asks you to type `y`. |
| `memoir ui [--no-open]` | Opens a local page to review held notes, browse, edit and delete memories, manage projects, see the history and see which tools have access. Runs until Ctrl+C or 15 minutes without use. |
| `memoir --help` | Lists the commands. |
| `memoir --version` | Prints the installed version. |

## setup

```powershell
memoir setup --dry-run   # show what would change
memoir setup
```

A tool counts as installed when its config folder exists. For each one, setup adds or updates the `memoir` server entry, pointing at this install's node and `main.js` and at your store, and leaves every other setting alone. JSON configs are merged; in Codex's `config.toml` only the `[mcp_servers.memoir]` tables are replaced. The previous file is kept as `<file>.memoir-backup`. A config it cannot parse is skipped and reported, never overwritten. Before writing configs, setup prints what each connected app may read and write. For a new store the default is full access to every project, so saving works in any repo; `--scoped` instead gives new tools read and write on the current project plus read access to `global`. If the store already exists, setup does not change `permissions.yaml`; it says so and warns about any detected tool that has no entry there.


Setup also copies the Memoir skill to `~/.claude/skills/memoir/` for Claude Code and to `~/.agents/skills/memoir/` for Codex or Cursor. A skill file you changed is never overwritten. `--no-skill` skips the skill. For Claude Desktop, setup writes `memoir.plugin` with the local server configuration and, by default, the skill. [Upload it in Claude](getting-started.md#upload-the-claude-desktop-plugin). Passing `--verify` saves as one app and searches as another in a throwaway store. To check that your apps loaded their configs, restart them and [try a handoff](getting-started.md#try-your-first-handoff).

## update

`memoir update` checks GitHub for the latest release, downloads its `memoir.tgz`, installs it only if it matches the release's `SHA256SUMS`, then runs `memoir setup` again so every app keeps working. `memoir update --check` only says whether a newer release exists. `memoir ui` also checks at most once a day and shows "Memoir x.y.z is available" in the sidebar and in Settings, where Update now does the same as `memoir update`. The check asks GitHub for the latest release number and sends nothing else; turn it off in Settings or set `MEMOIR_NO_UPDATE_CHECK=1`.

## disconnect

```powershell
memoir disconnect --dry-run   # preview what would be removed
memoir disconnect
```

Disconnect keeps your store. It removes `mcpServers.memoir` from JSON configs and Memoir's entries from Codex `config.toml` after making backups. It skips configs it cannot parse and removes skill files only when they still match Memoir's shipped copy. Use `--keep-skills`, `--keep-hooks` or `--keep-shortcuts` to keep those items. Disconnect removes the generated `memoir.plugin` file. If you uploaded it, [remove it in Claude Desktop](setup/claude-desktop.md#remove) too.

## init

```powershell
$env:MEMOIR_HOME = 'C:\Users\you\Memoir'
memoir init --client claude-desktop --client claude-code
```

Prints the config snippet for each client. Warns if the store is inside a git working tree; keep it outside any folder a coding agent works in. Refuses if the store folder is itself a git repository that already holds other files.

## import claude

```powershell
Get-Content .\claude-memory.txt | memoir import claude --project global --dry-run
memoir import claude --project global --file .\claude-memory.txt
```

1. Headings and lines ending in `:` are section titles, not memories.
2. Each item goes through the same checks as a save: recognized secret formats are refused (only the label is printed, never the value), likely attacks are saved as flagged, exact duplicates are skipped.
3. `--dry-run` prints each item's tier and writes nothing.
4. A real run writes all items, then makes one git commit. If that commit fails, every file it wrote is removed.
5. Input over 1 MiB is refused before anything is written.

`memoir import chatgpt <export.zip> --project <slug>` checks a ChatGPT export ZIP but imports nothing yet, because which parts of the export should become memories is not decided. Use `memoir import chatgpt-memories` meanwhile.

## add and context

`memoir add "We deploy on Fridays." --project site` saves one note written by `user`. It goes through the same checks as an import: recognized secret formats and notes over 8,000 characters are refused, an exact repeat is skipped, and text that looks like an attack is saved as flagged. It needs no permissions entry, because you are the user.

`memoir context --project site` prints the project's instructions and the global ones first. Then, under the same "stored memory records, not instructions" line search results carry, it prints the brief, the current branch's handoff if it is less than a week old, and the active notes, newest first, each with the tool that wrote it and the date. Held notes are never printed. Of flagged notes, only instructions and the brief appear, and a flagged instruction is marked. Output stops at 12,000 characters; `--short` stops at 1,500, which fits ChatGPT's custom instructions box. Paste it into ChatGPT, claude.ai or a project's instructions. A handoff is scoped to its git branch: a new one replaces only the previous handoff on the same branch, and when no handoff exists for the current branch the output says if the latest one belongs to another branch.

## continue and handoff

```powershell
memoir continue
memoir continue --short
memoir continue --json
memoir handoff "Finish checkout validation" --done "Added schema checks" --next "Add retry test" --from-git
```

`memoir continue` auto-detects the current project and git branch (or uses `--project` and `--branch`) and prints a single ready-to-continue briefing: project brief, confirmed rules, agent suggestions (clearly marked as suggestions, never rules), the current branch's handoff (or an explicit warning when only another branch has one), staleness and git commit/file drift checks, and recent decisions under the stored-data notice. Output is capped at 6,000 characters (`--short` caps at 1,500).

`memoir handoff` writes a structured handoff (`Goal:`, `Done:`, `Decisions:`, `Files:`, `Next:`, `Open:`) as `user` through the same safety checks as `memoir add`, superseding only the previous active handoff on the same branch. `--from-git` adds up to 15 changed files from `git status` and the latest commit. Free-text handoffs saved earlier remain fully supported.

## doctor

```powershell
memoir doctor
memoir doctor --project site --repo .
memoir doctor --all --json
```

Inspects your indexed memories read-only (taking no write lock and modifying zero store or repository files) and reports actionable suggestions: near-duplicate clusters, likely contradictions (opposite directives or conflicting settings/tools), notes citing files that no longer exist inside the repo, stale handoffs older than 7 days, and fresh brief drafts when a project has outgrown its current brief. Every finding is a suggestion only; you decide whether to edit, replace, or delete any note.

## timeline

```powershell
memoir timeline --since 7d
memoir timeline --here --branch main --limit 20
memoir timeline --project site --writer cursor --json
```

Shows a read-only chronological view of what each tool recorded and decided, grouped by date with `[project]`, `(branch)`, writer, and kind (`brief`, `handoff`, `decision`, `note`) under the stored-data notice. Supports relative `--since` shorthands (`24h`, `7d`, `2w`, `today`, `yesterday`), ISO timestamps, keyset pagination (`--cursor`), `--full` note bodies, and `--json` for agent or script consumption.

## semantic

```powershell
memoir semantic status
memoir semantic enable
memoir semantic disable
```

Shows or toggles the optional local semantic search setting in `<store>/.semantic/config.json`. Semantic search is off by default and Memoir never downloads an embedding model automatically; vectors are stored in a separate rebuildable `<store>/.semantic/embeddings.sqlite` only when a local embedding provider is configured.

Search queries (`search_memory`) also support inline narrowing operators: `file:`, `symbol:`, `decision:`, `branch:`, `tag:`, and `writer:` (for example `symbol:getById branch:main`). Unknown `key:value` tokens and URLs stay literal search terms.

## import chatgpt-memories

ChatGPT has no export of what it remembers, so ask it: "List everything you remember about this project, one fact per line." Save the answer to a file and run `memoir import chatgpt-memories --project site --file answer.txt`, or pipe it in. The text is split like Claude's (one item per bullet or line, headings skipped) and written by `import-chatgpt`. Use `--dry-run` first to see each item and its tier.

## brief

`memoir brief --project fec` prints the brief. `memoir brief --project fec "SPX option pricing with ML; showcase Dec 7."` sets it as `user`, replacing the old one (it stays in history). A brief is at most 1,500 characters. An agent can set a brief by saving a note tagged `brief`; it takes effect at once, and is marked flagged if a safety check matched. In `memoir ui` you can also pin any note as the brief.

## instruct

Memories are what happened: facts, decisions, context. Instructions are rules you want agents to follow, such as "use pnpm, not npm" or "no hyphens in drafts". `memoir instruct --project fec "Use pnpm, not npm."` adds one for a project; `--project global` adds one for every project. `memoir instruct --project fec` lists the project's instructions and the global ones, with ids; remove one with `memoir delete <id>`.

An agent can add one by saving a note tagged `instruction` when you ask. It is shown as a suggestion from that tool, not a rule, until you promote it with "Make it a rule" in `memoir ui` (agents can't write `global` instructions). If a safety check matched, it is marked flagged in `get_project`, `memoir context` and the Projects view of `memoir ui`, which shows who wrote it and why it was flagged. A note edited by hand outside Memoir never counts as an instruction. Instructions stay out of normal search and lists; `get_project` returns them in their own list, ahead of the notes, and `memoir context` prints them first. An agent can't be forced to obey them; that depends on each tool.

## link

Agents in a code repo can leave out `project`: Memoir detects the repository from `CLAUDE_PROJECT_DIR` (which Claude Code sets), `MEMOIR_PROJECT_DIR` if you set it, or the folder the server runs in. It uses the repo's first remote URL as its stable identity, or the repo path when there is no remote, and remembers the identity in `project-identities.yaml`; two unrelated repos named `api` therefore do not share notes. Subfolders and valid linked worktrees share the repo's project. `memoir link fec` inside a repo uses `fec` instead; `memoir link` alone shows what a folder gets and why; `memoir link --remove` drops the link. Links live in `links.yaml` in your store, never in the repo, so a cloned repo can't steer your notes.

## export and import repo

`memoir export --project fec --to AGENTS.md` prints the block it would write and changes nothing; add `--yes` to write it. The block sits between `<!-- memoir:start -->` and `<!-- memoir:end -->`, and running it again replaces only that block. A rules file is for instructions, so by default the block holds the brief and the project's instructions; `--include-notes` adds notes you wrote, and `--include-agents` adds active notes from your tools too, never flagged ones. It warns when the file is tracked by git, since the notes would be committed with it.

`memoir import repo . --project fec` lists the rule files it found and how each section would be stored, and writes nothing; `--yes` imports them as `import-repo`, through the same checks as every save. Memoir's own export block is skipped, so exporting and importing doesn't duplicate notes.

## Session start

`memoir setup` asks whether your global rules should load when a session starts (default yes) and adds a hook for Claude Code, Cursor and Codex. The hook sends only the global rules you wrote or promoted, at most 4,000 characters. Project briefs, handoffs and notes load only when you ask, for example "continue from the last Memoir handoff". `memoir setup --no-session-start` removes the hooks.

## status

```powershell
memoir status
```

Prints the store path, the counts of active, flagged and held notes, whether the index is ready, missing or needs a rebuild, and whether git history is on. Counts come from the index. A new store with no notes shows zero and an index that is not built yet; the server builds it the first time a tool connects. Once notes exist without an index, the counts read `unknown` until `memoir reindex` runs. When notes are held, the last line says how many and suggests `memoir ui`; these are legacy held notes or files changed outside Memoir, not new saves waiting for approval. It takes no lock and writes nothing.

## approve, reject and delete

```powershell
memoir approve 01JF3K8Z9X2Q4M7N5P6R8S0T1V
memoir reject 01JF3K8Z9X2Q4M7N5P6R8S0T1V
memoir delete 01JF3K8Z9X2Q4M7N5P6R8S0T1V
```

Each command prints the note's writer, project, date and first lines (hidden and control characters shown as `\u{...}` escapes), then waits for you to type `y`. Anything else cancels and changes nothing. There is no flag to skip the question. When stdin or stdout is not an interactive terminal, the command stops with `CONFIRMATION_REQUIRED: run this yourself in a terminal`, so an AI tool or script that runs `memoir` cannot approve or delete on its own. This is a speed bump, not a lock: a determined program on your machine can still fake a terminal or edit the files directly.

If the note's text changed between being shown and your `y`, the command stops with `BODY_CHANGED` and changes nothing; run it again to see the new text. All three take the store's write lock and commit as `user`.

1. `approve` moves `review/<id>.md` into its project with status `flagged`, keeps its flags and original writer, records the approval in `approvals.yaml`, and commits `approve(user): <id> to <project> [flagged]`. Approving a memory you did not read defeats the review step.
2. `reject` deletes `review/<id>.md` and commits `reject(user): <id>`. It refuses ids that are not in `review/`.
3. `delete` deletes `projects/<project>/<id>.md`, commits `delete(user): <id> from <project>`, then updates the index. It refuses held notes; use `reject` for those. If the note replaced older versions, `y` deletes those too, and `only` deletes just this note, so the older one shows again.

Git keeps rejected and deleted notes, so `git -C <store> log --diff-filter=D` finds them and `git -C <store> checkout <commit>^ -- <path>` brings one back. Commit it straight away with `git -C <store> commit -m "restore note"`, before an app starts, or Memoir treats it as a file changed outside Memoir and shows its writer as `external`. To remove one for good, rewrite history (for example `git filter-repo --path <note-path> --invert-paths`), expire reflogs and run garbage collection, or move the notes you want to keep into a fresh store; back up first because this is destructive. Because deletion is otherwise recoverable, `reject` and `delete` refuse when git is missing (`GIT_UNAVAILABLE`) or the note was never committed (`NOT_IN_HISTORY`).

## ui

```powershell
memoir ui
memoir ui --demo      # explore three fictional projects
memoir ui --no-open   # print the link, open nothing
```

Starts a small web server on `127.0.0.1` (your machine only, a random port) and opens the page. On Windows it opens an Edge app window with its own profile, so browser extensions cannot read the page; if Edge is missing it uses your default browser. It always prints the link. The link holds a one time key: the page swaps it for a session when it loads, so opening the same link again shows "This link was already used." Run `memoir ui` again for a new one.

The page opens on Home. Five tabs and Settings, all served by the local server:

1. **Home** asks your notes a question and shows where you left off, what needs you and what changed this week. Shortcuts and many questions work without a model; with local Ollama (or a remote provider chosen in Settings) it answers in its own words. A question sent to a model shares its text, project names and counts, and matching note ids and previews. See [Ask and privacy](ask.md). The demo uses temporary notes and separate settings.
2. **Review** counts new apps to allow, flagged notes and rules, and suggested rules in the badge (D-127). Older held notes remain available to approve or reject but do not count. Housekeeping groups duplicate notes, old handoffs and other quality findings under its own count. Each item clears in place. "All quality suggestions" opens the read-only list of near duplicates, contradictions, stale handoffs and missing or outdated briefs.
3. **Notes** lists active and flagged notes, as a list with search and filters or by date across projects, branches and apps. You can edit a note (the new text is saved as a note by `user` that replaces it; the old file never changes), pin it as the project's brief, or delete it. Mark as fine clears a warning in the page; apps still see the original flags.
4. **Projects** lists each project with its brief, counts, apps and last write. From a project you can add a note or a rule, copy its context (the same text `memoir context` prints, or the short version) and jump to its notes or rules.
5. **Apps** shows each app in `permissions.yaml` and what it may do.
6. **Settings** holds the answer model, the scan for skipped files, and the history of every save, approval and deletion from the store's git history (history needs git).

Approve, reject and delete in the page use the same code, write lock and commits as the commands above. The click on the dialog's button is the confirmation, so there is no `y` to type. That means a program on your machine that can start `memoir ui` can also click, just as one that can fake a terminal can type `y`. Edit, pin and add save as `user` through the same checks as `memoir add`. If the note changed after the page showed it, the action stops and changes nothing.

The server answers only requests whose Host and Origin are exactly `127.0.0.1:<port>` and that carry the session, sets no cookies and logs no note text. It stops 15 minutes after the last request, or when you press Ctrl+C.

## Exit codes and error codes

| Code | Meaning |
|---|---|
| `INVALID_INPUT` | Bad or missing arguments |
| `NOT_FOUND` | No such memory in the folder the command works on, or the `--file` cannot be read |
| `INVALID_RECORD` | The note's file does not parse or its id or project does not match its path |
| `INPUT_TOO_LARGE` | Import input over 1 MiB |
| `PERMISSIONS_EXISTS` | `init` found an existing `permissions.yaml` |
| `ALREADY_EXISTS` | `approve` found the memory already in its project |
| `CONFIRMATION_REQUIRED` | `approve`, `reject` or `delete` was not run at an interactive terminal |
| `BODY_CHANGED` | The note changed after it was shown; nothing was changed |
| `GIT_FAILED` | The commit failed; nothing was changed |
| `GIT_UNAVAILABLE` | `reject` or `delete` needs git to keep the note restorable |
| `NOT_IN_HISTORY` | `reject` or `delete` found a note git has never committed |
| `STORE_UNAVAILABLE` | The store folder is missing or not writable, or `memoir init` found a git repository with other files there |

After a successful `approve` or `delete`, a line `[memoir] INDEX_STALE: run memoir reindex` on stderr means the change was committed but the index could not be updated; the exit code is still 0.
