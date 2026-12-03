# Claude Desktop

Status: stub (P0-03). Checked against [Connect to local MCP servers](https://modelcontextprotocol.io/docs/develop/connect-local-servers) on 2026-12-03. The package is not on npm yet ([README](README.md)).

## Config file

Open it from Claude Desktop: Settings > Developer > Edit Config.

| OS | Path |
|---|---|
| Windows | `%APPDATA%\Claude\claude_desktop_config.json` |
| macOS | `~/Library/Application Support/Claude/claude_desktop_config.json` |

## Example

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

After editing, quit Claude Desktop fully (not just close the window) and start it again.

## Windows notes

1. The official Windows example uses plain `npx`, as above. If it still fails to start, try the `cmd /c` form in [README](README.md#windows-and-npx).
2. If the log shows an `ENOENT` error mentioning `${APPDATA}`, add your expanded AppData path to `env`, for example `"APPDATA": "C:\\Users\\you\\AppData\\Roaming\\"` (from the official page).
3. `npx` needs npm, which comes with Node.

## Logs

| OS | Folder |
|---|---|
| Windows | `%APPDATA%\Claude\logs` (`mcp.log`, `mcp-server-memoir.log`) |
| macOS | `~/Library/Logs/Claude` |

## Not verified

1. The config path for a Microsoft Store install; the official page names only `%APPDATA%`. Use Edit Config to open the right file.
2. Whether Claude Desktop ever needs `cmd /c` on Windows.
3. Unverified: how to load the optional memory instructions draft linked in [README](README.md#optional-instructions-draft); this guide covers MCP configuration only.
