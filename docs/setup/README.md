# Setup

Memoir runs on your machine. Each AI tool starts it as an MCP server and they all share one store, a folder of markdown files. These steps build it from source; once it is on npm, steps 1 and 2 go away.

Windows is shown first. On macOS or Linux, use the same commands with `/` paths.

## 1. Requirements

1. Node 22.13 or newer: `node --version`
2. pnpm: `pnpm --version` (install with `npm install -g pnpm` if it is missing)
3. Git. Memoir works without it, but then saves have no history.

## 2. Build

Pick a folder for the code that has no spaces in its path.

```powershell
New-Item -ItemType Directory -Force -Path "$HOME\code" | Out-Null
Set-Location "$HOME\code"
git clone https://github.com/hunar2006/Memoir.git
Set-Location .\Memoir
pnpm install --frozen-lockfile
pnpm build
```

## 3. Create the store

The store is where your memories live. **Keep it outside every folder an AI coding tool works in**, such as a repo you open in Claude Code, Cursor or Codex. A tool that can edit files there can bypass Memoir's checks by writing memory files directly.

Name every tool you will connect with `--client`. The ids below are the usual ones; any lowercase id works.

```powershell
$env:MEMOIR_HOME = "$HOME\MemoirStore"
node .\dist\cli\main.js init --client claude-desktop --client claude-code --client cursor --client codex
```

`init` creates the folder, a `permissions.yaml` that gives those tools full access and denies everything else, and a git repo. It then prints a ready config block for each tool, with the path to this build and your store already filled in. Keep that output open for step 4.

If you leave `MEMOIR_HOME` unset, the store is `Memoir` in your home folder. That clashes with a clone at `$HOME\Memoir`, so setting it is safer.

## 4. Connect each tool

Paste the block `init` printed for each tool into that tool's config, then restart the tool.

| Tool | Guide |
|---|---|
| Claude Desktop | [claude-desktop.md](claude-desktop.md) |
| Claude Code | [claude-code.md](claude-code.md) |
| Cursor | [cursor.md](cursor.md) |
| Codex | [codex.md](codex.md) |

Every tool must use the same `MEMOIR_HOME`, or they will not share memory. `MEMOIR_CLIENT` must match a name in `permissions.yaml`.

## 5. Check it works

In one tool, ask: "Save a memory in project global: the test note is about an amber notebook." In another tool, ask: "Search memory for amber notebook." The second tool should find the note and show which tool wrote it.

To see what each save did, look in the store: notes are files under `projects\<project>\`, and `git log` in the store shows one commit per save.

## Controlling access

Edit `permissions.yaml` in the store to narrow what each tool can do. Changes apply on the next tool call, no restart needed.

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

## Notes held for review

A note that looks like an attack on the AI is saved to the store's `review` folder, where no tool can read it. Look at it there. To release it, run `node .\dist\cli\main.js approve <id>`; to reject it, delete the file. See [docs/cli.md](../cli.md).

## Importing

```powershell
node .\dist\cli\main.js import claude --file .\claude-memory.txt --project global --dry-run
```

`--dry-run` shows what each item would become without writing anything. Drop it to import. ChatGPT export import is not finished yet.

## Telling your AI when to use memory

Memoir's tool descriptions only say what each tool does. If you want an AI to save and search on its own, give it instructions such as [skill/memoir-instructions.md](../../skill/memoir-instructions.md), edited to your taste, in that tool's own instructions or rules file.

## If something goes wrong

| Error | Cause and fix |
|---|---|
| `CLIENT_UNIDENTIFIED` | `MEMOIR_CLIENT` is missing or invalid in the tool's config. |
| `PERMISSION_DENIED` or empty results | The tool's id is not in `permissions.yaml`, or lacks read, write or the project. |
| `SECRET_DETECTED` | The note contains something that looks like a key or password, so it was not saved. Remove the secret and save again. |
| `STORE_UNAVAILABLE` | `MEMOIR_HOME` points to a missing or unwritable folder. Run `init` first, and check backslashes are doubled in JSON. |
| Tool not listed at all | The config path or JSON is wrong. Check the tool's MCP log, then fix and restart. |

On Windows, if a tool cannot start the server with `npx` after the npm release, use `"command": "cmd"` and put `"/c", "npx"` at the start of `args`.

## Checked so far

The full flow above (build, `init`, a client started from the printed block, save and search) is tested on Linux, and CI runs every test on Windows. Each client's menu names and config paths come from that client's docs, read 2026-12-03; they have not all been checked on a real Windows machine yet (P5-04), so a menu may be labeled differently in your version.
