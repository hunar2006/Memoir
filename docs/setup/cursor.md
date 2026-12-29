# Grok Build (formerly Cursor)

`memoir setup` adds Memoir here for you ([Setup](README.md)). Use this page to check it loaded, or to add it by hand.

## Add Memoir by hand

1. Open the global config, `~/.cursor/mcp.json` (Windows: `%USERPROFILE%\.cursor\mcp.json`). Create it if it does not exist.
2. Paste the `cursor` block that `memoir init --client cursor` prints. If the file already has an `mcpServers` object, add only the `"memoir": { ... }` entry inside it.
3. Restart Grok Build.

Use the global file, not a project's `.cursor/mcp.json`: a project file is shared with the repo and would point everyone at your store.

## Check

Look at Grok Build's MCP server list for `memoir` with four tools. Then try [step 5](README.md#5-check-it-works) in an agent chat.

## Remove

Delete the `memoir` entry here, or run `memoir disconnect` to remove Memoir from every app setup connected, then restart. Your store is untouched.

Source: [cursor.com/docs/mcp](https://cursor.com/docs/mcp), read 2026-12-03.
