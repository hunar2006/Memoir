# Memoir command line

Every command reads the store location from `MEMOIR_HOME` (default: a `Memoir` folder in your home directory). Errors print one line to stderr as `[memoir] CODE: message` and exit with code 1.

| Command | What it does |
|---|---|
| `memoir setup [--dry-run]` | Creates the store if needed, finds Claude Desktop, Claude Code, Cursor and Codex, and adds Memoir to each one's config (backing up the old file). Safe to run again. |
| `memoir init --client <id> [--client <id> ...]` | Creates the store and a `permissions.yaml` that gives the named clients full access and denies everyone else. Never overwrites an existing permissions file. |
| `memoir` or `memoir serve` | Runs the MCP server over stdio. Your AI tool starts this; you rarely run it yourself. Needs `MEMOIR_CLIENT`. |
| `memoir reindex` | Rebuilds the search index from the files, checking every file again. |
| `memoir import claude --project <slug> [--file <path>] [--dry-run]` | Imports pasted Claude memory text, one memory per bullet or line. Reads stdin when `--file` is missing. |
| `memoir approve <id>` | Releases a memory held in `review/` into its project as flagged. |

## setup

```powershell
memoir setup --dry-run   # show what would change
memoir setup
```

A tool counts as installed when its config folder exists. For each one, setup adds or updates the `memoir` server entry, pointing at this install's node and `main.js` and at your store, and leaves every other setting alone. JSON configs are merged; in Codex's `config.toml` only the `[mcp_servers.memoir]` tables are replaced. The previous file is kept as `<file>.memoir-backup`. A config it cannot parse is skipped and reported, never overwritten. If the store already exists, setup does not change `permissions.yaml`; it warns about any detected tool that has no entry there.

## init

```powershell
$env:MEMOIR_HOME = 'C:\Users\you\Memoir'
memoir init --client claude-desktop --client claude-code
```

Prints the config snippet for each client. Warns if the store is inside a git working tree; keep it outside any folder a coding agent works in.

## import claude

```powershell
Get-Content .\claude-memory.txt | memoir import claude --project global --dry-run
memoir import claude --project global --file .\claude-memory.txt
```

1. Headings and lines ending in `:` are section titles, not memories.
2. Each item goes through the same checks as a save: secrets are refused (only the label is printed, never the value), likely attacks go to `review/`, exact duplicates are skipped.
3. `--dry-run` prints each item's tier and writes nothing.
4. A real run writes all items, then makes one git commit. If that commit fails, every file it wrote is removed.
5. Input over 1 MiB is refused before anything is written.

`memoir import chatgpt` is not available yet.

## approve

```powershell
memoir approve 01JF3K8Z9X2Q4M7N5P6R8S0T1V
```

Moves `review/<id>.md` into its project with status `flagged`, keeps its flags and original writer, records the approval in `approvals.yaml`, and commits as `user`. If you later edit the memory's text, it is held again on the next index check. Approving a memory you did not read defeats the review step.

## Exit codes and error codes

| Code | Meaning |
|---|---|
| `INVALID_INPUT` | Bad or missing arguments |
| `NOT_FOUND` | No such held memory, or the `--file` cannot be read |
| `INPUT_TOO_LARGE` | Import input over 1 MiB |
| `PERMISSIONS_EXISTS` | `init` found an existing `permissions.yaml` |
| `ALREADY_EXISTS` | `approve` found the memory already in its project |
| `GIT_FAILED` | The commit failed; nothing was changed |
| `STORE_UNAVAILABLE` | The store folder is missing or not writable |
