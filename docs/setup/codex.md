# Codex

Status: stub (P0-03). Checked against [Model Context Protocol in Codex](https://learn.chatgpt.com/docs/extend/mcp) on 2026-12-03. The package is not on npm yet ([README](README.md)).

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
