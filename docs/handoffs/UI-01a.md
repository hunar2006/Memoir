# Handoff: UI-01a CLI parity for memoir ui

Date: 2026-12-05   Role: Builder   Model: Claude Opus 5.5   Branch: feat/ui-01a-cli   PR: see PR body

## Done
1. `src/store/user-actions.ts`: `approveHeld`, `rejectHeld` and `deleteMemory` (store, id, expected body sha256), each under the write lock, re-reading the note and refusing `BODY_CHANGED` if the body hash differs. `readHeldNote` and `readStoredNote` return the note plus the hash to show. `memoir ui` (UI-01b) will call these.
2. `memoir approve` now calls `approveHeld`; its behavior is unchanged apart from the confirmation.
3. `memoir reject <id>` deletes `review/<id>.md` and commits `reject(user): <id>`. `memoir delete <id>` deletes `projects/<slug>/<id>.md`, commits `delete(user): <id> from <project>`, then rebuilds the index.
4. Approve, reject and delete print writer, project, date and the first 5 lines (hidden and control characters as `\u{...}`), then need `y` typed at an interactive terminal. Non TTY prints `[memoir] CONFIRMATION_REQUIRED: run this yourself in a terminal`. No skip flag.
5. `memoir status`: store path, active, flagged, held, index state, git state; last line counts held notes.
6. `StoreGit.commitRemove` and the two commit message formatters; SPEC 11 item 4 lists the user commit types; `docs/cli.md` documents the new commands, the confirmation and the new error codes.

## Not done
1. `memoir status` points held notes at `memoir approve`/`memoir reject`. UI-01b switches the last line to suggest `memoir ui`, so no commit points at a command that does not exist yet.

## Tests run
| Command | Result |
|---|---|
| `pnpm typecheck`, `pnpm lint` | pass |
| `pnpm vitest run tests/cli/note-actions.test.ts` | pass (22 of 22) |
| `pnpm vitest run tests/git/validate-and-messages.test.ts` | pass (12 of 12) |
| `pnpm vitest run tests/tools/server.test.ts -t "forces a rebuild only for reindex"` | pass (usage line) |

## Heavy commands skipped
Full suite (CI runs it on Windows and Ubuntu). Not run on Windows locally.

## Spec or decision gaps
1. Reject and delete refuse when git cannot keep the note (`GIT_UNAVAILABLE` when git is missing, `NOT_IN_HISTORY` when the file was never committed), because the brief's dialogs promise "Git can restore it". Approve still works without git, as before. Owner call.
2. If the commit succeeds but the index update fails, approve and delete now exit 0 with `[memoir] INDEX_STALE: run memoir reindex` on stderr. Before, approve exited 1 after a successful commit.
3. SPEC 4 and 15.6 say v1 has no delete, and SPEC 15.3 puts any GUI out of scope. D-68 changes both; those sections may need a line pointing at D-68. I only edited SPEC 11 item 4, as the brief asked.
4. `tests/cli/approve.test.ts` moved to `tests/cli/note-actions.test.ts`, and `src/cli/approve.ts` to `src/cli/note-actions.ts`.

## Risks
1. The y prompt is a speed bump: a program can fake a TTY. `docs/cli.md` says so.
2. `delete` uses a full `rebuildIndex`, like approve. Fine for small stores; a large store pays a full rescan per delete.

## Next step
UI-01b on `feat/ui-01b-page`, built on these library functions.
