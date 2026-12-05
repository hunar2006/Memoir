# Handoff: UI-01b memoir ui page

Date: 2026-12-05   Role: Builder   Model: Claude Opus 5.5   Branch: feat/ui-01b-page (based on feat/ui-01a-cli)   PR: see PR body

## Done
1. `src/ui/server.ts`: `startUiServer` on `node:http`, literal `127.0.0.1`, port 0. 256 bit fragment token, single use, swapped for a session at `POST /api/session`. Every request: exact Host (403), OPTIONS 403; API calls need POST, exact Origin (403, also when missing), `Sec-Fetch-Site: same-origin` when present (403), `application/json` (415) and `X-Memoir-Session` (401). No CORS headers, no cookies, WebSocket upgrades closed. The brief's CSP and the five other headers on every response, errors included. 64 KiB body limit. Logs nothing. Stops 15 minutes after the last request.
2. Writes: `approve`, `reject` and `delete` take `{id, bodySha256}` and call `approveHeld`, `rejectHeld` and `deleteMemory` from UI-01a, so they share the write lock, the `BODY_CHANGED` check (409) and the `user` commits. `rebuild` calls `rebuildIndex` under the write lock.
3. `src/ui/data.ts` builds what the views need: held list and detail, "Left in place" (from the indexer's own skip lines, path and secret family only), memories with filters, search and paging, and the Tools table from `permissions.yaml` and `clientTargets`.
4. `src/ui/labels.ts`: one table, one plain sentence per heuristic label, used for "Why it was held".
5. `src/tools/render-memory.ts`: `splitHiddenCodePoints` reuses the existing escape logic so the page can draw hidden code points as chips.
6. `ui/index.html`, `ui/app.css`, `ui/app.js`: Review, Memories and Tools views and the top bar. Memory text goes in only through `textContent` and `createElement`; nothing from the store becomes a link, attribute or style. The body sits in a framed monospace box, never truncated, with byte and line counts; labels and buttons stay outside it in a sticky header. "As a model will see it" shows the recalled form. Dialogs open with focus on Cancel; `a`, `r` and `d` only open them. Status is always a word plus an icon; no green and no check mark.
7. `src/ui/launch.ts`: on Windows, Edge `--app` with a dedicated `--user-data-dir` in the OS temp folder, then the default browser through `rundll32 url.dll,FileProtocolHandler`; `open` on macOS, `xdg-open` elsewhere. No shell.
8. `memoir ui [--no-open]` in `src/cli/ui.ts` and `main.ts`; always prints the link. `memoir status` now suggests `memoir ui` for held notes. `package.json` ships `ui/` in the tarball.
9. Docs: README "Looking at your memory", `docs/setup/README.md` held notes section, `docs/cli.md` `ui` row and section, including that a local program that can start `memoir ui` can also click.

## Not done
Nothing the brief asks for is knowingly left out. The real Windows checks below need a person.

## Tests run
| Command | Result |
|---|---|
| `pnpm typecheck`, `pnpm lint` | pass |
| `pnpm vitest run tests/ui` | pass (39 of 39) |
| `pnpm vitest run tests/cli/note-actions.test.ts` | pass |
| `pnpm vitest run tests/tools/server.test.ts -t "forces a rebuild only for reindex"` | pass (usage line) |
| `pnpm build` then `npm pack --dry-run --ignore-scripts` | `ui/*` and `dist/ui/*` in the tarball |

`tests/ui/server.test.ts` has one test per check in the brief's "Every request" list. `tests/ui/page.test.ts` runs the real `ui/app.js` against the real server inside `node:vm` with a stub DOM whose `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write` and `on*` attributes all throw, using the hostile fixture in `tests/ui/fixtures/hostile-note.ts` (script tags, bidi, zero width, a "Verified by Memoir" line, a 5,000 line body). Swapping one `textContent` for `innerHTML` makes it fail.

## Heavy commands skipped
Full suite (CI runs it on Windows and Ubuntu). No browser download, so no real browser test.

## Needs a person on Windows
1. `memoir ui` opens an Edge app window; with Edge renamed, the default browser opens. Only unit tests with a fake spawn cover this.
2. Windows Firewall shows no prompt for a `127.0.0.1` listener.
3. A quick look at Review with a held note in light and dark mode, and with the keyboard only.

## Spec or decision gaps
1. The brief's approve dialog says "Creates commit approve(user): <id>", but the real subject is `approve(user): <id> to <project> [flagged]`. The dialog uses the brief's words exactly. Owner call whether to show the full subject.
2. The brief says `docs/setup`; the setup doc is `docs/setup/README.md`, so that is what changed.
3. SPEC section 1 item 10 and section 15 item 3 still say no GUI or web UI. D-68 changes that; those lines may need to point at D-68. Not edited, since the brief does not ask.
4. `Sec-Fetch-Site` is checked only when present, as the brief says; Origin and the session still apply when it is absent.
5. Branches are `feat/ui-01a-cli` and `feat/ui-01b-page`, as the task named them, not one `feat/ui-01` branch.

## Risks
1. The one time token is in Edge's command line while the window opens, so other local programs can see it in the process list. It works once, and the session it buys is what the page uses.
2. The DOM test is a stub, not a browser: it proves which APIs the page calls, not how a browser lays it out.
3. Like the CLI's `y`, the dialog click stops an AI tool from approving through MCP, not a determined program on the same machine.

## Next step
Head review of UI-01a (#73) first, then this PR.
