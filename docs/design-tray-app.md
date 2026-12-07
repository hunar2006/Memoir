# Design: Memoir tray app (`memoir-tray`)

Status: design only. Nothing here is built or installed yet; building it needs Hunar's OK for the Rust toolchain (section 9). Roadmap item 6 in [roadmap-100x.md](roadmap-100x.md).

## 1. Goal

An optional, always-there Windows tray icon that opens Memoir's existing review page in a real window, shows when something needs attention, and costs almost nothing while idle.

Targets:

| Measure | Target |
|---|---|
| RAM, idle (window closed to tray) | under 50 MB total, aiming for 8 to 15 MB |
| RAM, window open | under 120 MB including WebView2 processes |
| Click to page visible | under 1 s warm, under 2 s cold |
| Installer size | under 10 MB (no bundled browser engine) |
| New network exposure | none |

Non-goals: a second UI, any feature the `memoir ui` page does not already have, macOS or Linux in the first version (Tauri supports them, so the design keeps them possible), and auto-update.

## 2. Architecture

```
+------------------- memoir-tray.exe (Rust, Tauri 2) -------------------+
|  Win32 tray icon + menu      status client       window manager       |
|  (always alive)              (named pipe, poll)  (creates/destroys    |
|                                                   one WebView2 window) |
+-----------|----------------------|---------------------|--------------+
            |                      |                     |
            |              \\.\pipe\memoir-<id>          | http://127.0.0.1:<port>/#t=<token>
            |                      |                     |
            v                      v                     v
     memoir.exe / node     Memoir daemon (D-91)    memoir ui server
     (child processes)     status + ui.open        (src/ui/server.ts, unchanged)
```

- The tray host is a thin Rust binary built with Tauri 2. It owns no memory logic. Every read and write still goes through Memoir's own Node code, so the safety pipeline, permissions and git history are exactly the ones the CLI and MCP server use.
- The window is the existing `ui/` page, loaded from `memoir ui`'s 127.0.0.1 server inside a Tauri webview. On Windows, Tauri uses the system WebView2 runtime (Evergreen, shipped with Windows 10 21H2+ and Windows 11), so no Chromium is bundled.
- The tray finds Memoir through `memoir.exe` (built by `scripts/build-sea.mjs`) when present next to it or on `PATH`, else through the `node` + `dist/cli/main.js` command that `memoir setup` already records.

## 3. Memory budget

Most of a Tauri app's RAM is WebView2 (a browser process, a GPU process and a renderer, 60 to 100 MB together). The tray keeps it alive only while the window is visible.

1. Window shown: create a `WebviewWindow` with label `main`, load the one-time URL.
2. Window closed or hidden (close button, Esc, or focus lost for over 60 s when the user set "hide on blur"): call `window.destroy()`, not `hide()`. Destroying the last webview lets WebView2 shut down its browser, GPU and renderer processes. The tray also stops the `memoir ui` child process (section 5), so Node's ~40 MB goes too.
3. Idle state: only `memoir-tray.exe` remains: Win32 message loop, tray icon, menu, a 30 s status poll over the named pipe. Expected 8 to 15 MB working set. Tauri's runtime is started with no window (`"windows": []` in `tauri.conf.json`), so WebView2 is never loaded until first click.
4. Clicking the icon recreates the window. WebView2 warm start is about 300 to 600 ms; the UI server cold start is bounded by the daemon (D-91) or by `memoir ui` startup.

Measure with Task Manager's "Memory (private working set)" summed over `memoir-tray.exe` and its `msedgewebview2.exe` children, idle for 5 minutes after closing the window. CI check (later): a PowerShell script that starts the tray, opens and closes the window through a debug-only pipe command, waits 10 s and sums `Get-Process` working sets for the process tree.

## 4. Security model

The tray must not widen what can reach the store. It keeps every property `memoir ui` has today and adds none of its own network surface.

1. **127.0.0.1 only.** The page is served by the unchanged `src/ui/server.ts` (`listen(0, "127.0.0.1")`, random port). The tray never listens on any socket.
2. **One-time token to session header.** The server prints `http://127.0.0.1:<port>/#t=<token>`. The token sits in the fragment (never sent over HTTP) and is exchanged once via `POST /api/session` for a session secret that the page keeps in memory and sends as `X-Memoir-Session`. No cookies are set or read. Because the token is single use, each window creation asks for a new URL (section 5).
3. **Strict CSP, unchanged.** The server's CSP (`default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; ...`) applies inside the webview. Tauri's own CSP in `tauri.conf.json` is set to the same string so the shell adds nothing looser.
4. **No remote origins.** The webview navigation handler (`on_navigation`) allows only `http://127.0.0.1:<the port it was given>/`. Any other navigation is cancelled; `http(s)` links the page shows open in the default browser through `tauri-plugin-opener` only after the tray checks the scheme is `https`. New-window requests are denied.
5. **No Tauri IPC from the page.** The page is remote content to Tauri (it comes from a URL, not bundled assets), so the capability file grants it nothing: no `core:` commands, no plugins, no `invoke`. The page keeps talking only to its own server with `fetch`, exactly as in a browser.
6. **Fixed, small menu.** The tray can do only: Open Memoir, Copy current project context, Pause or restart daemon, Start at login (toggle), Quit. Each runs a fixed `memoir` subcommand with fixed arguments; no user text reaches a command line except a project slug picked from the daemon's own list and validated against `^[a-z0-9][a-z0-9-]{0,39}$` before use.
7. **Pipe authentication.** The daemon pipe (D-91) is created with a DACL for the current user only and requires the 32-byte token from the endpoint file in the store. The tray reads the token from the file each connect and never logs it.
8. **No secrets at rest.** The tray stores only its own preferences (start at login, hide on blur) in `%APPDATA%\Memoir\tray.json`. It never caches note text.

## 5. IPC with Memoir

Two phases, so the tray can ship before the daemon does.

### Phase 1: child process only (works with today's CLI)

- **Open:** spawn `memoir ui --no-open` with `CREATE_NO_WINDOW`, read stdout until the line `Memoir is open at <url>`, parse the URL, check it matches `^http://127\.0\.0\.1:\d+/#t=[A-Za-z0-9_-]+$`, then create the window with it. Timeout 10 s, then show a tray balloon "Memoir could not start" with the first stderr line.
- **Close:** destroy the window, then end the child (write nothing; call `TerminateProcess` via `std::process::Child::kill`). The UI server holds no state that needs a clean shutdown; its writes go through the write lock and are atomic.
- **Copy project context:** spawn `memoir context --project <slug> --short`, put stdout on the clipboard (`tauri-plugin-clipboard-manager`), show "Copied context for <slug>". The project list comes from `memoir status` in phase 1 (last used project shown first).
- **Status:** every 60 s, `memoir status` (parse held note count and git warnings). Cheap enough at that interval; replaced by the pipe in phase 2.

### Phase 2: daemon pipe (after D-91 lands)

Pipe name and token come from the daemon's endpoint file, as for MCP shims. Messages are newline-delimited JSON-RPC 2.0, the same framing the shim uses. The tray identifies as client `memoir-tray`, which has no read or write permissions of its own; the daemon serves these methods only to that identity:

| Method | Params | Result | Notes |
|---|---|---|---|
| `tray.status` | none | `{ held: number, gitWarnings: number, paused: boolean, version: string }` | Counts only; no note text. Polled every 30 s and on menu open. |
| `tray.uiOpen` | none | `{ url: string }` | Daemon starts or reuses its UI server and mints a fresh one-time token. |
| `tray.uiClose` | none | `{}` | Daemon stops the UI server if no other session is active. |
| `tray.projects` | none | `{ projects: string[], current: string \| null }` | Slugs only. |
| `tray.pause` / `tray.resume` | none | `{ paused: boolean }` | Pause stops accepting MCP connections (shims fall back to direct mode); it never deletes or holds notes. |

Copy context stays a child process in phase 2 (`memoir context` already has the right output and permissions), so the pipe never returns note text to the tray.

Version handshake: the tray sends its version in `initialize`; the daemon refuses a different major.minor, and the tray falls back to phase 1 behavior.

## 6. Windows UX

- **Tray icon:** `ui/memoir.ico`. A small dot overlay (second icon resource) when `held > 0` or `gitWarnings > 0`; tooltip says `Memoir: 2 notes waiting for review` or `Memoir: git warning, open to see`. No toast unless the count goes up while the tray is running.
- **Left click:** open or focus the window. **Right click:** the menu.
- **Menu:**
  1. Open Memoir
  2. Copy project context > (submenu of up to 10 projects, current first)
  3. Pause daemon / Restart daemon (phase 2; hidden in phase 1)
  4. Start at login (check item)
  5. Quit
- **Start at login (opt-in, off by default):** writes `HKCU\Software\Microsoft\Windows\CurrentVersion\Run\Memoir` = `"<path>\memoir-tray.exe" --background`, removes it when unchecked. HKCU only, so no admin rights. `--background` starts with no window.
- **Single instance:** `tauri-plugin-single-instance`; a second launch focuses the existing window.
- **Install:** Tauri's NSIS per-user installer (`installMode: currentUser`), into `%LOCALAPPDATA%\Programs\Memoir Tray\`, with a Start menu shortcut. The installer checks for the WebView2 runtime and uses the Evergreen bootstrapper only if missing (`webviewInstallMode: downloadBootstrapper`; offline installers can switch to `embedBootstrapper`).
- **Clean uninstall:** the NSIS uninstaller removes the install folder, the Start menu shortcut, the `HKCU\...\Run\Memoir` value and `%APPDATA%\Memoir\tray.json`. It never touches the Memoir store. `memoir disconnect` also deletes the `Run\Memoir` value if present (follow-up; today it removes `Memoir.lnk` shortcuts only).

## 7. Project skeleton

```
tray/
  package.json                 # devDependencies: @tauri-apps/cli only; scripts: tauri
  src-tauri/
    Cargo.toml
    build.rs                   # tauri_build::build()
    tauri.conf.json
    capabilities/
      default.json             # empty permission set for the remote page
    icons/
      icon.ico                 # copied from ui/memoir.ico
      icon-dot.ico
    src/
      main.rs                  # #![windows_subsystem = "windows"]; calls memoir_tray::run()
      lib.rs                   # builder, plugins, tray setup, run loop
      tray.rs                  # menu build, badge, click handlers
      window.rs                # create/destroy WebviewWindow, navigation guard
      memoir.rs                # locate memoir, spawn ui/context/status, parse output
      pipe.rs                  # phase 2 named-pipe JSON-RPC client
      autostart.rs             # HKCU Run read/write via winreg
```

`Cargo.toml`:

```toml
[package]
name = "memoir-tray"
version = "0.1.0"
edition = "2021"

[lib]
name = "memoir_tray"
crate-type = ["rlib"]

[build-dependencies]
tauri-build = { version = "2", features = [] }

[dependencies]
tauri = { version = "2", features = ["tray-icon"] }
tauri-plugin-single-instance = "2"
tauri-plugin-clipboard-manager = "2"
tauri-plugin-opener = "2"
serde = { version = "1", features = ["derive"] }
serde_json = "1"
regex = "1"

[target.'cfg(windows)'.dependencies]
winreg = "0.52"

[profile.release]
opt-level = "s"
lto = true
codegen-units = 1
strip = true
panic = "abort"
```

`tauri.conf.json` (key parts):

```json
{
  "productName": "Memoir Tray",
  "identifier": "dev.memoir.tray",
  "app": {
    "windows": [],
    "security": {
      "csp": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'"
    },
    "withGlobalTauri": false
  },
  "bundle": {
    "active": true,
    "targets": ["nsis"],
    "icon": ["icons/icon.ico"],
    "windows": {
      "webviewInstallMode": { "type": "downloadBootstrapper" },
      "nsis": { "installMode": "currentUser" }
    }
  }
}
```

`capabilities/default.json` grants nothing to remote content:

```json
{
  "identifier": "default",
  "windows": ["main"],
  "permissions": []
}
```

Window lifecycle in `window.rs` (sketch):

```rust
pub fn open(app: &AppHandle, url: Url) -> tauri::Result<()> {
    if let Some(w) = app.get_webview_window("main") {
        return w.set_focus();
    }
    let allowed = url.origin();
    WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
        .title("Memoir")
        .inner_size(1100.0, 760.0)
        .on_navigation(move |next| next.origin() == allowed)
        .build()?;
    Ok(())
}

pub fn close(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.destroy(); // frees WebView2, not just hides it
    }
    memoir::stop_ui(app);
}
```

The `RunEvent::ExitRequested` handler calls `api.prevent_exit()` when the last window closes, so the app stays in the tray.

## 8. Testing plan

- Rust unit tests: URL parsing and validation, slug validation, menu state from a status struct, HKCU Run value formatting.
- Integration (Windows CI runner, later): start the tray with `MEMOIR_HOME` pointing at a temp store, drive open and close through a debug-only command line flag, assert the `memoir ui` child exits and RAM falls under the idle target.
- Manual checklist before a release: install, open, review a held note, close to tray, check Task Manager, toggle start at login and reboot, uninstall and check the Run value and shortcut are gone and the store is untouched.

## 9. What Hunar would install to build it

Only when the build is approved. None of this is installed today.

| Tool | Why | Size |
|---|---|---|
| Rust via `rustup` (stable, `x86_64-pc-windows-msvc`) | compiles the tray | about 1 to 1.5 GB |
| Visual Studio 2022 Build Tools, "Desktop development with C++" (MSVC + Windows SDK) | linker and Windows headers for Rust on MSVC | about 1.5 to 2.5 GB |
| `@tauri-apps/cli` 2.x (dev dependency in `tray/package.json`) | `tauri build` and the NSIS bundler | about 20 MB plus NSIS download on first bundle |
| WebView2 runtime | already present on Windows 11 | 0 |

Total about 2 to 4 GB. Commands, once approved:

```powershell
winget install --id Rustlang.Rustup
winget install --id Microsoft.VisualStudio.2022.BuildTools --override "--wait --passive --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
rustup default stable-x86_64-pc-windows-msvc
cd tray
pnpm install
pnpm tauri build
```

The installer lands in `tray\src-tauri\target\release\bundle\nsis\`.

## 10. Open questions for the Head

1. Should the tray ship in the same GitHub release as `memoir.tgz` and `memoir.exe`, or separately?
2. Does `memoir-tray` need its own DECISIONS.md entry for the Rust and Tauri dependencies (the runtime dependency rule covers the Node package only)?
3. Phase 2 needs the daemon to expose `tray.*` methods to a client with no store permissions. Confirm that identity model before the daemon PR freezes its protocol.
