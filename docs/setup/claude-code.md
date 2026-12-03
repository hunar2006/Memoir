# Claude Code

Status: local build draft (P1-05). Checked against [Connect Claude Code to tools via MCP](https://code.claude.com/docs/en/mcp) and [Set up Claude Code](https://code.claude.com/docs/en/setup) on 2026-12-03. The package is not on npm yet; the npm form at the end is for after P6-03.

The local launch details depend on P1-04 landing as described: after `pnpm install --frozen-lockfile` and `pnpm build`, the entry file is `dist\cli\main.js` inside the clone. Running it with no arguments or with `serve` starts the stdio server. P1-04 was not merged when this guide was written.

Phase 1 has no permissions layer and no safety layer. Use a throwaway store with made up notes only. `memoir init` and permissions are phase 2 (D-31). The server never creates the store folder.

## 1. Prerequisites

1. Node 22.13 or newer. Check with:

   ```powershell
   node --version
   ```

2. pnpm. Check with:

   ```powershell
   pnpm --version
   ```

3. Git, optional for Memoir itself but needed for the clone command below. On Windows that means Git for Windows. Without Git, saves still work but have no history (D-28, phase 4).

## 2. Clone and build

The example checkout is `C:\Users\you\code\Memoir`. Replace `you` with your Windows user name, or use another absolute path. Do not put the throwaway store inside the checkout. Use a checkout path without spaces for this Phase 1 check; quoting behavior in the client command is not verified. If your user name has spaces, choose a different checkout folder without spaces.

1. Create the source folder and clone the repository:

   ```powershell
   New-Item -ItemType Directory -Force -Path 'C:\Users\you\code'
   Set-Location -LiteralPath 'C:\Users\you\code'
   git clone https://github.com/hunar2006/Memoir.git
   Set-Location -LiteralPath '.\Memoir'
   ```

2. Install the locked dependencies:

   ```powershell
   pnpm install --frozen-lockfile
   ```

   For the P1-06 verification run, an agent needs the owner's OK before running this install (AGENTS.md section 8).

3. Build the server. `pnpm build` runs `tsc -p tsconfig.build.json`:

   ```powershell
   pnpm build
   ```

4. Check that the P1-04 entry file exists:

   ```powershell
   Test-Path -LiteralPath '.\dist\cli\main.js'
   ```

   The expected answer is `True`. If it is not there, the build did not produce the P1-04 entry file and the rest of this guide will not work.

## 3. Create the throwaway store

1. Choose a throwaway folder that does not exist yet. If creation fails because it already exists, choose a different path. Use the actual path in both client configs and in the cleanup command. Delete only the folder you created for this test.
2. Create the folder by hand:

   ```powershell
   New-Item -ItemType Directory -Path 'C:\Users\you\MemoirTestStore'
   ```

3. Use `C:\Users\you\MemoirTestStore` only for made up notes, and use the same folder in Claude Desktop and Claude Code so they share one memory. For the Phase 1 Claude Code command, choose a store path without spaces; quoting behavior in the client command is not verified. If your user name has spaces, choose a different throwaway folder without spaces.

> **Keep `MEMOIR_HOME` outside any folder a coding agent works in**, such as a repo you open in Claude Code, Cursor or Codex. An agent that can edit files there can write memory files directly instead of going through `save_memory`. Phase 2 adds safety checks for files written outside the server and records their writer as `external` (SPEC 3 item 7, D-29, P2-08).

Do not rely on the default store for this local build. When `MEMOIR_HOME` is unset, the default is `C:\Users\you\Memoir` (D-23). If you clone this repository into your home folder with its default folder name, the checkout is also `C:\Users\you\Memoir`, the same path. The owner's checkout at `C:\Users\hunar\Memoir` has that same collision. Setting `MEMOIR_HOME` explicitly keeps memory files out of the clone.

## 4. Add the server

Use `user` scope so every project shares one memory. The command is the same in PowerShell and cmd:

```powershell
claude mcp add --scope user --env MEMOIR_CLIENT=claude-code "MEMOIR_HOME=C:\Users\you\MemoirTestStore" --transport stdio memoir -- node "C:\Users\you\code\Memoir\dist\cli\main.js"
```

1. Replace the example checkout path with the absolute path of your own clone.
2. Keep `MEMOIR_HOME` the same in both clients.
3. The command after `--` is `node` with one argument: the full path of `dist\cli\main.js`.

The config scopes already established for Claude Code are:

| Scope | Stored in | Used by |
|---|---|---|
| `local` (default) | `~/.claude.json`, under the current project's path | you, in this project |
| `project` | `.mcp.json` at the project root | everyone with the repo; Claude Code asks before using it |
| `user` | `~/.claude.json`, top level `mcpServers` | you, in every project |

On Windows `~/.claude.json` is `%USERPROFILE%\.claude.json`.

## 5. Restart and check the tools

1. Restart Claude Code after changing the user config. Whether reloading without a full restart picks up the change is not verified.
2. Check the MCP or tool listing exposed by your installation for `memoir`. Confirm these four tools appear:

   1. `save_memory`
   2. `search_memory`
   3. `get_project`
   4. `list_memories`

   The existing stub leaves `claude mcp list` and the `/mcp` command unverified. If either is available during the manual check, record whether it shows the server, but do not treat it as verified here.

## 6. First test with made up notes

1. Have the client call `save_memory` with these arguments:

   ```json
   {
     "content": "The shared Memoir test note is about an amber notebook.",
     "project": "global",
     "tags": ["local-test"]
   }
   ```

2. Have the client call `search_memory` with these arguments:

   ```json
   {
     "query": "amber notebook",
     "project": "global"
   }
   ```

3. Confirm the search finds the note and shows writer `claude-code`.

## 7. Cross client check

1. Follow [claude-desktop.md](claude-desktop.md) with the same `MEMOIR_HOME` value and run its first test.
2. From Claude Desktop, search for `amber notebook` in project `global`. Confirm the result shows writer `claude-code`.
3. From Claude Code, search for `blue pencils` in project `global`. Confirm the result shows writer `claude-desktop`.
4. If either note is missing, save it with the first test arguments in that client's guide and repeat the search.

## 8. Two Phase 1 errors

1. `CLIENT_UNIDENTIFIED` means `MEMOIR_CLIENT` is missing or invalid. The server still starts, but every tool call returns this error. Correct the `MEMOIR_CLIENT` value in the config entry to exactly `claude-code`, then restart the client.
2. `STORE_UNAVAILABLE` means the store folder is missing or not writable. Create `C:\Users\you\MemoirTestStore` by hand, check that `MEMOIR_HOME` points to that absolute path, and check that your Windows user can write to it. Restart the client after fixing the config or folder. The server never creates the store folder.

## 9. Remove the test setup

1. Open `%USERPROFILE%\.claude.json`.
2. Remove only the `memoir` entry under the top level `mcpServers` object. Keep every other entry unchanged.
3. Restart Claude Code.
4. After both clients no longer use the throwaway store, check the path carefully and delete it:

   ```powershell
   Remove-Item -LiteralPath 'C:\Users\you\MemoirTestStore' -Recurse -Force
   ```

## npm form after P6-03

Do not use this form before the package is published in P6-03. After P6-03, the npm command is the same in PowerShell and cmd:

```powershell
claude mcp add --scope user --env MEMOIR_CLIENT=claude-code "MEMOIR_HOME=C:\Users\you\Memoir" --transport stdio memoir -- npx -y @hunar2006/memoir
```

The quotes keep a path that contains spaces in one piece. To use the default store, remove only the `"MEMOIR_HOME=..."` value and keep `--env MEMOIR_CLIENT=claude-code`. Keep the store outside any folder a coding agent works in, which for Claude Code means outside every repo you open in it ([why](README.md#where-to-keep-the-store)).

A project scoped `.mcp.json` looks like this:

```json
{
  "mcpServers": {
    "memoir": {
      "command": "npx",
      "args": ["-y", "@hunar2006/memoir"],
      "env": { "MEMOIR_CLIENT": "claude-code" }
    }
  }
}
```

`.mcp.json` supports `${VAR}` and `${VAR:-default}` in values. Never point `MEMOIR_HOME` at a folder inside that repo.

If the npm server fails to start on Windows, add it with `-- cmd /c npx -y @hunar2006/memoir` instead ([README](README.md#windows-and-npx)).

## Not verified

1. Whether Claude Code needs `cmd /c` on Windows with the npm form after P6-03. Older guidance said it did; the pages read on 2026-12-03 did not confirm it.
2. `claude mcp list` and the `/mcp` command for checking the server's status (not reread today).
3. Whether the local build `node` command starts correctly on a real client, including the exact quoting behavior for paths with spaces.
4. Whether reloading without a full restart picks up a changed user config.
5. Unverified: how to load the optional memory instructions draft linked in [README](README.md#optional-instructions-draft); this guide covers MCP configuration only.
