import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { checkForUpdate, LATEST_TGZ } from "../update.js";

const USAGE = "usage: memoir update [--check]";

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

  // A source checkout runs from the repo, not from npm's global folder.
  if (!/[\\/]node_modules[\\/]/u.test(process.argv[1] ?? "")) {
    stdout.write(
      "This copy runs from a source folder, so update it with git pull and pnpm build.\n",
    );
    return 3;
  }
  const windows = process.platform === "win32";
  stdout.write("Installing the latest release…\n");
  const install = spawnSync(
    windows ? "npm.cmd" : "npm",
    ["install", "-g", LATEST_TGZ],
    // .cmd files need a shell on Windows; the arguments are fixed, not user input.
    { stdio: "inherit", shell: windows },
  );
  if (install.status !== 0) {
    stderr.write(
      `[memoir] Update failed. Run the installer again instead:\n  ${windows ? "irm https://raw.githubusercontent.com/hunar2006/Memoir/main/scripts/install.ps1 | iex" : "curl -fsSL https://raw.githubusercontent.com/hunar2006/Memoir/main/scripts/install.sh | sh"}\n`,
    );
    return 1;
  }
  stdout.write("Reconnecting your apps…\n");
  const setup = spawnSync(
    process.execPath,
    [process.argv[1]!, "setup", "--refresh"],
    { stdio: "inherit" },
  );
  if (setup.status === 0)
    stdout.write("Done. Restart your apps to use the new version.\n");
  return setup.status ?? 1;
}
