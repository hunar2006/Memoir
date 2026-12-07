# Handoff: PR 9 zero-friction install

Date: 2026-12-07   Role: Builder   Model: Opus 5.5   Branch: feat/zero-friction-install (same commit as t3/zero-friction-install)   PR: not opened (integration by Neon)

## Done
1. `src/cli/disconnect.ts` exports `runDisconnect(args, options)`: `memoir disconnect [--dry-run] [--keep-skills] [--keep-hooks] [--keep-shortcuts]`. It removes only `mcpServers.memoir` from the JSON configs and only Memoir's tables and inline entry from Codex `config.toml`, writing `<file>.memoir-backup` first. It skips unparseable configs and leaves them as they are. It removes the skill files only when they match the shipped `SKILL.md` (then the empty `memoir/` folder), removes Memoir's `context --hook` entries from the three hook files, and on win32 deletes `Memoir.lnk` from the Start menu and Desktop. It always ends with `Your memory notes were kept untouched at <storePath>.` and never opens the store. Exit 1 when anything was skipped.
2. `memoir setup --verify` (ignored with `--dry-run`, so dry-run output is byte-identical) runs `verifyCrossToolRoundtrip(clientA, clientB)` after configuring. Client A is the first found tool and client B is the second, or `verify-reader`. It saves through `dispatchToolCall` as client A, searches as client B from a second `ToolContext`, checks `writer === clientA` and `notice === MEMORY_NOTICE`, and removes its `os.tmpdir()/memoir-verify-*` store in `finally`.
3. `setup.ts` now exports `readOptional`, `stripMemoirToml` (pulled out of `mergeToml`; behavior unchanged), `SKILL_SOURCE`, `installHook` and `installNativeHook`, so disconnect reuses setup's exact matching instead of a second copy.
4. `scripts/build-sea.mjs` with `--check` and `--out`. It bundles with esbuild, embeds the bundle, `package.json`, `SKILL.md` and `ui/**` as SEA assets, and builds the blob with `useCodeCache` and `disableExperimentalSEAWarning`. It then copies `node.exe`, removes the signature when signtool or codesign is present, and injects with postject. It downloads nothing and exits with a fix line for each missing prerequisite.
5. `currentLaunchCommand()` in `src/cli/init.ts` returns `{ command: memoir.exe, args: [] }` when running as a SEA, so `memoir setup` from `memoir.exe` writes working configs.
6. `docs/releasing.md` has a PowerShell-first "Building memoir.exe" section. `docs/design-tray-app.md` holds the full Tauri 2 + WebView2 tray design.

## Not done
1. `disconnect` dispatch in `src/cli/main.ts`, the `--help` line and its golden (left for Neon per the brief). Suggested help line: `  disconnect       Remove Memoir from your tools (keeps your notes)`.
2. `memoir.exe` was never built: esbuild and postject are not in the lockfile, and adding them needs Hunar's OK and a DECISIONS.md entry. The launcher design (extract assets once to `%LOCALAPPDATA%\memoir\sea\<hash>`, then load a loader from disk so `import()` works and top-level await in `main.js` is fine) is untested end to end.
3. `disconnect` does not remove the tray's future `HKCU\...\Run\Memoir` value (the tray does not exist yet; noted in the design doc).

## Tests run
| Command | Result |
|---|---|
| `pnpm typecheck` | pass |
| `pnpm lint` | pass |
| `pnpm check:rules` | pass |
| `pnpm exec vitest run tests/cli/disconnect.test.ts tests/cli/setup.test.ts --maxWorkers=2` | pass (29 of 29) |

`pnpm install --frozen-lockfile --offline` was run once because the worktree had no `node_modules`. It linked from the local pnpm store, used no network and left the lockfile unchanged.

## Heavy commands skipped
Full suite (including `tests/compat/`, so the `setup --dry-run` and `--help` goldens were not re-run, though dry-run output is unchanged by construction and covered by a new test). `pnpm build`. Installing esbuild and postject, and building `memoir.exe`. Rust, MSVC Build Tools and Tauri CLI for the tray.

## Spec or decision gaps
1. SPEC.md has no `disconnect` command or `setup --verify` section yet. The Head should add them.
2. esbuild and postject as dev dependencies need a decision before `build-sea.mjs` can run.
3. The tray design lists three open questions for the Head (section 10).

## Risks
1. `verifyCrossToolRoundtrip` swaps `process.env.MEMOIR_CLIENT` while it runs, because the tool layer reads identity from the environment. It restores the old value in `finally`, but it is not safe to run beside other tool calls in the same process. That is fine in the CLI and must not be used in the server.
2. The verify run prints one `[memoir] indexed=0 skipped=0` line to stderr from `ToolContext` index startup.
3. `disconnect` treats any JSON or TOML change as "removed" when it drops a key. JSON is re-serialized with two-space indent (same as setup), so a hand-formatted config loses its formatting. The backup keeps the original.
4. The SEA launcher's asset extraction and `isSea()` launch path have no automated test, because no SEA binary can be built here.

## Next step
Integrated by Neon on `feat/zero-friction-install-pr`: wired `disconnect` into `src/cli/main.ts`, fixed `scripts/build-sea.mjs` to place `package.json` at the extracted root (not `dist/package.json`), reported non-`ENOENT` hook read failures as `skipped` in `src/cli/disconnect.ts`, tidied template newlines in `src/cli/setup.ts`, recorded `D-98` in `DECISIONS.md`, updated `docs/cli.md`, `CHANGELOG.md`, `tests/compat/golden/cli.golden.json`, and `tests/tools/server.test.ts`. Ready for full suite verification and PR merge. Then Hunar decides on esbuild and postject so `node scripts/build-sea.mjs` can be run once on Windows.
