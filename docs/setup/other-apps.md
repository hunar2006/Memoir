# Other apps and workarounds

`memoir setup` connects Claude Desktop, Claude Code, Grok Build (formerly Cursor), Codex, Antigravity and Codex threads in the ChatGPT desktop app. This page covers everything else, and what to do when a tool does not see Memoir.

## Which apps can use Memoir

Memoir runs on your PC. An app can use it only if the app also runs on your PC and can start a local MCP server.

| App | Works? | What to do |
|---|---|---|
| Claude Desktop, Claude Code, Grok Build, Codex | Yes | `memoir setup` |
| Antigravity (app, IDE and CLI) | Yes | `memoir setup` (they share `~/.gemini/config/mcp_config.json`) |
| Apps that run other agents for you, such as [T3 Code](t3-code.md) | Yes | Nothing extra. They start Claude Code, Codex, Grok Build or Antigravity, which read their own configs, so `memoir setup` already covers them. Restart the app after setup. |
| ChatGPT desktop app, Codex threads | Yes | `memoir setup` (it shares Codex's config) |
| Other coding tools with local MCP support (for example VS Code, Windsurf, Gemini CLI) | Yes | [Add it by hand](#add-another-tool-by-hand) |
| Normal ChatGPT chats (web, desktop or phone) | No, they run online | [Paste your context](#paste-your-context) |
| claude.ai in a browser or the phone app | No, it runs online | [Paste your context](#paste-your-context) |
| Other web chat apps (Gemini, Copilot, Perplexity and similar) | No, they run online | [Paste your context](#paste-your-context) |

## Paste your context

For any app that cannot connect, give it your notes as text.

1. Get the text, one of these ways:
   - `memoir context --project <name>` prints the project's instructions, brief and notes.
   - `memoir context --project <name> --short` prints a shorter version, at most 1,500 characters.
   - `memoir ui`, then Projects, then Copy context.
2. Paste it into the first message of the chat. Do not paste it into custom instructions or project instructions: the block can include notes written by your tools, and those boxes would treat them as standing orders for every chat.
3. Paste again after your notes change. The app only knows what you pasted.

The app cannot save anything back. To keep something from that chat, save it yourself:

```powershell
memoir add "We deploy on Fridays." --project site
```

Or ask a connected tool to save it.

## Add another tool by hand

1. Give the tool an id, such as `vscode` or `gemini-cli`. Use lowercase letters, digits and dashes.
2. Open `permissions.yaml` in your store and add these lines under the existing `clients:` line:

   ```yaml
     vscode:
       read: true
       write: true
       projects: ["*"]
   ```

   `vscode:` starts two spaces in, level with the other app ids, and the three lines under it start four spaces in. Do not add a second `clients:` line: that makes the file invalid, and every app is denied. If the line reads `clients: {}`, delete the `{}` first.

3. Copy the `memoir` entry from any config file `memoir setup` printed a path for, such as the path after `Claude Code: added`. Codex's file is TOML; the others are JSON and look like this:

   ```json
   {
     "mcpServers": {
       "memoir": {
         "command": "C:\\Program Files\\nodejs\\node.exe",
         "args": ["C:\\Users\\you\\AppData\\Roaming\\npm\\node_modules\\@hunar2006\\memoir\\dist\\cli\\main.js"],
         "env": { "MEMOIR_CLIENT": "claude-desktop", "MEMOIR_HOME": "C:\\Users\\you\\Memoir" }
       }
     }
   }
   ```

4. Paste it into the new tool's MCP config and change `MEMOIR_CLIENT` to the new id. Keep `MEMOIR_HOME` the same, so every tool shares one store. Some tools name the outer key differently (VS Code uses `servers`); follow that tool's MCP docs.
5. Restart the tool.

On a fresh store, `memoir init --client <id>` prints this block for you. It includes `MEMOIR_HOME` only when you have set it, for a store in another folder.

## When a tool does not see Memoir

Try these in order.

1. **Restart it fully.** Quit from the tray or menu bar, not just the window, then reopen.
2. **Run setup again.** `memoir setup --dry-run` shows what it finds. If your tool is missing, its config folder does not exist yet: open the tool once, then run `memoir setup`.
3. **ChatGPT app not found.** Open one Codex thread in the app, so it creates its config folder, then run `memoir setup` again. Memoir works in Codex threads, not in normal chats.
4. **"skipped" in setup's output.** That tool's config file has a syntax error. Fix it, or restore the `.memoir-backup` file next to it, and run setup again.
5. **Tools load but return nothing or `PERMISSION_DENIED`.** The tool's id is missing from `permissions.yaml`, or lacks read, write or that project. `memoir ui`, then Apps, shows what each one may do.
6. **Windows: the server fails to start.** If the config uses `npx` instead of a full path to `node.exe`, some tools need `cmd` as the command with `/c npx ...` as the arguments. Running `memoir setup` again writes full paths, which avoids this.
7. **Node moved or was updated.** The config points at the old `node.exe`. Run `memoir setup` again.
8. **The agent ignores Memoir.** Memoir acts only when you ask. Say "use Memoir" in your request, for example "use Memoir and check the fec project".
9. **Still stuck.** Ask the tool to list its MCP tools. If `memoir` is missing, the config did not load. If it is there but calls fail, the error code is in [the table in setup](README.md#if-something-goes-wrong).
