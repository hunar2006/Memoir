# Codex

`memoir setup` adds Memoir here for you ([Setup](README.md)). Use this page to check it loaded, or to add it by hand.

## Add Memoir by hand

1. Open `~/.codex/config.toml` (Windows: `%USERPROFILE%\.codex\config.toml`). Create it if it does not exist.
2. Paste the `codex` block that `memoir init --client codex` prints. It looks like this, with your own paths:

   ```toml
   [mcp_servers.memoir]
   command = 'C:\Program Files\nodejs\node.exe'
   args = ['C:\Users\you\AppData\Roaming\npm\node_modules\@hunar2006\memoir\dist\cli\main.js']
   env = { MEMOIR_CLIENT = "codex", MEMOIR_HOME = 'C:\Users\you\Memoir' }
   ```

   Single quoted TOML strings keep backslashes as they are, so Windows paths need no doubling.

   `init` works only before the store exists. If you already have a store, use the block above with your own paths, and add `codex` to `permissions.yaml` as in [Add another tool by hand](other-apps.md#add-another-tool-by-hand).

3. Restart Codex.

Use the user file, not a project's `.codex/config.toml`, so your store path stays out of repos.

## Check

Run `/mcp` in Codex. `memoir` should be listed with four tools. Then try [step 5](README.md#5-check-it-works).

## Remove

Delete the `[mcp_servers.memoir]` table, or restore `config.toml.memoir-backup`, and restart. Your store is untouched.

Source: [Model Context Protocol in Codex](https://learn.chatgpt.com/docs/extend/mcp), read 2026-12-03.
