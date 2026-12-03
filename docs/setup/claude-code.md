# Claude Code

Status: stub (P0-03). Checked against [Connect Claude Code to tools via MCP](https://code.claude.com/docs/en/mcp) and [Set up Claude Code](https://code.claude.com/docs/en/setup) on 2026-12-03. The package is not on npm yet ([README](README.md)).

## Add the server

The command is the same in PowerShell and cmd:

```powershell
claude mcp add --scope user --env MEMOIR_CLIENT=claude-code --env MEMOIR_HOME=C:\Users\you\Memoir memoir -- npx -y @hunar2006/memoir
```

Leave out `--env MEMOIR_HOME=...` to use the default store. Keep the store outside any folder a coding agent works in, which for Claude Code means outside every repo you open in it ([why](README.md#where-to-keep-the-store)).

## Where the config is stored

| Scope | Stored in | Used by |
|---|---|---|
| `local` (default) | `~/.claude.json`, under the current project's path | you, in this project |
| `project` | `.mcp.json` at the project root | everyone with the repo; Claude Code asks before using it |
| `user` | `~/.claude.json`, top level `mcpServers` | you, in every project |

On Windows `~/.claude.json` is `%USERPROFILE%\.claude.json`. Use `user` scope so every project shares one memory.

A project scoped `.mcp.json` looks like this:

```json
{
  "mcpServers": {
    "memoir": {
      "command": "npx",
      "args": ["-y", "@hunar2006/memoir"],
      "env": { "MEMOIR_CLIENT": "claude-code" }
    }
  }
}
```

`.mcp.json` supports `${VAR}` and `${VAR:-default}` in values. Never point `MEMOIR_HOME` at a folder inside that repo.

## Windows notes

1. Git for Windows is optional for Claude Code itself; Memoir works without it but keeps no history (D-28).
2. If the server fails to start, add it with `-- cmd /c npx -y @hunar2006/memoir` instead ([README](README.md#windows-and-npx)).

## Not verified

1. Whether Claude Code needs `cmd /c` on Windows. Older guidance said it did; the pages read on 2026-12-03 did not confirm it.
2. `claude mcp list` and the `/mcp` command for checking the server's status (not reread today).
3. Unverified: how to load the optional memory instructions draft linked in [README](README.md#optional-instructions-draft); this guide covers MCP configuration only.
