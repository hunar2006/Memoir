# Claude Desktop

`memoir setup` adds Memoir here for you ([Setup](README.md)). Use this page to check it loaded, or to add it by hand.

## Add Memoir by hand

1. In Claude Desktop, open Settings > Developer > Edit Config. This opens `claude_desktop_config.json`:

   | OS | Path |
   |---|---|
   | Windows | `%APPDATA%\Claude\claude_desktop_config.json` |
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
| Windows | `%APPDATA%\Claude\logs` (`mcp.log`, `mcp-server-memoir.log`) |
| macOS | `~/Library/Logs/Claude` |

## Remove

Delete the `memoir` entry from the config, or restore `claude_desktop_config.json.memoir-backup`, and restart. Your store is untouched.

Source: [Connect to local MCP servers](https://modelcontextprotocol.io/docs/develop/connect-local-servers), read 2026-12-03.
