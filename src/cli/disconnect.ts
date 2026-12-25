import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import { claudePluginPath } from "./claude-plugin.js";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { resolveStorePath } from "../store/index.js";
import {
  formatConfigObject,
  hasManagedServerValues,
  isJsonObject,
  parseConfigObject,
  readConfigText,
  writeConfigText,
} from "./config-json.js";
import { readTomlConfig } from "./config-toml.js";
import { launcherRemovals } from "./shortcut.js";
import {
  claudeDir,
  clientTargets,
  editSessionHook,
  hookFile,
  readOptional,
  isReleasedSkill,
  type SetupOptions,
} from "./setup.js";

type Step = { outcome: "removed" | "unchanged" | "skipped"; detail?: string };

// Hook removal never builds an entry, so any launch command works here.
const NO_LAUNCH = { command: "", args: [] };

/** Remove only `mcpServers.memoir` from a JSON config. */
function stripJson(current: string): string | null | "unchanged" {
  const config = parseConfigObject(current);
  if (config === null) return null;
  const servers = config.mcpServers;
  if (servers === undefined) return "unchanged";
  if (!isJsonObject(servers)) return null;
  if (!Object.hasOwn(servers, "memoir")) return "unchanged";
  const entry = servers.memoir;
  if (
    !isJsonObject(entry) ||
    !hasManagedServerValues(entry) ||
    Object.keys(entry).some(
      (key) => !["command", "args", "type", "env"].includes(key),
    ) ||
    (isJsonObject(entry.env) &&
      Object.keys(entry.env).some(
        (key) => !["MEMOIR_CLIENT", "MEMOIR_HOME"].includes(key),
      ))
  )
    return null;
  const rest = { ...servers };
  delete rest.memoir;
  return formatConfigObject(current, { ...config, mcpServers: rest });
}

async function disconnectConfig(
  file: string,
  format: "json" | "toml",
  dryRun: boolean,
): Promise<Step> {
  const entry =
    format === "toml" ? "[mcp_servers.memoir]" : "mcpServers.memoir";
  const skipped: Step = {
    outcome: "skipped",
    detail:
      "could not safely edit the config. It was left untouched. Remove " +
      entry +
      " manually.",
  };
  let current: string | null;
  try {
    current = await readConfigText(file);
  } catch {
    return skipped;
  }
  if (current === null) return { outcome: "unchanged" };
  let next: string | null | "unchanged";
  if (format === "toml") {
    const config = readTomlConfig(current);
    next = config === null ? null : config.hasEntry ? config.kept : "unchanged";
  } else {
    next = stripJson(current);
  }
  if (next === null) return skipped;
  if (next === "unchanged") return { outcome: "unchanged" };
  if (!dryRun) {
    await writeConfigText(file, current, next, true);
  }
  return { outcome: "removed" };
}

async function removeSkill(file: string, dryRun: boolean) {
  const current = await readOptional(file);
  if (current === null) return { outcome: "unchanged" } as Step;
  if (!isReleasedSkill(current))
    return {
      outcome: "skipped",
      detail: "it differs from Memoir's copy, so it was kept",
    } as Step;
  if (!dryRun) {
    await fs.rm(file, { force: true });
    // Only succeeds when the folder is now empty.
    await fs.rmdir(path.dirname(file)).catch(() => {});
  }
  return { outcome: "removed" } as Step;
}

/** Run `memoir disconnect`: undo what setup added to each tool. The store is never touched. */
export async function runDisconnect(
  args: readonly string[],
  options?: SetupOptions,
): Promise<number> {
  const env = options?.env ?? process.env;
  const homeDir = options?.homeDir ?? os.homedir();
  const stdout = options?.stdout ?? process.stdout;
  const stderr = options?.stderr ?? process.stderr;
  const platform = options?.platform ?? process.platform;

  let values: Record<string, boolean | undefined>;
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        "dry-run": { type: "boolean" },
        "keep-skills": { type: "boolean" },
        "keep-hooks": { type: "boolean" },
        "keep-shortcuts": { type: "boolean" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    const first =
      error instanceof Error ? error.message.split(/\r?\n/u, 1)[0] : "";
    stderr.write(`[memoir] INVALID_INPUT: ${first || "Invalid arguments."}\n`);
    return 1;
  }
  const dryRun = values["dry-run"] ?? false;
  const storePath = resolveStorePath(env, homeDir);
  let failed = false;
  const report = (label: string, file: string, step: Step) => {
    if (step.outcome === "unchanged") return;
    if (step.outcome === "skipped") failed = true;
    const verb =
      step.outcome === "removed"
        ? dryRun
          ? "would remove"
          : "removed"
        : "skipped";
    stdout.write(
      `${label}: ${verb} (${file})${step.detail ? `: ${step.detail}` : ""}\n`,
    );
  };
  const attempt = async (run: () => Promise<Step>): Promise<Step> =>
    run().catch(() => ({
      outcome: "skipped" as const,
      detail: "could not read or write it",
    }));

  // With CLAUDE_CONFIG_DIR set, Memoir up to 0.5.2 still wrote to ~/.claude, so clean both.
  const claudeEnvs = env.CLAUDE_CONFIG_DIR
    ? [env, { ...env, CLAUDE_CONFIG_DIR: undefined }]
    : [env];
  // The variable can name ~/.claude itself, so handle each file once.
  const seen = new Set<string>();
  const first = (file: string) => {
    const full = path.resolve(file);
    const key = process.platform === "win32" ? full.toLowerCase() : full;
    return !seen.has(key) && seen.add(key);
  };
  for (const target of [
    ...clientTargets(homeDir, env, platform),
    ...claudeEnvs
      .slice(1)
      .flatMap((e) => clientTargets(homeDir, e, platform))
      .filter((t) => t.id === "claude-code"),
  ]) {
    if (!first(target.configFile)) continue;
    report(
      target.name,
      target.configFile,
      await attempt(() =>
        disconnectConfig(target.configFile, target.format, dryRun),
      ),
    );
  }

  if (!values["keep-skills"]) {
    for (const folder of [
      ...claudeEnvs.map((e) => claudeDir(homeDir, e)),
      path.join(homeDir, ".agents"),
    ]) {
      const file = path.join(folder, "skills", "memoir", "SKILL.md");
      if (!first(file)) continue;
      report("Skill", file, await attempt(() => removeSkill(file, dryRun)));
    }
  }

  if (!values["keep-hooks"]) {
    for (const [client, file] of [
      ...claudeEnvs.map(
        (e) => ["claude-code", hookFile("claude-code", homeDir, e)] as const,
      ),
      ["cursor", hookFile("cursor", homeDir, env)],
      ["codex", hookFile("codex", homeDir, env)],
    ] as const) {
      if (!first(file)) continue;
      const hook = await editSessionHook(
        file,
        client,
        NO_LAUNCH,
        storePath,
        dryRun,
        "remove",
      ).catch(() => ({
        outcome: "skipped" as const,
        file,
        detail: "could not read or write the settings",
      }));
      report(`Session hook (${client})`, file, {
        outcome:
          hook.outcome === "skipped"
            ? "skipped"
            : hook.outcome === "unchanged"
              ? "unchanged"
              : "removed",
        detail: hook.detail,
      });
    }
  }

  if (!values["keep-shortcuts"] && platform === "win32") {
    const appData = env.APPDATA ?? path.join(homeDir, "AppData", "Roaming");
    for (const lnk of [
      path.join(
        appData,
        "Microsoft",
        "Windows",
        "Start Menu",
        "Programs",
        "Memoir.lnk",
      ),
      path.join(homeDir, "Desktop", "Memoir.lnk"),
    ]) {
      const present = await fs.stat(lnk).then(
        () => true,
        () => false,
      );
      if (!present) continue;
      report(
        "Memoir icon",
        lnk,
        await attempt(async () => {
          if (!dryRun) await fs.rm(lnk, { force: true });
          return { outcome: "removed" };
        }),
      );
    }
  }

  if (!values["keep-shortcuts"])
    for (const { path: target, proof, mark } of launcherRemovals(
      homeDir,
      platform,
    )) {
      const ours = await fs.readFile(proof, "utf8").then(
        (text) => text.includes(mark),
        () => false,
      );
      if (!ours) continue;
      report(
        "Memoir icon",
        target,
        await attempt(async () => {
          if (!dryRun) await fs.rm(target, { recursive: true, force: true });
          return { outcome: "removed" };
        }),
      );
    }

  // The uploaded copy lives inside Claude; only the user can remove it there.
  const plugin = claudePluginPath(homeDir);
  if (existsSync(plugin)) {
    report(
      "Claude plugin",
      plugin,
      await attempt(async () => {
        if (!dryRun) await fs.rm(plugin, { force: true });
        return { outcome: "removed" };
      }),
    );
    stdout.write(
      "  If you uploaded it, also remove Memoir in Claude: Settings > Plugins.\n",
    );
  }

  if (!dryRun)
    stdout.write("Restart your AI tools so they stop starting Memoir.\n");
  stdout.write(`Your memory notes were kept untouched at ${storePath}.\n`);
  return failed ? 1 : 0;
}
