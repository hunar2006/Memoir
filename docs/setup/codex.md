# Codex

Status: local build steps added 2026-12-03 (Head); npm form for after P6-03. Checked against [Model Context Protocol in Codex](https://learn.chatgpt.com/docs/extend/mcp) on 2026-12-03. The package is not on npm yet ([README](README.md)).

## Config file

| Scope | Path |
|---|---|
| User | `~/.codex/config.toml` (Windows: `%USERPROFILE%\.codex\config.toml`) |
| Project | `.codex/config.toml` in a trusted project |

Use the user file so every project shares one memory.

## Add the server

```powershell
codex mcp add memoir --env MEMOIR_CLIENT=codex -- npx -y @hunar2006/memoir
```

Or edit `config.toml`:

```toml
[mcp_servers.memoir]
command = "npx"
args = ["-y", "@hunar2006/memoir"]
startup_timeout_sec = 30

[mcp_servers.memoir.env]
MEMOIR_CLIENT = "codex"
MEMOIR_HOME = 'C:\Users\you\Memoir'
```

Leave out `MEMOIR_HOME` to use the default store. Keep the store outside any folder a coding agent works in, which for Codex means outside every repo you open in it ([why](README.md#where-to-keep-the-store)). The single quotes keep the backslashes literal.

`startup_timeout_sec` defaults to 10 seconds. The first `npx -y` run downloads the package, so 30 gives it room (our suggestion, not from the docs). `tool_timeout_sec` defaults to 60.

## Local build (before the npm release)

Build Memoir as in the [Claude Code guide](claude-code.md#2-clone-and-build), sections 2 and 3, then create the store and its permissions file once (PowerShell):

```powershell
$env:MEMOIR_HOME = 'C:\Users\you\MemoirTestStore'
node 'C:\Users\you\code\Memoir\dist\cli\main.js' init --client codex
```

`init` prints an `npx` snippet for the published package; ignore it until release and add this to `%USERPROFILE%\.codex\config.toml` instead:

```toml
[mcp_servers.memoir]
command = "node"
args = ['C:\Users\you\code\Memoir\dist\cli\main.js']

[mcp_servers.memoir.env]
MEMOIR_CLIENT = "codex"
MEMOIR_HOME = 'C:\Users\you\MemoirTestStore'
```

If the store already exists for another client, don't run `init` again (it refuses to overwrite `permissions.yaml`); add a `codex` entry to that file by hand instead. In the Codex TUI, `/mcp` lists active servers.

## Windows notes

The page has no Windows notes. If the server fails to start, use:

```toml
command = "cmd"
args = ["/c", "npx", "-y", "@hunar2006/memoir"]
```

## Not verified

1. The Windows path of `config.toml`, inferred from `~`.
2. Whether Codex passes your other environment variables to the server; the page lists an `env_vars` setting for forwarding named variables. Setting `MEMOIR_HOME` in `env` avoids depending on it.
3. Whether Codex needs `cmd /c` on Windows.
4. Unverified: how to load the optional memory instructions draft linked in [README](README.md#optional-instructions-draft); this guide covers MCP configuration only.
