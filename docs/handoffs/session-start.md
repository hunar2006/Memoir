# Handoff: bounded session-start auto-read

Date: 2026-12-07
Branch: feat/session-start

## Done
- `memoir context --hook` now emits the bounded session-start block rather than ordinary project notes.
- The block applies the receiving client's project/global read permissions, uses the current branch's handoff only, excludes unconfirmed suggestions and flagged content, and keeps whole entries within the 4,000-character cap.
- Setup defaults session hooks on, supports Claude Code, Cursor and Codex hook files, states that Claude Desktop has no equivalent, and `--no-session-start` removes Memoir hook entries.
- `memoir status` reports whether session-start rules are on.

## Not done / risks
- Interactive prompting is minimal: non-interactive setup defaults to yes as required; reviewers should confirm the interactive prompt behavior.
- Cursor uses `workspace_roots` when `cwd` is absent.
- Codex hooks may require the user's hook trust review before Codex runs them.

## Tests
- Focused setup/context tests run; see PR checks.

## Heavy commands skipped
- Full suite pending at handoff creation.
