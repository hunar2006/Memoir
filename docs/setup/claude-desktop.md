# Claude Desktop

If you select Claude Desktop in `memoir setup`, [upload the generated Memoir plugin](../getting-started.md#upload-the-claude-desktop-plugin) to complete setup.

Claude Desktop versions such as 19.x on Windows use the uploaded plugin to start the local server. Setup also writes `claude_desktop_config.json` for older versions that still use it.

## Add Memoir by hand on older versions

1. In Claude Desktop, open Settings > Developer > Edit Config. This opens `claude_desktop_config.json`:

   | OS | Path |
   |---|---|
   | Windows | `%LOCALAPPDATA%\Packages\Claude_<id>\LocalCache\Roaming\Claude\claude_desktop_config.json` for the usual install (from claude.ai, the Microsoft Store or WinGet); `%APPDATA%\Claude\claude_desktop_config.json` otherwise. The app's Edit Config button can open the wrong one. |
   | macOS | `~/Library/Application Support/Claude/claude_desktop_config.json` |

2. Paste the `claude-desktop` block that `memoir init --client claude-desktop` prints. If the file already has an `mcpServers` object, add only the `"memoir": { ... }` entry inside it. `init` works only before the store exists. If you already have a store, follow [Add another tool by hand](other-apps.md#add-another-tool-by-hand) with the id `claude-desktop`.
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

In a session with local server access, open the tools menu and look for `memoir` with four tools (`save_memory`, `search_memory`, `get_project`, `list_memories`). Then [try a handoff](../getting-started.md#try-your-first-handoff).

If `memoir` is missing, read the logs:

| OS | Logs |
|---|---|
| Windows | `logs` next to the config file above (`mcp.log`, `mcp-server-memoir.log`) |
| macOS | `~/Library/Logs/Claude` |

## Remove

Run `memoir disconnect` to remove the generated plugin file and the Memoir entry in Claude's config. If you uploaded `memoir.plugin`, open **Plugins** in Claude Desktop, select **Memoir** and remove the plugin there. Fully quit Claude and reopen it. On Windows, use the tray menu to quit. On macOS, use **Claude → Quit Claude**. On Linux, use **Quit** in the app or its tray menu if it is running there.

If you added the legacy config by hand, you can remove the `memoir` entry or restore `claude_desktop_config.json.memoir-backup`. Your store stays in place.

Source: [Connect to local MCP servers](https://modelcontextprotocol.io/docs/develop/connect-local-servers), read 2026-12-03.
