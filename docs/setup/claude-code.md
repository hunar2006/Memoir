# Claude Code

Do [Setup](README.md) steps 1 to 3 first, with `--client claude-code`.

## Add Memoir

Use user scope, so every project shares one memory. Take the `command` and `args` from the `claude-code` block `memoir init` printed, and run:

```powershell
claude mcp add --scope user --transport stdio --env MEMOIR_CLIENT=claude-code --env "MEMOIR_HOME=C:\Users\you\MemoirStore" memoir -- "C:\Program Files\nodejs\node.exe" "C:\Users\you\code\Memoir\dist\cli\main.js"
```

The part after `--` is the command and its arguments, exactly as `init` printed them. Quote any path with spaces.

You can instead paste the printed `memoir` entry into the top level `mcpServers` object of `~/.claude.json` (Windows: `%USERPROFILE%\.claude.json`).

Avoid `--scope project` for Memoir. It writes `.mcp.json` into the repo, which shares your store path with everyone who clones it.

## Check

Restart Claude Code, then run `claude mcp list` or `/mcp` inside a session. `memoir` should be listed as connected, with four tools. Then try [step 5](README.md#5-check-it-works).

## Remove

```powershell
claude mcp remove --scope user memoir
```

Your store is untouched.

Source: [Connect Claude Code to tools via MCP](https://code.claude.com/docs/en/mcp), read 2026-12-03.
