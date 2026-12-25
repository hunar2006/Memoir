import { describe, expect, it } from "vitest";
import {
  edgeCandidates,
  openPage,
  type LaunchDeps,
} from "../../src/ui/launch.js";

const URL = "http://127.0.0.1:5123/#t=abc";
const WINDOWS_ENV = {
  "ProgramFiles(x86)": "C:\\Program Files (x86)",
  ProgramFiles: "C:\\Program Files",
  LOCALAPPDATA: "C:\\Users\\a\\AppData\\Local",
};

function fake(
  platform: NodeJS.Platform,
  installed: readonly string[],
  startable = true,
): LaunchDeps & { calls: [string, readonly string[]][] } {
  const calls: [string, readonly string[]][] = [];
  return {
    platform,
    env: WINDOWS_ENV,
    tmpdir: "C:\\Users\\a\\AppData\\Local\\Temp",
    exists: (file) => installed.includes(file),
    start: async (command, args) => {
      calls.push([command, args]);
      return startable;
    },
    calls,
  };
}

describe("openPage", () => {
  it("opens an Edge app window with its own profile on Windows", async () => {
    const edge =
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
    const deps = fake("win32", [edge]);
    expect(await openPage(URL, deps)).toBe("edge");
    expect(deps.calls).toEqual([
      [
        edge,
        [
          `--app=${URL}`,
          "--user-data-dir=C:\\Users\\a\\AppData\\Local\\Temp\\memoir-ui-profile",
          "--no-first-run",
          "--no-default-browser-check",
        ],
      ],
    ]);
  });

  it("looks for Edge in Program Files, then the user's own install", () => {
    expect(edgeCandidates(WINDOWS_ENV)).toEqual([
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Users\\a\\AppData\\Local\\Microsoft\\Edge\\Application\\msedge.exe",
    ]);
  });

  it("falls back to the default browser when Edge is missing", async () => {
    const deps = fake("win32", []);
    expect(await openPage(URL, deps)).toBe("browser");
    expect(deps.calls).toEqual([
      [
        "C:\\Windows\\System32\\rundll32.exe",
        ["url.dll,FileProtocolHandler", URL],
      ],
    ]);
  });

  it("falls back when Edge is there but will not start", async () => {
    const edge = "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe";
    const deps = fake("win32", [edge]);
    let first = true;
    const flaky: LaunchDeps = {
      ...deps,
      start: async (command, args) => {
        deps.calls.push([command, args]);
        const ok = !first;
        first = false;
        return ok;
      },
    };
    expect(await openPage(URL, flaky)).toBe("browser");
    expect(deps.calls.map(([command]) => command)).toEqual([
      edge,
      "C:\\Windows\\System32\\rundll32.exe",
    ]);
  });

  it("uses open on macOS and xdg-open elsewhere, and reports when nothing starts", async () => {
    const mac = fake("darwin", []);
    expect(await openPage(URL, mac)).toBe("browser");
    expect(mac.calls).toEqual([["open", [URL]]]);
    const linux = fake("linux", [], false);
    expect(await openPage(URL, linux)).toBe("none");
    expect(linux.calls).toEqual([["xdg-open", [URL]]]);
  });
});
