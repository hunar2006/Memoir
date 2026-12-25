import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { POWERSHELL, system32 } from "../system32.js";
import type { LaunchCommand } from "./init.js";

const ICON = fileURLToPath(new URL("../../ui/memoir.ico", import.meta.url));

/** PowerShell single quoted string. It reads the curly quotes U+2018 to U+201B as ' too. */
const ps = (value: string): string =>
  `'${value.replace(/['\u2018-\u201b]/gu, "$&$&")}'`;

/** Where the Memoir shortcuts go: the Start menu and, if it exists, the desktop. */
export function shortcutPaths(
  homeDir: string,
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  const paths: string[] = [];
  if (env.APPDATA)
    paths.push(
      path.join(
        env.APPDATA,
        "Microsoft",
        "Windows",
        "Start Menu",
        "Programs",
        "Memoir.lnk",
      ),
    );
  const desktop = path.join(homeDir, "Desktop");
  if (existsSync(desktop)) paths.push(path.join(desktop, "Memoir.lnk"));
  return paths;
}

/** A script that writes each shortcut to open `memoir ui` with no console window. */
export function shortcutScript(
  launch: LaunchCommand,
  storePath: string,
  lnkPaths: readonly string[],
  icon = ICON,
): string {
  // & reads [ ] and ` in a program's path as a pattern.
  const program = launch.command.replace(/[[\]`]/gu, "`$&");
  const run = [program, ...launch.args, "ui"].map(ps).join(" ");
  // The store is pinned so the icon opens the same store setup connected the tools to.
  // Don't build characters with [char]N here: Defender quarantines such a shortcut.
  // ponytail: so Windows still expands a folder literally named %SOMEVAR% when it opens.
  const command = `$env:MEMOIR_HOME = ${ps(storePath)}; & ${run}`;
  const args = `-NoProfile -WindowStyle Hidden -Command "${command.replace(/"/gu, '\\"')}"`;
  return [
    // Without this a shortcut that failed to save would still be reported as added.
    "$ErrorActionPreference = 'Stop'",
    // Not WScript.Shell: it saves characters outside the ANSI code page as "?".
    "$shell = New-Object -ComObject Shell.Application",
    ...lnkPaths.flatMap((lnk) => [
      `[void][IO.Directory]::CreateDirectory(${ps(path.dirname(lnk))})`,
      // This object only edits a shortcut that exists, so start a new one from an empty file.
      `if (-not [IO.File]::Exists(${ps(lnk)})) { [IO.File]::WriteAllBytes(${ps(lnk)}, [byte[]]@()) }`,
      `$s = $shell.NameSpace(${ps(path.dirname(lnk))}).ParseName(${ps(path.basename(lnk))}).GetLink`,
      `$s.Path = ${ps(system32(POWERSHELL))}`,
      `$s.Arguments = ${ps(args)}`,
      `$s.SetIconLocation(${ps(icon)}, 0)`,
      `$s.Description = 'Open Memoir'`,
      `$s.ShowCommand = 7`,
      "$s.Save()",
    ]),
  ].join("\n");
}

export type ScriptRunner = (script: string) => Promise<void>;

export const runPowerShell: ScriptRunner = async (script) => {
  await promisify(execFile)(
    system32(POWERSHELL),
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { windowsHide: true, timeout: 30_000 },
  );
};

/** POSIX shell single quoted string. */
const sh = (value: string): string => `'${value.replace(/'/gu, `'\\''`)}'`;

/** The script every non Windows launcher runs: the store is pinned like on Windows. */
function launcherScript(launch: LaunchCommand, storePath: string): string {
  const run = [launch.command, ...launch.args, "ui"].map(sh).join(" ");
  return `#!/bin/sh\nMEMOIR_HOME=${sh(storePath)} exec ${run}\n`;
}

/** Files that make a clickable Memoir app on macOS (~/Applications) or Linux (app menu). */
export function launcherFiles(
  launch: LaunchCommand,
  storePath: string,
  homeDir: string,
  platform: NodeJS.Platform,
): { path: string; content: string; mode: number }[] {
  const script = launcherScript(launch, storePath);
  if (platform === "darwin") {
    const app = path.join(homeDir, "Applications", "Memoir.app", "Contents");
    return [
      {
        path: path.join(app, "Info.plist"),
        mode: 0o644,
        content: [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
          '<plist version="1.0"><dict>',
          "<key>CFBundleName</key><string>Memoir</string>",
          "<key>CFBundleExecutable</key><string>Memoir</string>",
          "<key>CFBundleIdentifier</key><string>io.github.hunar2006.memoir</string>",
          "<key>CFBundlePackageType</key><string>APPL</string>",
          "<key>LSUIElement</key><true/>",
          "</dict></plist>",
          "",
        ].join("\n"),
      },
      { path: path.join(app, "MacOS", "Memoir"), mode: 0o755, content: script },
    ];
  }
  if (platform === "linux") {
    const share = path.join(homeDir, ".local", "share");
    const scriptPath = path.join(share, "memoir", "memoir-ui.sh");
    // Desktop entry quoting: double quotes, with " ` $ and \ escaped.
    const quoted = `"${scriptPath.replace(/["`$\\]/gu, (c) => `\\${c}`)}"`;
    return [
      { path: scriptPath, mode: 0o755, content: script },
      {
        path: path.join(share, "applications", "memoir.desktop"),
        mode: 0o644,
        content: [
          "[Desktop Entry]",
          "Type=Application",
          "Name=Memoir",
          "Comment=Open Memoir",
          `Exec=${quoted}`,
          `Icon=${fileURLToPath(new URL("../../ui/favicon.svg", import.meta.url))}`,
          "Terminal=false",
          "Categories=Utility;",
          "",
        ].join("\n"),
      },
    ];
  }
  return [];
}

/**
 * What `memoir disconnect` removes, each with a file and text that prove setup
 * made it, so an unrelated app that happens to be called Memoir is never deleted.
 */
export function launcherRemovals(
  homeDir: string,
  platform: NodeJS.Platform,
): { path: string; proof: string; mark: string }[] {
  if (platform === "darwin") {
    const app = path.join(homeDir, "Applications", "Memoir.app");
    const proof = path.join(app, "Contents", "Info.plist");
    return [{ path: app, proof, mark: "io.github.hunar2006.memoir" }];
  }
  if (platform === "linux") {
    const share = path.join(homeDir, ".local", "share");
    const entry = path.join(share, "applications", "memoir.desktop");
    const script = path.join(share, "memoir", "memoir-ui.sh");
    return [
      { path: entry, proof: entry, mark: "memoir-ui.sh" },
      { path: script, proof: script, mark: "MEMOIR_HOME=" },
    ];
  }
  return [];
}
