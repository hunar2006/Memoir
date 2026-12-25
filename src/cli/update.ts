import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  checkForUpdate,
  downloadVerifiedPackage,
  RELEASE_DOWNLOAD,
} from "../update.js";

const USAGE = "usage: memoir update [--check]";

/** True when npm installed this copy; a source checkout runs from the repo instead. */
export function installedByNpm(entry = process.argv[1] ?? ""): boolean {
  try {
    // On macOS and Linux npm runs Memoir through a link in its bin folder.
    return /[\\/]node_modules[\\/]/u.test(realpathSync(entry));
  } catch {
    return false;
  }
}

/**
 * npm writes memoir.ps1 beside memoir.cmd on every install, and Windows PowerShell's
 * default policy refuses to run it. Without it, plain `memoir` runs memoir.cmd.
 */
async function removePowerShellShim(cwd: string): Promise<void> {
  const prefix = spawnSync("npm.cmd", ["prefix", "-g"], {
    encoding: "utf8",
    shell: true,
    cwd,
  }).stdout?.trim();
  if (!prefix || !path.isAbsolute(prefix)) return;
  try {
    await fs.access(path.join(prefix, "memoir.cmd"));
    await fs.rm(path.join(prefix, "memoir.ps1"), { force: true });
  } catch {
    // The new version is installed either way.
  }
}

/**
 * `memoir update` installs the latest release the same way the installer does, then runs
 * setup to refresh existing connections. `--check` only reports.
 */
export async function runUpdateCommand(
  argv: readonly string[],
  stdout: NodeJS.WritableStream = process.stdout,
  stderr: NodeJS.WritableStream = process.stderr,
): Promise<number> {
  let check: boolean;
  try {
    check =
      parseArgs({
        args: [...argv],
        options: { check: { type: "boolean" } },
        strict: true,
      }).values.check === true;
  } catch {
    stderr.write(`[memoir] INVALID_INPUT: ${USAGE}\n`);
    return 1;
  }
  const status = await checkForUpdate({ force: true, explicit: true });
  if (status.latest === null)
    stdout.write(
      `Memoir ${status.current}. Could not reach GitHub to check for a newer release.\n`,
    );
  else if (!status.available)
    stdout.write(`Memoir ${status.current} is the latest release.\n`);
  else
    stdout.write(
      `Memoir ${status.latest} is available (you have ${status.current}).\n`,
    );
  if (check) return 0;
  // Nothing was installed: 1 when GitHub was unreachable, 2 when already up to date.
  if (status.latest === null) return 1;
  if (!status.available) return 2;

  if (!installedByNpm()) {
    stdout.write(
      "This copy runs from a source folder, so update it with git pull and pnpm build.\n",
    );
    return 3;
  }
  const windows = process.platform === "win32";
  const installer = `${RELEASE_DOWNLOAD}/v${status.latest}/${windows ? "install.ps1" : "install.sh"}`;
  const retry = windows
    ? `irm ${installer} | iex`
    : `curl -fsSL ${installer} | sh`;
  stdout.write("Downloading and checking the latest release…\n");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-update-"));
  try {
    let file: string;
    try {
      file = await downloadVerifiedPackage(status.latest, dir);
      // cmd.exe would expand % and a " would end the quoting: refuse such a temp path.
      if (windows && /["%]/u.test(file))
        throw new Error(`unsafe temp path ${file}`);
    } catch (error) {
      // Fail closed: a package that does not match the release checksum is never installed.
      stderr.write(
        `[memoir] Update stopped, nothing was installed: ${(error as Error).message}.\n  Try again later, or run the installer:\n  ${retry}\n`,
      );
      return 1;
    }
    stdout.write("Installing the latest release…\n");
    const install = spawnSync(
      windows ? "npm.cmd" : "npm",
      ["install", "-g", windows ? `"${file}"` : file],
      // .cmd files need a shell on Windows; the only variable argument is the checked
      // package's temp path, quoted above.
      // Run from the download folder, which holds only that package: cmd.exe looks for
      // npm.cmd in the current folder first.
      { stdio: "inherit", shell: windows, cwd: dir },
    );
    if (install.status !== 0) {
      stderr.write(
        `[memoir] Update failed. Run the installer again instead:\n  ${retry}\n`,
      );
      return 1;
    }
    if (windows) await removePowerShellShim(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  stdout.write("Reconnecting your apps…\n");
  const setup = spawnSync(
    process.execPath,
    [process.argv[1]!, "setup", "--refresh"],
    { stdio: "inherit" },
  );
  stdout.write(
    setup.status === 0
      ? "Done. Restart your apps to use the new version.\n"
      : `Memoir ${status.latest} is installed, but not every app could be reconnected. Run memoir setup to see why.\n`,
  );
  return setup.status ?? 1;
}
