import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import { claudePluginPath } from "./claude-plugin.js";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { resolveStorePath, writeFileAtomic } from "../store/index.js";
import { launcherRemovals } from "./shortcut.js";
import {
  clientTargets,
  parseJsonSettings,
  installHook,
  installNativeHook,
  readOptional,
  SKILL_SOURCE,
  stripMemoirToml,
  type SetupOptions,
} from "./setup.js";

type Step = { outcome: "removed" | "unchanged" | "skipped"; detail?: string };

// Hook removal never builds an entry, so any launch command works here.
const NO_LAUNCH = { command: "", args: [] };

/** Remove only `mcpServers.memoir` from a JSON config. */
function stripJson(current: string): string | null | "unchanged" {
  // Antigravity ships its config file empty: nothing of ours to remove.
  if (current.replace(/^\uFEFF/u, "").trim() === "") return "unchanged";
  let config: unknown;
  try {
    config = parseJsonSettings(current);
  } catch {
    return null;
  }
  if (typeof config !== "object" || config === null || Array.isArray(config))
    return null;
  const servers = (config as Record<string, unknown>).mcpServers;
  if (
    typeof servers !== "object" ||
    servers === null ||
    Array.isArray(servers) ||
    !Object.hasOwn(servers, "memoir")
  )
    return "unchanged";
  const rest = { ...(servers as Record<string, unknown>) };
  delete rest.memoir;
  return `${JSON.stringify({ ...config, mcpServers: rest }, null, 2)}\n`;
}

async function disconnectConfig(
  file: string,
  format: "json" | "toml",
  dryRun: boolean,
): Promise<Step> {
  const current = await readOptional(file);
  if (current === null) return { outcome: "unchanged" };
  let next: string | null | "unchanged";
  if (format === "toml") {
    const kept = stripMemoirToml(current);
    next =
      kept.length === current.split(/\r?\n/u).length
        ? "unchanged"
        : `${kept.join("\n").trimEnd()}\n`;
  } else {
    next = stripJson(current);
  }
  if (next === null)
    return {
      outcome: "skipped",
      detail: "config is not a JSON object; left untouched",
    };
  if (next === "unchanged") return { outcome: "unchanged" };
  if (!dryRun) {
    await fs.copyFile(file, `${file}.memoir-backup`);
    await writeFileAtomic(file, next);
  }
  return { outcome: "removed" };
}

async function removeSkill(file: string, shipped: string, dryRun: boolean) {
  const current = await readOptional(file);
  if (current === null) return { outcome: "unchanged" } as Step;
  if (current.replace(/\r\n/gu, "\n") !== shipped)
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

  for (const target of clientTargets(homeDir, env, platform)) {
    report(
      target.name,
      target.configFile,
      await attempt(() =>
        disconnectConfig(target.configFile, target.format, dryRun),
      ),
    );
  }

  if (!values["keep-skills"]) {
    const shipped = await readOptional(fileURLToPath(SKILL_SOURCE)).catch(
      () => null,
    );
    for (const folder of [".claude", ".agents"]) {
      const file = path.join(homeDir, folder, "skills", "memoir", "SKILL.md");
      if (shipped === null) {
        if (await readOptional(file).catch(() => null))
          report("Skill", file, {
            outcome: "skipped",
            detail: "Memoir's copy is missing from this install",
          });
        continue;
      }
      report(
        "Skill",
        file,
        await attempt(() => removeSkill(file, shipped, dryRun)),
      );
    }
  }

  if (!values["keep-hooks"]) {
    for (const client of ["claude-code", "cursor", "codex"] as const) {
      const file =
        client === "claude-code"
          ? path.join(homeDir, ".claude", "settings.json")
          : client === "codex"
            ? path.join(
                env.CODEX_HOME ?? path.join(homeDir, ".codex"),
                "hooks.json",
              )
            : path.join(homeDir, `.${client}`, "hooks.json");
      // A missing settings file has no Memoir hook to remove; an unreadable one is skipped.
      let hookRaw: string | null;
      try {
        hookRaw = await readOptional(file);
      } catch {
        report(`Session hook (${client})`, file, {
          outcome: "skipped",
          detail: "could not read or write the settings",
        });
        continue;
      }
      if (hookRaw === null) continue;
      const hook = await (
        client === "claude-code"
          ? installHook(homeDir, NO_LAUNCH, storePath, dryRun, "remove")
          : installNativeHook(file, client, NO_LAUNCH, storePath, dryRun, "remove")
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
