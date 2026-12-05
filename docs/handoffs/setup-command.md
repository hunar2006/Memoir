# Handoff: setup-command GitHub release install and memoir setup

Date: 2026-12-04   Role: Head   Model: Claude Opus 5.5   Branch: feat/github-install-setup   PR: see PR body

## Done
1. `memoir setup [--dry-run]`: creates the store if missing, detects Claude Desktop, Claude Code, Cursor and Codex, writes the `memoir` entry into each config with a backup. Unparseable configs skipped; existing permissions never changed.
2. Configs always launch the absolute node path plus installed `main.js`, with `MEMOIR_HOME` set.
3. Release workflow attaches `memoir.tgz` to each published GitHub release. No npm, no secrets. `private: true` restored.
4. README, setup guide, client pages, cli.md, releasing.md, CHANGELOG, SPEC 5 and D-67 updated.

## Tests run
| Command | Result |
|---|---|
| `npx vitest run tests/cli tests/tools/server.test.ts` | pass |
| `pnpm typecheck`, `pnpm lint` | pass |
| Manual: pack, global install from tarball, `memoir setup` in a fake home with Cursor and Codex, both servers started from the written configs with PATH stripped, save and cross search | works |

## Risks
`setup` edits the user's tool configs. Mitigations: backup first, JSON merge keeps other keys, TOML replaces only Memoir's tables, parse failure means no write. Claude Code rewrites `~/.claude.json` while running; quitting it before `setup` avoids a lost write. Windows paths come from docs (APPDATA for Claude Desktop), unverified on a real machine.

## Next step
Publish release v0.1.0 on GitHub; the workflow attaches the package.
