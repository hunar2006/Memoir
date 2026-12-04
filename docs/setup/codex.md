# Codex

Do [Setup](README.md) steps 1 to 3 first, with `--client codex`.

## Add Memoir

1. Open `~/.codex/config.toml` (Windows: `%USERPROFILE%\.codex\config.toml`). Create it if it does not exist.
2. Paste the `codex` block that `memoir init` printed. It looks like this, with your own paths:

   ```toml
   [mcp_servers.memoir]
   command = 'C:\Program Files\nodejs\node.exe'
   args = ['C:\Users\you\code\Memoir\dist\cli\main.js']
   env = { MEMOIR_CLIENT = "codex", MEMOIR_HOME = 'C:\Users\you\MemoirStore' }
   ```

   Single quoted TOML strings keep backslashes as they are, so Windows paths need no doubling.

3. Restart Codex.

Use the user file, not a project's `.codex/config.toml`, so your store path stays out of repos.

## Check

Run `/mcp` in Codex. `memoir` should be listed with four tools. Then try [step 5](README.md#5-check-it-works).

## Remove

Delete the `[mcp_servers.memoir]` table and restart. Your store is untouched.

Source: [Model Context Protocol in Codex](https://learn.chatgpt.com/docs/extend/mcp), read 2026-12-03.
