# Claude Desktop

Do [Setup](README.md) steps 1 to 3 first, with `--client claude-desktop`.

## Add Memoir

1. In Claude Desktop, open Settings > Developer > Edit Config. This opens `claude_desktop_config.json`:

   | OS | Path |
   |---|---|
   | Windows | `%APPDATA%\Claude\claude_desktop_config.json` |
   | macOS | `~/Library/Application Support/Claude/claude_desktop_config.json` |

2. Paste the `claude-desktop` block that `memoir init` printed. If the file already has an `mcpServers` object, add only the `"memoir": { ... }` entry inside it.
3. Save, then fully quit Claude Desktop (from the tray or menu bar, not just the window) and open it again.

The block looks like this, with your own paths:

```json
{
  "mcpServers": {
    "memoir": {
      "command": "npx",
      "args": ["-y", "@hunar2006/memoir"],
      "env": {
        "MEMOIR_CLIENT": "claude-desktop",
        "MEMOIR_HOME": "C:\\Users\\you\\MemoirStore"
      }
    }
  }
}
```

In JSON every backslash is doubled; `init` already does this for you. A source build prints `node` and the path to its `main.js` instead of `npx`. If Claude Desktop on Windows cannot start `npx`, use `"command": "cmd"` and `"args": ["/c", "npx", "-y", "@hunar2006/memoir"]`.

## Check

Open the tools menu in a chat and look for `memoir` with four tools: `save_memory`, `search_memory`, `get_project`, `list_memories`. Then try [step 5](README.md#5-check-it-works).

If `memoir` is missing, read the logs:

| OS | Logs |
|---|---|
| Windows | `%APPDATA%\Claude\logs` (`mcp.log`, `mcp-server-memoir.log`) |
| macOS | `~/Library/Logs/Claude` |

## Remove

Delete the `memoir` entry from the config and restart. Your store is untouched.

Source: [Connect to local MCP servers](https://modelcontextprotocol.io/docs/develop/connect-local-servers), read 2026-12-03.
