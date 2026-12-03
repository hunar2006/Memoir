# Claude Desktop

Status: local build draft (P1-05). Checked against [Connect to local MCP servers](https://modelcontextprotocol.io/docs/develop/connect-local-servers) on 2026-12-03. The package is not on npm yet; the npm form at the end is for after P6-03.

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

The example checkout is `C:\Users\you\code\Memoir`. Replace `you` with your Windows user name, or use another absolute path. Do not put the throwaway store inside the checkout.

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

3. Use `C:\Users\you\MemoirTestStore` only for made up notes, and use the same folder in Claude Desktop and Claude Code so they share one memory.

> **Keep `MEMOIR_HOME` outside any folder a coding agent works in**, such as a repo you open in Claude Code, Cursor or Codex. An agent that can edit files there can write memory files directly instead of going through `save_memory`. Phase 2 adds safety checks for files written outside the server and records their writer as `external` (SPEC 3 item 7, D-29, P2-08).

Do not rely on the default store for this local build. When `MEMOIR_HOME` is unset, the default is `C:\Users\you\Memoir` (D-23). If you clone this repository into your home folder with its default folder name, the checkout is also `C:\Users\you\Memoir`, the same path. The owner's checkout at `C:\Users\hunar\Memoir` has that same collision. Setting `MEMOIR_HOME` explicitly keeps memory files out of the clone.

## 4. Add the client config

Open the config from Claude Desktop: Settings > Developer > Edit Config.

| OS | Path |
|---|---|
| Windows | `%APPDATA%\Claude\claude_desktop_config.json` |
| macOS | `~/Library/Application Support/Claude/claude_desktop_config.json` |

1. Add the `memoir` entry under `mcpServers`. If the file already has other entries, keep them and add only this one:

   ```json
   {
     "mcpServers": {
       "memoir": {
         "command": "node",
         "args": ["C:\\Users\\you\\code\\Memoir\\dist\\cli\\main.js"],
         "env": {
           "MEMOIR_CLIENT": "claude-desktop",
           "MEMOIR_HOME": "C:\\Users\\you\\MemoirTestStore"
         }
       }
     }
   }
   ```

2. Replace the example checkout path with the absolute path of your own clone. Keep `MEMOIR_HOME` the same in both clients.

3. Save the file.

## 5. Restart and check the tools

1. Quit Claude Desktop fully, not just close the window, and start it again.
2. Check the client's MCP or tool listing for `memoir`. Confirm these four tools appear:

   1. `save_memory`
   2. `search_memory`
   3. `get_project`
   4. `list_memories`

   The exact label or menu path for that listing is not verified yet.

3. If the server does not appear, check the logs:

   | OS | Folder |
   |---|---|
   | Windows | `%APPDATA%\Claude\logs` (`mcp.log`, `mcp-server-memoir.log`) |
   | macOS | `~/Library/Logs/Claude` |

## 6. First test with made up notes

1. Have the client call `save_memory` with these arguments:

   ```json
   {
     "content": "The local Memoir test note is about blue pencils.",
     "project": "global",
     "tags": ["local-test"]
   }
   ```

2. Have the client call `search_memory` with these arguments:

   ```json
   {
     "query": "blue pencils",
     "project": "global"
   }
   ```

3. Confirm the search finds the note and shows writer `claude-desktop`.

## 7. Cross client check

1. Follow [claude-code.md](claude-code.md) with the same `MEMOIR_HOME` value and run its first test.
2. From Claude Code, search for `blue pencils` in project `global`. Confirm the result shows writer `claude-desktop`.
3. From Claude Desktop, search for `amber notebook` in project `global`. Confirm the result shows writer `claude-code`.
4. If either note is missing, save it with the first test arguments in that client's guide and repeat the search.

## 8. Two Phase 1 errors

1. `CLIENT_UNIDENTIFIED` means `MEMOIR_CLIENT` is missing or invalid. The server still starts, but every tool call returns this error. Fix the config so the value is exactly `claude-desktop`, save the file, and restart the client.
2. `STORE_UNAVAILABLE` means the store folder is missing or not writable. Create `C:\Users\you\MemoirTestStore` by hand, check that the JSON path uses doubled backslashes, check that `MEMOIR_HOME` points to that folder, and check that your Windows user can write to it. Restart the client after fixing the config or folder. The server never creates the store folder.

## 9. Remove the test setup

1. Open the config, remove only the `memoir` entry, and save the file.
2. Quit Claude Desktop fully and start it again.
3. After both clients no longer use the throwaway store, check the path carefully and delete it:

   ```powershell
   Remove-Item -LiteralPath 'C:\Users\you\MemoirTestStore' -Recurse -Force
   ```

## npm form after P6-03

Do not use this form before the package is published in P6-03. After P6-03, the npm entry is:

```json
{
  "mcpServers": {
    "memoir": {
      "command": "npx",
      "args": ["-y", "@hunar2006/memoir"],
      "env": {
        "MEMOIR_CLIENT": "claude-desktop",
        "MEMOIR_HOME": "C:\\Users\\you\\Memoir"
      }
    }
  }
}
```

Leave out `MEMOIR_HOME` to use the default store. Keep it outside any folder a coding agent works in ([why](README.md#where-to-keep-the-store)).

1. The official Windows example uses plain `npx`, as above. If it still fails to start, try the `cmd /c` form in [README](README.md#windows-and-npx).
2. If the log shows an `ENOENT` error mentioning `${APPDATA}`, add your expanded AppData path to `env`, for example `"APPDATA": "C:\\Users\\you\\AppData\\Roaming\\"` (from the official page).
3. `npx` needs npm, which comes with Node.

## Not verified

1. The config path for a Microsoft Store install; the official page names only `%APPDATA%`. Use Edit Config to open the right file.
2. Whether Claude Desktop ever needs `cmd /c` on Windows with the npm form after P6-03.
3. The exact label or menu path that lists MCP tools in Claude Desktop, and whether the local build `node` config starts correctly on a real client.
4. Unverified: how to load the optional memory instructions draft linked in [README](README.md#optional-instructions-draft); this guide covers MCP configuration only.
