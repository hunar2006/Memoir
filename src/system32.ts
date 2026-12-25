import path from "node:path";

/** Full path of a Windows program, so the folder Memoir runs in is never searched for it. */
export function system32(
  program: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return path.win32.join(env.SystemRoot || "C:\\Windows", "System32", program);
}

export const POWERSHELL = "WindowsPowerShell\\v1.0\\powershell.exe";
