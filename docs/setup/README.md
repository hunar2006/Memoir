# Setup

Status: local build draft (P1-05). Memoir is not on npm yet: `@hunar2006/memoir` is published in phase 6 (P6-03). The Claude Desktop and Claude Code guides show how to run a local build on Windows after P1-04 lands. The Cursor and Codex guides are still npm stubs for later phases.

## Guides

| Client | `MEMOIR_CLIENT` | Guide |
|---|---|---|
| Claude Desktop | `claude-desktop` | [claude-desktop.md](claude-desktop.md) |
| Claude Code | `claude-code` | [claude-code.md](claude-code.md) |
| Cursor | `cursor` | [cursor.md](cursor.md) |
| Codex | `codex` | [codex.md](codex.md) |

The id names the client in `permissions.yaml` and in history. Any value matching `^[a-z0-9][a-z0-9-]{0,39}$` works, except the reserved `import-chatgpt`, `import-claude`, `external` and `user` (SPEC 5). It is a label, not a password: any program on your machine can start Memoir with any id (SPEC 5 item 5).

## What every client needs

For a local Phase 1 build:

1. Node 22.13 or newer. Check with `node --version`.
2. pnpm. Check with `pnpm --version`.
3. Git, optional for Memoir itself but needed for the clone command in each guide. Without it saves still work but have no history (D-28, phase 4). On Windows that means Git for Windows.

Phase 1 builds have no permissions layer and no safety layer. Use a throwaway store with made up notes only. From phase 2 on, an entry for the client in `<store>\permissions.yaml` is needed (SPEC 6); the shipped defaults deny everything. `memoir init --client <id>` will create the store and permissions file (D-31, built in phase 2). The server never creates the store folder or the permissions file.

## Where to keep the store

> **Keep `MEMOIR_HOME` outside any folder a coding agent works in**, such as a repo you open in Claude Code, Cursor or Codex. An agent that can edit files there can write memory files directly instead of going through `save_memory`. Phase 2 adds safety checks for files written outside the server and records their writer as `external` (SPEC 3 item 7, D-29, P2-08).

The default store, used when `MEMOIR_HOME` is unset, is a folder named `Memoir` in your home folder, for example `C:\Users\you\Memoir` (D-23). Do not rely on the default for a local build. If you clone this repository into your home folder with its default folder name, the checkout is also `C:\Users\you\Memoir`, the same path as the default store. The owner's checkout at `C:\Users\hunar\Memoir` has that same collision.

For Phase 1, create a throwaway folder by hand and set `MEMOIR_HOME` to its absolute path in every client. Give every client the same value so they share one memory. The guides use `C:\Users\you\MemoirTestStore` as a neutral example. Choose a different folder if that one is inside a workspace or already has real data.

Writing a Windows path in a config:

1. JSON: double each backslash, `"C:\\Users\\you\\MemoirTestStore"`.
2. TOML: use single quotes, `'C:\Users\you\MemoirTestStore'`.

## Windows and `npx`

The local build guides use `node` directly and do not use `npx`. This section stays with the npm form and applies only after P6-03.

On Windows `npx` is a batch file (`npx.cmd`). A program that starts it without a shell can fail with errors like `ENOENT` or `spawn npx`. If a client cannot start Memoir on Windows, run it through `cmd`. Use these `command` and `args` fields in the existing `memoir` entry. Keep its `env` fields.

```json
{"command":"cmd","args":["/c","npx","-y","@hunar2006/memoir"]}
```

This is general Windows behavior, not something each client's docs state. Claude Desktop's official Windows example uses plain `npx`. The Claude Code, Cursor and Codex pages read on 2026-12-03 give no Windows rule (unverified for each; the phase 5 and 6 guide checks test it).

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

1. Every config here, on a real machine. The local build guides wait for the P1-04 build and manual verification in P1-06.
2. Which clients need the `cmd /c` wrapper on Windows with the npm form after P6-03.
3. Per client items listed at the end of each guide.
