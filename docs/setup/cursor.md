# Grok Build (formerly Cursor)

`memoir setup` adds Memoir here for you ([Setup](README.md)). Use this page to check it loaded, or to add it by hand.

## Add Memoir by hand

`init` works only before the store exists. If you already have a store, follow [Add another tool by hand](other-apps.md#add-another-tool-by-hand) with the id `cursor`.

1. Open the global config, `~/.cursor/mcp.json` (Windows: `%USERPROFILE%\.cursor\mcp.json`). Create it if it does not exist.
2. Paste the `cursor` block that `memoir init --client cursor` prints. If the file already has an `mcpServers` object, add only the `"memoir": { ... }` entry inside it.
3. Restart Cursor.

Use the global file, not a project's `.cursor/mcp.json`: a project file is shared with the repo and would point everyone at your store.

## Check

Open Cursor Settings > MCP and look for `memoir` with four tools. Then try [step 5](README.md#5-check-it-works) in an agent chat.

## Remove

Delete the `memoir` entry, or restore `mcp.json.memoir-backup`, and restart. Your store is untouched.

Source: [cursor.com/docs/mcp](https://cursor.com/docs/mcp), read 2026-12-03.
