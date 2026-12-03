# Setup

Status: stub (P0-03). Memoir is not on npm yet: `@hunar2006/memoir` is published in phase 6 (P6-03), so these configs do nothing until then. P1-05 adds steps for running a local build, and phases 5 and 6 test each guide on a clean machine.

## Guides

| Client | `MEMOIR_CLIENT` | Guide |
|---|---|---|
| Claude Desktop | `claude-desktop` | [claude-desktop.md](claude-desktop.md) |
| Claude Code | `claude-code` | [claude-code.md](claude-code.md) |
| Cursor | `cursor` | [cursor.md](cursor.md) |
| Codex | `codex` | [codex.md](codex.md) |

The id names the client in `permissions.yaml` and in history. Any value matching `^[a-z0-9][a-z0-9-]{0,39}$` works, except the reserved `import-chatgpt`, `import-claude`, `external` and `user` (SPEC 5). It is a label, not a password: any program on your machine can start Memoir with any id (SPEC 5 item 5).

## What every client needs

1. Node 22.13 or newer. Check with `node --version`.
2. Git, optional. Without it saves still work but have no history (D-28, phase 4). On Windows that means Git for Windows.
3. From phase 2 on, an entry for the client in `<store>\permissions.yaml` (SPEC 6); the shipped defaults deny everything. Phase 1 builds have no permissions layer yet. `memoir init --client <id>` will create it (D-31, built in phase 2).

## Where to keep the store

> **Keep `MEMOIR_HOME` outside any folder a coding agent works in**, such as a repo you open in Claude Code, Cursor or Codex. An agent that can edit files there can write memory files directly instead of going through `save_memory`. Memoir still checks those files, but records their writer as `external`, because it cannot tell who wrote them (SPEC 3 item 7, D-29).

The default store, used when `MEMOIR_HOME` is unset, is a folder named `Memoir` in your home folder, for example `C:\Users\you\Memoir` (D-23). That is fine unless you open your whole home folder as a workspace. Set `MEMOIR_HOME` only to use another folder, and give every client the same value so they share one memory.

Writing a Windows path in a config:

1. JSON: double each backslash, `"C:\\Users\\you\\Memoir"`.
2. TOML: use single quotes, `'C:\Users\you\Memoir'`.

## Windows and `npx`

On Windows `npx` is a batch file (`npx.cmd`). A program that starts it without a shell can fail with errors like `ENOENT` or `spawn npx`. If a client cannot start Memoir on Windows, run it through `cmd`:

```json
"command": "cmd",
"args": ["/c", "npx", "-y", "@hunar2006/memoir"]
```

This is general Windows behavior, not something each client's docs state. Claude Desktop's official Windows example uses plain `npx`. The Claude Code, Cursor and Codex pages read on 2026-12-03 give no Windows rule (unverified for each; phase 5 tests it).

## Optional instructions draft

A neutral draft is in [skill/memoir-instructions.md](../../skill/memoir-instructions.md). It is separate from Memoir's tool descriptions. Read it before installing it and edit it so it matches how you want your AI tools to use memory.

Do not put the file in an MCP server entry. MCP server registration starts Memoir; it does not load instruction text.

The current guides establish MCP configuration only. They do not establish a skill, project instructions or rules-file loading step for this draft:

| Client | Loading the draft |
|---|---|
| Claude Desktop | Unverified: loader not established by [claude-desktop.md](claude-desktop.md) |
| Claude Code | Unverified: loader not established by [claude-code.md](claude-code.md) |
| Cursor | Unverified: loader not established by [cursor.md](cursor.md) |
| Codex | Unverified: loader not established by [codex.md](codex.md) |

P5-04 checks each client on a real machine before any loader path or setting is documented.

## Not verified yet

1. Every config here, on a real machine (no package to run yet).
2. Which clients need the `cmd /c` wrapper on Windows.
3. Per client items listed at the end of each guide.
