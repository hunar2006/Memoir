import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { system32 } from "../system32.js";

// Open the page in an Edge app window with its own profile, so browser
// extensions in the person's normal profile can't read it; else the default browser.
// No shell is involved, so nothing in the URL is ever interpreted.

export interface LaunchDeps {
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly tmpdir: string;
  readonly exists: (file: string) => boolean;
  /** Starts a detached program; resolves false when it could not start. */
  readonly start: (
    command: string,
    args: readonly string[],
  ) => Promise<boolean>;
}

export type Opened = "edge" | "browser" | "none";

function startDetached(
  command: string,
  args: readonly string[],
): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.once("error", () => resolve(false));
    child.once("spawn", () => {
      child.unref();
      resolve(true);
    });
  });
}

export const DEFAULT_LAUNCH: LaunchDeps = {
  platform: process.platform,
  env: process.env,
  tmpdir: os.tmpdir(),
  exists: (file) => fs.existsSync(file),
  start: startDetached,
};

export function edgeCandidates(
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  return [env["ProgramFiles(x86)"], env.ProgramFiles, env.LOCALAPPDATA]
    .filter((base): base is string => Boolean(base))
    .map((base) =>
      path.win32.join(base, "Microsoft", "Edge", "Application", "msedge.exe"),
    );
}

export async function openPage(
  url: string,
  deps: LaunchDeps = DEFAULT_LAUNCH,
): Promise<Opened> {
  if (deps.platform === "win32") {
    const profile = path.win32.join(deps.tmpdir, "memoir-ui-profile");
    for (const edge of edgeCandidates(deps.env)) {
      if (!deps.exists(edge)) continue;
      const started = await deps.start(edge, [
        `--app=${url}`,
        `--user-data-dir=${profile}`,
        "--no-first-run",
        "--no-default-browser-check",
      ]);
      if (started) return "edge";
    }
    return (await deps.start(system32("rundll32.exe", deps.env), [
      "url.dll,FileProtocolHandler",
      url,
    ]))
      ? "browser"
      : "none";
  }
  const opener = deps.platform === "darwin" ? "open" : "xdg-open";
  return (await deps.start(opener, [url])) ? "browser" : "none";
}
