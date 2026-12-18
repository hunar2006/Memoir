# Claude Desktop

`memoir setup` adds Memoir here for you ([Setup](README.md)). Use this page to check it loaded, or to add it by hand.

Newer versions of the Claude app (19.x on Windows) no longer start every server in `claude_desktop_config.json` or `~/.claude.json`. They run only the local servers listed under Settings > Plugins, marked "Local MCP server". If Memoir is not on that list after a full restart, add it there as a local MCP server with the command, argument and two environment variables from the block below. Setup cannot add it to that list for you.

## Add Memoir by hand

1. In Claude Desktop, open Settings > Developer > Edit Config. This opens `claude_desktop_config.json`:

   | OS | Path |
   |---|---|
   | Windows | `%LOCALAPPDATA%\Packages\Claude_<id>\LocalCache\Roaming\Claude\claude_desktop_config.json` for the usual install (from claude.ai, the Microsoft Store or WinGet); `%APPDATA%\Claude\claude_desktop_config.json` otherwise. The app's Edit Config button can open the wrong one. |
   | macOS | `~/Library/Application Support/Claude/claude_desktop_config.json` |

2. Paste the `claude-desktop` block that `memoir init --client claude-desktop` prints. If the file already has an `mcpServers` object, add only the `"memoir": { ... }` entry inside it.
3. Save, then fully quit Claude Desktop (from the tray or menu bar, not just the window) and open it again.

The block looks like this, with your own paths:

```json
{
  "mcpServers": {
    "memoir": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": ["C:\\Users\\you\\AppData\\Roaming\\npm\\node_modules\\@hunar2006\\memoir\\dist\\cli\\main.js"],
      "env": {
        "MEMOIR_CLIENT": "claude-desktop",
        "MEMOIR_HOME": "C:\\Users\\you\\Memoir"
      }
    }
  }
}
```

In JSON every backslash is doubled. `init` already does this for you.

## Check

Open the tools menu in a chat and look for `memoir` with four tools: `save_memory`, `search_memory`, `get_project`, `list_memories`. Then try [step 5](README.md#5-check-it-works).

If `memoir` is missing, read the logs:

| OS | Logs |
|---|---|
| Windows | `logs` next to the config file above (`mcp.log`, `mcp-server-memoir.log`) |
| macOS | `~/Library/Logs/Claude` |

## Remove

Delete the `memoir` entry from the config, or restore `claude_desktop_config.json.memoir-backup`, and restart. Your store is untouched.

Source: [Connect to local MCP servers](https://modelcontextprotocol.io/docs/develop/connect-local-servers), read 2026-12-03.
