import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { LaunchCommand } from "./init.js";

const ICON = fileURLToPath(new URL("../../ui/memoir.ico", import.meta.url));

/** PowerShell single quoted string. */
const ps = (value: string): string => `'${value.replace(/'/gu, "''")}'`;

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
): string {
  const run = [launch.command, ...launch.args, "ui"].map(ps).join(" ");
  // The store is pinned so the icon opens the same store setup connected the tools to.
  const command = `$env:MEMOIR_HOME = ${ps(storePath)}; & ${run}`;
  const args = `-NoProfile -WindowStyle Hidden -Command "${command.replace(/"/gu, '\\"')}"`;
  return [
    "$shell = New-Object -ComObject WScript.Shell",
    ...lnkPaths.flatMap((lnk) => [
      `$s = $shell.CreateShortcut(${ps(lnk)})`,
      `$s.TargetPath = 'powershell.exe'`,
      `$s.Arguments = ${ps(args)}`,
      `$s.IconLocation = ${ps(ICON)}`,
      `$s.Description = 'Open Memoir'`,
      `$s.WindowStyle = 7`,
      "$s.Save()",
    ]),
  ].join("\n");
}

export type ScriptRunner = (script: string) => Promise<void>;

export const runPowerShell: ScriptRunner = async (script) => {
  await promisify(execFile)(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { windowsHide: true, timeout: 30_000 },
  );
};
