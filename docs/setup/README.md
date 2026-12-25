# Setup

Memoir runs on your machine. Each AI tool starts it as an MCP server and they all share one store, a folder of markdown files.

Memoir stores your notes on this computer. When a connected app reads a note, that app may send it to its model provider.

[Getting started](../getting-started.md) walks through setup, your first handoff and updates.

## 1. Requirements

1. Node 22.13 or newer: `node --version`
2. Git is optional. Memoir saves without it, but then saves have no history.

## 2. Install

Updating from 0.4.4 or older, or from 0.4.5 on macOS or Linux? Run the installer below once instead of `memoir update`. Before 0.4.5 the updater did not check the package, and in 0.4.5 `memoir update` stops on macOS and Linux. After that, updates work from the page or with `memoir update`.

```powershell
irm https://github.com/hunar2006/Memoir/releases/download/v0.5.2/install.ps1 | iex
```

On macOS or Linux: `curl -fsSL https://github.com/hunar2006/Memoir/releases/download/v0.5.2/install.sh | sh`. The installer downloads `memoir.tgz` from the same release, checks it against the release's `SHA256SUMS`, installs nothing if they differ, then puts a `memoir` command on your PATH and runs `memoir setup`. To update later, run `memoir update`, which checks the package the same way.

## 3. Connect your tools

```powershell
memoir setup --dry-run
memoir setup
```

The dry run shows what would change, including what each app may read and write. Setup names the apps it found and asks before writing anything. Press Enter to connect them all, C to choose per app, or Q to cancel.

1. For a new store, setup creates a `Memoir` folder in your home directory. Each app you selected can read and save notes in all projects by default. Use `memoir setup --scoped` to limit access to the current project plus reading `global`, or edit `permissions.yaml` later. Set `MEMOIR_HOME` first to put the store elsewhere.
2. For an existing store, setup keeps its permissions. Open Memoir's Review page and click Allow to grant access to a newly configured app.
3. Setup adds Memoir to the selected apps' configs, keeps your other settings, and saves each previous file as `<file>.memoir-backup`.
4. On Windows, setup adds a Memoir icon to the Start menu and desktop. Click it to open Memoir's page in your browser.

Use `memoir setup --yes` for unattended setup. For downloaded installers, use `.\install.ps1 -Yes` on Windows or `sh install.sh --yes` on macOS and Linux. With no terminal for consent and no explicit opt-in, the installers install the package and print how to run setup.

**Keep the store outside every folder an AI coding tool works in**, such as a repo you open in Claude Code, Grok Build or Codex. A tool that can edit files there can bypass Memoir's checks by writing memory files directly.

## Session-start rules

Setup shows whether global rules will load when a session starts. Use `memoir setup --no-session-start` to turn this off or `memoir setup --hooks` to turn it back on. Setup remembers that choice. Claude Code, Grok Build and Codex support the hook. The loaded block holds only global rules you wrote or promoted. Ask an app directly for project briefs, handoffs and notes, for example "continue from the last handoff".

## 4. Restart

Fully quit and reopen each tool `setup` listed. Each client's page says how to check it loaded:

| Tool | Guide |
|---|---|
| Claude Desktop | [claude-desktop.md](claude-desktop.md) |
| Claude Code | [claude-code.md](claude-code.md) |
| Grok Build | [cursor.md](cursor.md) |
| Codex and the ChatGPT desktop app | [codex.md](codex.md) |
| Antigravity | Config: `~/.gemini/config/mcp_config.json` (Windows: `%USERPROFILE%\.gemini\config\mcp_config.json`). Check that `memoir` is in its MCP server list. |
| T3 Code | [t3-code.md](t3-code.md) |
| Anything else, or a tool that does not see Memoir | [other-apps.md](other-apps.md) |

## 5. Check it works

Open a real repo in one tool and ask: "Save this to Memoir: we use SQLite for the local cache because it must work offline." Open the same repo in another tool and ask: "Search Memoir in this project for why we chose SQLite." The second tool should find the note and say which tool wrote it. This works with full or scoped access, because the note goes to the repo's project.

To see what each save did, look in the store: notes are files under `projects\<project>\`, and `git log` in the store shows one commit per save.

## Controlling access

Edit `permissions.yaml` in the store to narrow what each tool can do. `projects` controls reading; add `write_projects` when writing should be narrower. Setup never changes an existing permissions file. Changes apply on the next tool call, no restart needed.

```yaml
version: 1
defaults:
  read: false
  write: false
  projects: []
clients:
  claude-code:
    read: true
    write: true
    projects: ["*"]
  cursor:
    read: true
    write: false
    projects: [memoir, global]
```

## Flagged notes

A note that looks like an attack on the AI is still saved, but marked flagged wherever it appears, including instructions. Nothing waits for your approval. Run `memoir ui` to see what is flagged and why. Only a note edited by hand outside Memoir that turns into a likely attack is held in the `review` folder; `memoir status` says if any are waiting. See [docs/cli.md](../cli.md).

## Importing

```powershell
memoir import claude --file .\claude-memory.txt --project global --dry-run
```

`--dry-run` shows what each item would become without writing anything. Drop it to import. ChatGPT export import is not finished yet.

## Telling your AI when to use memory

Memoir acts only when you ask, for example "use Memoir and check the fec project". `memoir setup` installs a Memoir skill that explains this to Claude Code, Codex and Grok Build. For Claude Desktop, [upload the plugin](../getting-started.md#upload-the-claude-desktop-plugin), which includes the skill and the local server configuration.

## Other ways

**Another MCP tool, or a web chat app.** See [other-apps.md](other-apps.md): adding a tool by hand, pasting your context into apps that run online, and fixes when a tool does not see Memoir.

**From source.** Clone the repo, run `pnpm install --frozen-lockfile` and `pnpm build`, then use `node dist/cli/main.js setup`. The configs point at your clone, so keep it where it is.

## Uninstall

See [Disconnect or uninstall](../getting-started.md#disconnect-or-uninstall) for the commands, Claude Desktop plugin removal and optional store deletion. To remove an app you added by hand, delete the `memoir` entry from its MCP config.

## If something goes wrong

| Error | Cause and fix |
|---|---|
| `CLIENT_UNIDENTIFIED` | `MEMOIR_CLIENT` is missing or invalid in the tool's config. |
| `PERMISSION_DENIED` or empty results | The tool's id is not in `permissions.yaml`, or lacks read, write or the project. |
| `SECRET_DETECTED` | The note contains something that looks like a key or password, so it was not saved. Remove the secret and save again. |
| `STORE_UNAVAILABLE` | The store folder is missing or unwritable. Run `memoir setup` again. |
| Tool not listed at all | Restart it fully. If setup skipped its config, use the printed entry to add Memoir in the app's config editor. Setup leaves files alone when it cannot safely preserve the existing settings. |


## Checked so far

`memoir setup` and both connected tools are tested on Linux from the packed release, and CI runs every test on Windows. Config paths come from each client's docs, read 2026-12-03, and have not all been checked on a real Windows machine yet.
