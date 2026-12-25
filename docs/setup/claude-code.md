# Claude Code

`memoir setup` adds Memoir here for you ([Setup](README.md)). Use this page to check it loaded, or to add it by hand.

## Add Memoir by hand

Use user scope, so every project shares one memory. Take the `command` and `args` from the block `memoir init --client claude-code` prints, and run:

```powershell
claude mcp add --scope user --transport stdio --env MEMOIR_CLIENT=claude-code --env "MEMOIR_HOME=C:\Users\you\Memoir" memoir -- "C:\Program Files\nodejs\node.exe" "C:\Users\you\AppData\Roaming\npm\node_modules\@hunar2006\memoir\dist\cli\main.js"
```

The part after `--` is the command and its arguments, exactly as `init` printed them. Quote any path with spaces.

You can instead paste the printed `memoir` entry into the top level `mcpServers` object of `~/.claude.json` (Windows: `%USERPROFILE%\.claude.json`). If you set `CLAUDE_CONFIG_DIR`, Claude Code keeps that file, its settings and its skills in that folder, and `memoir setup` follows it.

Avoid `--scope project` for Memoir. It writes `.mcp.json` into the repo, which shares your store path with everyone who clones it.

## Check

Restart Claude Code, then run `claude mcp list` or `/mcp` inside a session. `memoir` should be listed as connected, with four tools. Then try [step 5](README.md#5-check-it-works).

## Remove

```powershell
claude mcp remove --scope user memoir
```

Your store is untouched.

Source: [Connect Claude Code to tools via MCP](https://code.claude.com/docs/en/mcp), read 2026-12-03.
