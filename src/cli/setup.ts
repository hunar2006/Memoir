import { readIndex } from "./context.js";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sha256Text } from "../index/hash.js";
import { readContact } from "../store/contacts.js";
import { defaultAskConfigPath } from "../ui/ask/settings.js";
import {
  firstHandoffLines,
  permissionScopes,
  planFirstHandoff,
} from "../ui/first-handoff.js";
import {
  CLAUDE_PLUGIN_REUPLOAD,
  saveClaudePlugin,
  SKILL_SOURCE,
} from "./claude-plugin.js";
import readline from "node:readline/promises";
import { isDeepStrictEqual, parseArgs } from "node:util";
import {
  formatConfigObject,
  hasManagedServerValues,
  isJsonObject,
  parseConfigObject,
  readConfigText,
  writeConfigText,
} from "./config-json.js";
import { formatTomlConfig, readTomlConfig } from "./config-toml.js";
import {
  parsePermissions,
  permissionsFilePath,
  type ClientPermission,
  type PermissionsPolicy,
  type PermissionsTemplateAccess,
} from "../permissions/index.js";
import {
  detectProject,
  resolveStorePath,
  writeFileAtomic,
} from "../store/index.js";
import {
  runPowerShell,
  launcherFiles,
  shortcutPaths,
  shortcutScript,
  type ScriptRunner,
} from "./shortcut.js";
import { POWERSHELL, system32 } from "../system32.js";
import {
  currentLaunchCommand,
  type InitOptions,
  type LaunchCommand,
  type OutputStream,
  runInit,
} from "./init.js";

/** Where setup remembers the session start answer: beside Ask's settings, per user. */
export function setupChoicePath(
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string,
  platform: NodeJS.Platform,
): string {
  return path.join(
    path.dirname(defaultAskConfigPath(env, homeDir, platform)),
    "setup.json",
  );
}

async function readSessionStartChoice(
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string,
  platform: NodeJS.Platform,
): Promise<boolean | undefined> {
  try {
    const raw = parseConfigObject(
      await readConfigText(setupChoicePath(env, homeDir, platform)),
    );
    return typeof raw?.sessionStart === "boolean"
      ? raw.sessionStart
      : undefined;
  } catch {
    return undefined;
  }
}

async function saveSessionStartChoice(
  value: boolean,
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  const file = setupChoicePath(env, homeDir, platform);
  try {
    const current = await readConfigText(file);
    const config = parseConfigObject(current);
    if (config === null) return false;
    if (config.sessionStart !== value)
      await writeConfigText(
        file,
        current,
        formatConfigObject(current, { ...config, sessionStart: value }),
      );
    return true;
  } catch {
    // Remembering is a convenience; setup still works without it.
    return false;
  }
}

export interface SetupOptions extends InitOptions {
  readonly cwd?: string;
  /** The Apps page can configure apps for this store without creating grants. */
  readonly existingStoreOnly?: boolean;
  readonly terminal?: {
    readonly input: NodeJS.ReadableStream;
    readonly output: NodeJS.WritableStream;
  } | null;
  readonly platform?: NodeJS.Platform;
  readonly launch?: LaunchCommand;
  readonly runScript?: ScriptRunner;
}

interface ClientTarget {
  readonly id: string;
  readonly name: string;
  /** Folder whose presence means the tool is installed. */
  readonly marker: string;
  readonly configFile: string;
  readonly format: "json" | "toml";
}

type Outcome = "added" | "updated" | "unchanged" | "skipped";

const NOWHERE: OutputStream = { write: () => true };

/**
 * Claude Desktop installed as an MSIX package (the claude.ai download, Microsoft Store
 * and WinGet all are) reads its config from a virtualized folder, not %APPDATA%\Claude.
 * A config written to %APPDATA% is silently ignored there.
 */
function msixClaudeDir(
  homeDir: string,
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  const packages = path.join(
    env.LOCALAPPDATA ?? path.join(homeDir, "AppData", "Local"),
    "Packages",
  );
  try {
    for (const name of readdirSync(packages).sort()) {
      if (!/^Claude_[a-z0-9]+$/iu.test(name)) continue;
      const dir = path.join(packages, name, "LocalCache", "Roaming", "Claude");
      if (existsSync(dir)) return dir;
    }
  } catch {
    // No Packages folder: not an MSIX install.
  }
  return null;
}

/** Where each supported tool keeps its user level MCP config (docs/setup). */
export function clientTargets(
  homeDir: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): ClientTarget[] {
  const desktopDir =
    platform === "win32"
      ? (msixClaudeDir(homeDir, env) ??
        path.join(
          env.APPDATA ?? path.join(homeDir, "AppData", "Roaming"),
          "Claude",
        ))
      : platform === "darwin"
        ? path.join(homeDir, "Library", "Application Support", "Claude")
        : path.join(
            env.XDG_CONFIG_HOME ?? path.join(homeDir, ".config"),
            "Claude",
          );
  const codexDir = env.CODEX_HOME ?? path.join(homeDir, ".codex");
  return [
    {
      id: "claude-desktop",
      name: "Claude Desktop",
      marker: desktopDir,
      configFile: path.join(desktopDir, "claude_desktop_config.json"),
      format: "json",
    },
    {
      id: "claude-code",
      name: "Claude Code",
      marker: path.join(homeDir, ".claude"),
      configFile: path.join(homeDir, ".claude.json"),
      format: "json",
    },
    {
      id: "cursor",
      name: "Grok Build",
      marker: path.join(homeDir, ".cursor"),
      configFile: path.join(homeDir, ".cursor", "mcp.json"),
      format: "json",
    },
    {
      id: "codex",
      // The ChatGPT desktop app shares Codex's config.toml.
      name: "Codex (and the ChatGPT app)",
      marker: codexDir,
      configFile: path.join(codexDir, "config.toml"),
      format: "toml",
    },
    {
      id: "antigravity",
      // The Antigravity app, IDE and CLI share this one file.
      name: "Antigravity",
      marker: path.join(homeDir, ".gemini", "config"),
      configFile: path.join(homeDir, ".gemini", "config", "mcp_config.json"),
      format: "json",
    },
  ];
}

async function exists(target: string): Promise<boolean> {
  return fs.stat(target).then(
    () => true,
    () => false,
  );
}

export async function readOptional(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return null;
    throw error;
  }
}

function serverEntry(
  target: ClientTarget,
  launch: LaunchCommand,
  storePath: string,
) {
  return {
    ...(target.id === "claude-code" ? { type: "stdio" } : {}),
    command: launch.command,
    args: [...launch.args],
    env: { MEMOIR_CLIENT: target.id, MEMOIR_HOME: storePath },
  };
}

/** MEMOIR_CLIENT and MEMOIR_HOME of Memoir's entry in an app config, or null without one. */
export function memoirEntryEnv(
  text: string,
  format: "json" | "toml",
): { readonly client?: string; readonly home?: string } | null {
  const pick = (client: unknown, home: unknown) =>
    typeof client === "string"
      ? { client, ...(typeof home === "string" ? { home } : {}) }
      : null;
  if (format === "json") {
    const config = parseConfigObject(text, false);
    const servers = config?.mcpServers;
    const entry = isJsonObject(servers) ? servers.memoir : undefined;
    const env = isJsonObject(entry) ? entry.env : undefined;
    return isJsonObject(env) ? pick(env.MEMOIR_CLIENT, env.MEMOIR_HOME) : null;
  }
  const fields = readTomlConfig(text, "read")?.fields;
  return pick(fields?.get("env.MEMOIR_CLIENT"), fields?.get("env.MEMOIR_HOME"));
}

/** Update only the fields setup owns, even within the Memoir entry. */
function mergeJson(
  current: string | null,
  entry: ReturnType<typeof serverEntry>,
): { next: string; hasEntry: boolean } | null {
  const config = parseConfigObject(current);
  if (config === null) return null;
  const servers = config.mcpServers === undefined ? {} : config.mcpServers;
  if (!isJsonObject(servers)) return null;
  const existing = servers.memoir === undefined ? {} : servers.memoir;
  if (!isJsonObject(existing) || !hasManagedServerValues(existing)) return null;
  const env = existing.env === undefined ? {} : existing.env;
  if (!isJsonObject(env)) return null;
  const memoir = { ...existing, ...entry, env: { ...env, ...entry.env } };
  const next =
    current !== null && isDeepStrictEqual(memoir, servers.memoir)
      ? current
      : formatConfigObject(current, {
          ...config,
          mcpServers: { ...servers, memoir },
        });
  return { next, hasEntry: Object.hasOwn(servers, "memoir") };
}

async function configure(
  target: ClientTarget,
  launch: LaunchCommand,
  storePath: string,
  dryRun: boolean,
): Promise<{ outcome: Outcome; detail?: string }> {
  let current: string | null;
  let next: string | null;
  let hasEntry: boolean;
  try {
    current = await readConfigText(target.configFile);
    if (target.format === "toml") {
      const config = readTomlConfig(current ?? "");
      next =
        config === null
          ? null
          : formatTomlConfig(config.kept, launch, storePath, current ?? "");
      hasEntry = config?.hasEntry ?? false;
    } else {
      const config = mergeJson(current, serverEntry(target, launch, storePath));
      next = config?.next ?? null;
      hasEntry = config?.hasEntry ?? false;
    }
  } catch {
    current = null;
    next = null;
    hasEntry = false;
  }
  if (next === null) {
    const entry =
      target.format === "toml" ? "[mcp_servers.memoir]" : "mcpServers.memoir";
    return {
      outcome: "skipped",
      detail:
        "could not safely edit the config. It was left untouched. Add or update " +
        entry +
        " manually.",
    };
  }
  if (current === next) return { outcome: "unchanged" };
  if (!dryRun) {
    const backup = `${target.configFile}.memoir-backup`;
    // Keep the original backup across updates to Memoir's own entry.
    const makeBackup =
      current !== null && (!(await exists(backup)) || !hasEntry);
    await writeConfigText(target.configFile, current, next, makeBackup);
  }
  return { outcome: current === null ? "added" : "updated" };
}

// Every skill file Memoir has released, so an update can replace it. Add the new hash when it changes.
const RELEASED_SKILLS = new Set([
  "2f53766409569cc80ed0d6e339891e86f4d4888c8b51e1796a340a566429682e", // 0.2.0
  "9d2102a87907c2841a4901dc70a0e6c668a649a921d69d6bda7a43a34c51f5dc", // 0.2.2
  "605e2f0f63712eedf326c5160c6daecb2040bd97950302b8b4869bfabaef235c", // 0.2.3
  "9b7215207fd0ff5a8213e4a422345d21a13f9d4e9330cd245a60b11f8453ed47", // 0.3.0
  "e180c983091fc8a6ab336c4acf127495ecb5d78ac9348ff36c43b88cd29b2ad1", // 0.4.0
  "8928b53b867ee9d60812a4ef40309fb88418e5c954dcfd3329cce22ceda33640", // 0.4.7
  "a841ff9a36ebbd41aad11d1417210cd1a2238c66278fe1cbfd934b0200606487", // 0.5.5
  "55f4b19ce10f4fda09913f035de812be26a2efc9552007ae2a9bb366dc2ce91f", // 0.5.6
]);

/** False when the user changed the file: setup and disconnect leave those alone. */
export function isReleasedSkill(text: string): boolean {
  return RELEASED_SKILLS.has(sha256Text(text.replace(/\r\n/gu, "\n")));
}

/** D-70: copy the Memoir skill where skill reading tools look; never overwrite a file the user changed. */
async function installSkill(
  homeDir: string,
  found: readonly ClientTarget[],
  dryRun: boolean,
  stdout: OutputStream,
): Promise<void> {
  const ids = new Set(found.map((t) => t.id));
  // Only folders a found tool reads: creating ~/.claude would make setup think Claude Code is installed.
  const folders = [
    ...(ids.has("claude-code") ? [".claude"] : []),
    ...(ids.has("codex") || ids.has("cursor") ? [".agents"] : []),
  ];
  const text = await readOptional(fileURLToPath(SKILL_SOURCE)).catch(
    () => null,
  );
  if (text === null) {
    stdout.write("Skill: not found in this install; skipped\n");
    return;
  }
  for (const folder of folders) {
    const dir = path.join(homeDir, folder, "skills", "memoir");
    const file = path.join(dir, "SKILL.md");
    let verb: string;
    try {
      const current = await readOptional(file);
      if (current === null) {
        if (!dryRun) {
          await fs.mkdir(dir, { recursive: true });
          await writeFileAtomic(file, text);
        }
        verb = dryRun ? "would add" : "added";
      } else if (current.replace(/\r\n/gu, "\n") === text) {
        verb = "already set";
      } else if (isReleasedSkill(current)) {
        if (!dryRun) await writeFileAtomic(file, text);
        verb = dryRun ? "would update" : "updated";
      } else {
        verb = "left as is, since it differs from Memoir's copy";
      }
    } catch {
      verb = "skipped, could not read or write it";
    }
    stdout.write(`Skill: ${verb} (${file})\n`);
  }
}

/**
 * D-121: newer Claude apps run only servers from an uploaded plugin, so write one with
 * this computer's paths (it carries the skill too) and say where to upload it.
 */
async function writeClaudePlugin(
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string,
  platform: NodeJS.Platform,
  launch: LaunchCommand,
  storePath: string,
  dryRun: boolean,
  stdout: OutputStream,
): Promise<void> {
  const plugin = await saveClaudePlugin(launch, storePath, {
    env,
    homeDir,
    platform,
    dryRun,
  }).catch(() => null);
  if (!plugin) {
    stdout.write("Claude plugin: could not complete the save\n");
    return;
  }
  const verb = plugin.upToDate
    ? "already up to date"
    : dryRun
      ? "would write"
      : "written";
  stdout.write(`Claude plugin: ${verb} (${plugin.path})\n`);
  if (plugin.changed && !dryRun) stdout.write(`${CLAUDE_PLUGIN_REUPLOAD}\n`);
  if (plugin.first || plugin.changed)
    stdout.write(
      "  In Claude Desktop, open Settings > Plugins > Add > Upload plugin, pick that file, then quit Claude completely and reopen it.\n",
    );
}

/**
 * PowerShell single quoted string for use inside a double quoted -Command. The outer shell
 * would still expand $, ` and %, PowerShell reads curly quotes as quotes, and Git Bash halves
 * \\, so those go in by character code.
 */
const psQuote = (arg: string) => {
  const text = arg
    .replace(/'/gu, "''")
    .replace(
      /[$`%"\u2018-\u201e]|\\(?=\\)/gu,
      (c) => `'+[char]${c.charCodeAt(0)}+'`,
    );
  return text.includes("'+[char]") ? `('${text}')` : `'${text}'`;
};
const PS_HOOK = ' -NoProfile -NonInteractive -Command "& ';
const quote = (arg: string) => `"${arg.replace(/"/gu, '\\"')}"`;

/** D-77: add or refresh Memoir's SessionStart hook in Claude Code's user settings. */
function sessionHookCommand(
  launch: LaunchCommand,
  storePath: string,
  client: HookClient,
  platform: NodeJS.Platform,
): string {
  const argv = [
    launch.command,
    ...launch.args,
    "context",
    "--hook",
    "--home",
    storePath,
    "--client",
    client,
  ];
  // On Windows, Grok Build runs hooks in PowerShell, and Claude Code in Git Bash or, without
  // it, PowerShell. Only this form runs in all of them. Codex uses cmd.exe, where the plain
  // form works.
  if (platform === "win32" && client !== "codex") {
    // & reads [ ] and ` in a program's path as a pattern, and PowerShell 5.1 lets a trailing \
    // escape the quote it puts around an argument with spaces.
    const [program, ...rest] = argv;
    const literal = program!.replace(/[[\]`]/gu, "`$&");
    const args = rest.map((arg) =>
      /\s/u.test(arg) ? arg.replace(/\\+$/u, "$&$&") : arg,
    );
    return `${system32(POWERSHELL).replaceAll("\\", "/")}${PS_HOOK}${[literal, ...args].map(psQuote).join(" ")}"`;
  }
  return argv.map(quote).join(" ");
}

export type HookClient = "claude-code" | "cursor" | "codex";
type HookOutcome = { outcome: Outcome; file: string; detail?: string };

function hookEntry(client: HookClient, command: string) {
  if (client === "cursor") return { command };
  if (client === "codex")
    return {
      matcher: "startup|resume",
      hooks: [{ type: "command", command, additionalContextLimit: 4000 }],
    };
  return { hooks: [{ type: "command", command }] };
}

type HookChange = "install" | "refresh" | "remove";

function memoirHookCommand(
  group: unknown,
  client: HookClient,
  current: string,
) {
  if (!isJsonObject(group)) return undefined;
  const commands =
    client === "cursor"
      ? [group.command]
      : Array.isArray(group.hooks)
        ? group.hooks.flatMap((hook) =>
            isJsonObject(hook) ? [hook.command] : [],
          )
        : [];
  return commands.find((command): command is string => {
    if (typeof command !== "string") return false;
    if (command === current) return true;
    // Both forms sessionHookCommand writes, for any install path and store.
    const forms = [
      ['"', "", /^"[^"]*"/u],
      [
        "'",
        '"',
        /^\S+powershell\.exe -NoProfile -NonInteractive -Command "& \(?'/iu,
      ],
    ] as const;
    return forms.some(([q, end, start]) => {
      const parts = command.split(
        ` ${q}context${q} ${q}--hook${q} ${q}--home${q} `,
      );
      return (
        parts.length === 2 &&
        start.test(command) &&
        /[\\/](?:main\.js|memoir(?:\.exe)?)["']\)?$/iu.test(parts[0]!) &&
        /^\(?["']/u.test(parts[1]!) &&
        parts[1]!.endsWith(` ${q}--client${q} ${q}${client}${q}${end}`)
      );
    });
  });
}

/** The user settings file that holds a tool's session start hooks. */
export function hookFile(
  client: HookClient,
  homeDir: string,
  env: Readonly<Record<string, string | undefined>>,
): string {
  if (client === "claude-code")
    return path.join(homeDir, ".claude", "settings.json");
  const dir =
    client === "codex"
      ? (env.CODEX_HOME ?? path.join(homeDir, ".codex"))
      : path.join(homeDir, ".cursor");
  return path.join(dir, "hooks.json");
}

export async function editSessionHook(
  file: string,
  client: HookClient,
  launch: LaunchCommand,
  storePath: string,
  dryRun: boolean,
  change: HookChange,
  platform: NodeJS.Platform,
): Promise<HookOutcome> {
  const remove = change === "remove";
  const event = client === "cursor" ? "sessionStart" : "SessionStart";
  const command = sessionHookCommand(launch, storePath, client, platform);
  const entry = hookEntry(client, command);
  const skipped: HookOutcome = {
    outcome: "skipped",
    file,
    detail:
      "could not safely edit the settings. They were left untouched. " +
      (remove
        ? `Remove the Memoir hook manually from hooks.${event}.`
        : `Add or update the Memoir hook manually in hooks.${event}.\n${JSON.stringify(entry)}`),
  };
  let current: string | null;
  try {
    current = await readConfigText(file);
  } catch {
    return skipped;
  }
  if (change !== "install" && current === null)
    return { outcome: "unchanged", file };
  const config = parseConfigObject(current);
  if (config === null) return skipped;
  const hooks = config.hooks === undefined ? {} : config.hooks;
  if (!isJsonObject(hooks)) return skipped;
  const groups = hooks[event] === undefined ? [] : hooks[event];
  if (!Array.isArray(groups)) return skipped;
  if (
    client === "cursor" &&
    config.version !== undefined &&
    config.version !== 1
  )
    return skipped;

  const nextGroups = [...groups];
  let index = -1;
  for (const [i, group] of groups.entries()) {
    const oldCommand = memoirHookCommand(group, client, command);
    if (oldCommand === undefined) continue;
    // A group can contain custom metadata or additional commands. Only replace
    // or remove a whole group when it matches exactly what setup wrote.
    if (
      index !== -1 ||
      !isDeepStrictEqual(group, hookEntry(client, oldCommand))
    )
      return skipped;
    index = i;
  }
  if (change === "refresh" && index === -1)
    return { outcome: "unchanged", file };
  if (remove ? index === -1 : isDeepStrictEqual(groups[index], entry))
    return { outcome: "unchanged", file };
  if (remove) nextGroups.splice(index, 1);
  else if (index === -1) nextGroups.push(entry);
  else nextGroups[index] = entry;

  const next = {
    ...config,
    ...(client === "cursor" && !remove && config.version === undefined
      ? { version: 1 }
      : {}),
    hooks: { ...hooks, [event]: nextGroups },
  };
  if (!dryRun) {
    await writeConfigText(
      file,
      current,
      formatConfigObject(current, next),
      true,
    );
  }
  return { outcome: current === null ? "added" : "updated", file };
}

export type VerifyResult =
  { readonly ok: true } | { readonly ok: false; readonly detail: string };

/**
 * Save a note as `clientA` and find it as `clientB` through the real tool path,
 * in a throwaway store under os.tmpdir(). The user's store is never opened.
 */
export async function verifyCrossToolRoundtrip(
  clientA: string,
  clientB: string,
): Promise<VerifyResult> {
  // Loaded here so plain `memoir setup` does not pay for the index and safety code.
  const [{ ToolContext }, { dispatchToolCall }, { MEMORY_NOTICE }, git] =
    await Promise.all([
      import("../tools/context.js"),
      import("../tools/dispatch.js"),
      import("../tools/render-memory.js"),
      import("../git/index.js"),
    ]);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-verify-"));
  const previous = process.env.MEMOIR_CLIENT;
  const project = "memoir-verify";
  const marker = `check${randomBytes(6).toString("hex")}`;
  const rule = '    read: true\n    write: true\n    projects: ["*"]\n';
  const contexts: InstanceType<typeof ToolContext>[] = [];
  const open = (client: string) => {
    // The tool layer reads MEMOIR_CLIENT from process.env, so each simulated client sets it before opening; the original value is restored after.
    process.env.MEMOIR_CLIENT = client;
    const context = new ToolContext(
      root,
      undefined,
      git.createStoreGit({ stderr: () => {} }),
    );
    contexts.push(context);
    return context;
  };
  try {
    await fs.writeFile(
      path.join(root, "permissions.yaml"),
      `version: 1\ndefaults:\n  read: false\n  write: false\n  projects: []\nclients:\n  ${clientA}:\n${rule}  ${clientB}:\n${rule}`,
    );
    const saved = await dispatchToolCall(open(clientA), "save_memory", {
      project,
      content: `Memoir setup check ${marker}, saved by ${clientA}.`,
    });
    if ("isError" in saved && saved.isError)
      return {
        ok: false,
        detail: `save as ${clientA}: ${saved.content[0]?.text}`,
      };
    const id = (saved.structuredContent as { id?: unknown }).id;
    const found = await dispatchToolCall(open(clientB), "search_memory", {
      query: marker,
      project,
    });
    if ("isError" in found && found.isError)
      return {
        ok: false,
        detail: `search as ${clientB}: ${found.content[0]?.text}`,
      };
    const result = found.structuredContent as {
      notice?: unknown;
      results?: { id?: unknown; writer?: unknown }[];
    };
    const hit = result.results?.find((r) => r.id === id);
    if (hit === undefined)
      return {
        ok: false,
        detail: `${clientB} could not find the note ${clientA} saved`,
      };
    if (hit.writer !== clientA)
      return {
        ok: false,
        detail: `writer was ${String(hit.writer)}, expected ${clientA}`,
      };
    if (result.notice !== MEMORY_NOTICE)
      return {
        ok: false,
        detail: "search results were not marked as stored data",
      };
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (previous === undefined) delete process.env.MEMOIR_CLIENT;
    else process.env.MEMOIR_CLIENT = previous;
    await Promise.all(contexts.map((c) => c.close().catch(() => {})));
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

function scopeText(
  enabled: boolean,
  wildcard: boolean,
  projects: ReadonlySet<string>,
): string {
  if (!enabled) return "nothing";
  if (wildcard) return "all projects";
  if (projects.size === 0) return "no projects";
  return [...projects].sort().join(", ");
}

function clientAccessText(permission: ClientPermission): string {
  const writeWildcard = permission.writeWildcard ?? permission.wildcard;
  const writeProjects = permission.writeProjects ?? permission.projects;
  if (
    permission.read &&
    permission.wildcard &&
    permission.write &&
    writeWildcard
  )
    return "can read and save notes in all projects";
  return `read ${scopeText(permission.read, permission.wildcard, permission.projects)}; write ${scopeText(permission.write, writeWildcard, writeProjects)}`;
}

function templateAccessText(access: PermissionsTemplateAccess): string {
  if (access.fullAccess !== false)
    return "can read and save notes in all projects";
  if (access.project === undefined) return "read global; write nothing";
  return `read ${access.project}, global; write ${access.project}`;
}

function defaultsGrantAccess({ defaults }: PermissionsPolicy): boolean {
  return (
    (defaults.read && (defaults.wildcard || defaults.projects.size > 0)) ||
    (defaults.write &&
      ((defaults.writeWildcard ?? defaults.wildcard) ||
        (defaults.writeProjects ?? defaults.projects).size > 0))
  );
}

async function chooseApps(
  targets: ClientTarget[],
  terminal: NonNullable<SetupOptions["terminal"]>,
): Promise<ClientTarget[]> {
  const prompt = readline.createInterface(terminal);
  const lines = prompt[Symbol.asyncIterator]();
  let closed = false;
  prompt.once("close", () => (closed = true));
  // Asks again after a typo. Input that ends cancels, since missing input is not consent.
  const ask = async (question: string, answers: readonly string[]) => {
    prompt.setPrompt(question);
    while (!closed) {
      prompt.prompt();
      const line = await lines.next();
      if (line.done) return undefined;
      const answer = line.value.trim().toLowerCase();
      if (answers.includes(answer)) return answer;
    }
    return undefined;
  };
  try {
    const answer = await ask(
      "Press Enter to connect these apps, C to choose per app, or Q to cancel: ",
      ["", "c", "q"],
    );
    if (answer === "") return targets;
    if (answer !== "c") return [];
    const selected: ClientTarget[] = [];
    for (const target of targets) {
      const choice = await ask(`Connect ${target.name}? [y/N, Q to cancel] `, [
        "",
        "n",
        "no",
        "q",
        "y",
        "yes",
      ]);
      if (choice === undefined || choice === "q") return [];
      if (choice === "y" || choice === "yes") selected.push(target);
    }
    return selected;
  } finally {
    prompt.close();
  }
}

/** Run `memoir setup` with consent before creating grants or writing app settings. */
export async function runSetup(
  args: readonly string[],
  options?: SetupOptions,
): Promise<number> {
  const env = options?.env ?? process.env;
  const homeDir = options?.homeDir ?? os.homedir();
  const stdout = options?.stdout ?? process.stdout;
  const stderr = options?.stderr ?? process.stderr;
  const platform = options?.platform ?? process.platform;
  const launch = options?.launch ?? currentLaunchCommand();

  let dryRun: boolean;
  let skill: boolean;
  let scoped: boolean;
  let verify: boolean;
  let yes: boolean;
  let refresh: boolean;
  let explicitHooks: boolean | undefined;
  const rememberHookChoice = async (choice: boolean) => {
    if (!(await saveSessionStartChoice(choice, env, homeDir, platform))) {
      stdout.write(
        "Session start preference was kept untouched. To remember this choice, update sessionStart manually in " +
          setupChoicePath(env, homeDir, platform) +
          ".\n",
      );
    }
  };
  try {
    const { values } = parseArgs({
      args: [...args],
      options: {
        "dry-run": { type: "boolean" },
        "no-skill": { type: "boolean" },
        "no-session-start": { type: "boolean" },
        scoped: { type: "boolean" },
        hooks: { type: "boolean" },
        verify: { type: "boolean" },
        yes: { type: "boolean" },
        refresh: { type: "boolean" },
      },
      strict: true,
      allowPositionals: false,
    });
    dryRun = values["dry-run"] ?? false;
    verify = (values.verify ?? false) && !dryRun;
    skill = !(values["no-skill"] ?? false);
    yes = values.yes ?? false;
    refresh = values.refresh ?? false;
    explicitHooks =
      values["no-session-start"] === true
        ? false
        : values.hooks === true
          ? true
          : undefined;
    scoped = values.scoped ?? false;
  } catch (error) {
    const first =
      error instanceof Error ? error.message.split(/\r?\n/u, 1)[0] : "";
    stderr.write(`[memoir] INVALID_INPUT: ${first || "Invalid arguments."}\n`);
    return 1;
  }

  const storePath = resolveStorePath(env, homeDir);
  const targets = clientTargets(homeDir, env, platform);
  const configuredHere = async (target: ClientTarget) => {
    const config = await readOptional(target.configFile).catch(() => null);
    const entry =
      config === null ? null : memoirEntryEnv(config, target.format);
    return (
      entry?.client === target.id &&
      path.relative(
        storePath,
        resolveStorePath({ MEMOIR_HOME: entry.home }, homeDir),
      ) === ""
    );
  };
  let found: ClientTarget[] = [];
  for (const target of targets) {
    if (!(await exists(target.marker))) continue;
    if (refresh && !(await configuredHere(target))) continue;
    found.push(target);
  }
  if (found.length === 0) {
    if (refresh) {
      stdout.write(
        "No apps to refresh for this store. Run memoir setup to connect apps.\n",
      );
      return 0;
    }
    stderr.write(
      `[memoir] No supported tools found (${targets.map((t) => t.name).join(", ")}). Install one, or use memoir init --client <id> and add the printed config by hand.\n`,
    );
    return 1;
  }

  const existingStoreOnly = refresh || options?.existingStoreOnly === true;
  const permPath = permissionsFilePath(storePath);
  let permText: string | null;
  try {
    permText = await readOptional(permPath);
  } catch {
    stderr.write(
      `[memoir] Could not read ${permPath}. Check the file and try again.\n`,
    );
    return 1;
  }
  if (permText === null) {
    if (
      (await exists(path.join(storePath, "projects"))) ||
      (await exists(path.join(storePath, "review")))
    ) {
      stderr.write(
        `[memoir] The store is missing ${permPath}. Restore it before connecting apps.\n`,
      );
      return 1;
    }
    if (existingStoreOnly) {
      (refresh ? stdout : stderr).write(
        "No existing store. Run memoir setup in a terminal to connect apps.\n",
      );
      return refresh ? 0 : 1;
    }
  }
  const parsed = permText === null ? null : parsePermissions(permText);
  if (parsed?.ok === false) {
    stderr.write(`[memoir] ${permPath} is invalid. Fix it and try again.\n`);
    return 1;
  }
  const policy = parsed?.policy;
  if (policy && defaultsGrantAccess(policy)) {
    const blocked = found.filter((target) => !policy.clients.has(target.id));
    found = found.filter((target) => policy.clients.has(target.id));
    if (blocked.length > 0)
      stderr.write(
        `[memoir] Add explicit entries in permissions.yaml before connecting ${new Intl.ListFormat("en").format(blocked.map((target) => target.name))}. This store gives access to unlisted apps by default.\n`,
      );
    if (found.length === 0) return 1;
  }

  // D-88: full access by default, so saving works in every repo; --scoped narrows a new store.
  const detected =
    scoped && permText === null
      ? await detectProject(storePath, [
          {
            folder: options?.cwd ?? process.cwd(),
            explicit: true,
            source: "setup folder",
          },
        ])
      : null;
  const access: PermissionsTemplateAccess =
    !scoped || detected === null
      ? { fullAccess: true }
      : {
          fullAccess: false,
          ...(detected.ok ? { project: detected.project } : {}),
        };
  // The saved answer keeps an earlier opt-out in effect on future runs.
  const savedHooks = await readSessionStartChoice(env, homeDir, platform);
  const hooks = explicitHooks ?? savedHooks ?? true;
  stdout.write(
    `${permText === null ? "New store" : "Existing store"} at ${storePath}\nAccess each connected app will get:\n`,
  );
  for (const target of found) {
    const grant = policy?.clients.get(target.id);
    const text = grant
      ? clientAccessText(grant)
      : policy
        ? "needs your approval in Memoir Review"
        : templateAccessText(access);
    stdout.write(`  ${target.name}: ${text}\n`);
  }
  if (permText === null && !scoped)
    stdout.write(
      "To limit access to the current project, run memoir setup --scoped.\n",
    );
  if (detected?.ok)
    stdout.write(`Current project for this setup: ${detected.project}\n`);
  if (detected && !detected.ok)
    stdout.write(
      "Current project: none detected, so new apps can read global but get no project write access.\n",
    );
  stdout.write(
    refresh && hooks
      ? "Session start: refreshing any existing Memoir hooks.\n"
      : hooks
        ? "Session start: supported apps load your global rules (--no-session-start turns this off).\n"
        : "Session start: global rules are off (--hooks turns them on).\n",
  );
  stdout.write(
    "Memoir stores your notes on this computer. When a connected app reads a note, that app may send it to its model provider.\n",
  );
  if (!dryRun && !yes && !existingStoreOnly) {
    const terminal =
      options?.terminal !== undefined
        ? options.terminal
        : process.stdin.isTTY === true && process.stdout.isTTY === true
          ? { input: process.stdin, output: process.stdout }
          : undefined;
    if (!terminal) {
      stderr.write(
        "[memoir] Setup needs a terminal for consent. Run memoir setup in a terminal or pass --yes for unattended setup.\n",
      );
      return 1;
    }
    found = await chooseApps(found, terminal);
    if (found.length === 0) {
      stdout.write("Setup canceled. No changes made.\n");
      return 0;
    }
    // The user may have left this prompt open while editing the policy.
    if (
      !(await readOptional(permPath).then(
        (text) => text === permText,
        () => false,
      ))
    ) {
      stderr.write(
        "[memoir] Permissions changed during setup. Run memoir setup again.\n",
      );
      return 1;
    }
  }

  if (permText === null) {
    if (dryRun) {
      stdout.write(`Would create the store at ${storePath}
`);
    } else {
      const code = await runInit(
        found.flatMap((t) => ["--client", t.id]),
        {
          ...options,
          access,
          env: { ...env, MEMOIR_HOME: storePath },
          homeDir,
          stdout: NOWHERE,
          stderr,
        },
      );
      if (code !== 0) return code;
      stdout.write(`Created the store at ${storePath}
`);
    }
  } else {
    const missing = found.filter((t) => !policy?.clients.has(t.id));
    stdout.write("Permissions: existing permissions.yaml left unchanged\n");
    if (missing.length > 0) {
      stderr.write(
        `[memoir] Found but not allowed yet: ${missing.map((t) => t.name).join(", ")}. Run memoir ui and click Allow in Review, or add them to permissions.yaml.\n`,
      );
    }
  }

  if (explicitHooks !== undefined && !dryRun)
    await rememberHookChoice(explicitHooks);

  let failed = false;
  const restart: string[] = [];
  // Apps set up here, for the first handoff prompts.
  const configured: ClientTarget[] = [];
  for (const target of found) {
    let result: { outcome: Outcome; detail?: string };
    try {
      result = await configure(target, launch, storePath, dryRun);
    } catch {
      result = {
        outcome: "skipped",
        detail: "could not read or write the config",
      };
    }
    const verb = {
      added: dryRun ? "would add" : "added",
      updated: dryRun ? "would update" : "updated",
      unchanged: "already set",
      skipped: "skipped",
    }[result.outcome];
    stdout.write(
      `${target.name}: ${verb} (${target.configFile})${result.detail ? `: ${result.detail}` : ""}\n`,
    );
    if (result.outcome === "skipped") {
      failed = true;
      const snippet =
        target.format === "toml"
          ? formatTomlConfig("", launch, storePath)
          : formatConfigObject(null, {
              mcpServers: { memoir: serverEntry(target, launch, storePath) },
            });
      if (snippet !== null)
        stdout.write(`Merge this entry into the existing config.\n${snippet}`);
    } else configured.push(target);
    if (result.outcome === "added" || result.outcome === "updated")
      restart.push(target.name);
  }
  if (skill) await installSkill(homeDir, found, dryRun, stdout);
  if (found.some((t) => t.id === "claude-desktop"))
    await writeClaudePlugin(
      env,
      homeDir,
      platform,
      launch,
      storePath,
      dryRun,
      stdout,
    );
  const supported = found.filter((t) =>
    ["claude-code", "cursor", "codex"].includes(t.id),
  );
  const applyHook = (
    client: HookClient,
    change: HookChange,
    detail: string,
  ) => {
    const file = hookFile(client, homeDir, env);
    return editSessionHook(
      file,
      client,
      launch,
      storePath,
      dryRun,
      change,
      platform,
    ).catch(() => ({ outcome: "skipped" as const, file, detail }));
  };
  if (hooks) {
    const change = refresh ? "refresh" : "install";
    for (const target of supported) {
      const hook = await applyHook(
        target.id as HookClient,
        change,
        "could not read or write the settings",
      );
      const verb = {
        added: dryRun ? "would add" : "added",
        updated: dryRun ? "would update" : "updated",
        unchanged: refresh ? "unchanged" : "already set",
        skipped: "skipped",
      }[hook.outcome];
      stdout.write(
        `Session hook (${target.id}): ${verb} (${hook.file})${hook.detail ? `: ${hook.detail}` : ""}` +
          String.fromCharCode(10),
      );
      if (hook.outcome === "skipped") failed = true;
      // Codex skips a new or changed hook until the user approves it.
      if (
        target.id === "codex" &&
        !dryRun &&
        (hook.outcome === "added" || hook.outcome === "updated")
      )
        stdout.write(
          "Codex skips this hook until you trust it: run /hooks in Codex, or open Settings > Hooks in the desktop app.\n",
        );
    }
    if (found.some((t) => t.id === "claude-desktop"))
      stdout.write(
        "Session hook: Claude Desktop has no session-start hook; nothing was installed for it" +
          String.fromCharCode(10),
      );
    if (supported.length === 0)
      stdout.write(
        "Session hook: no tool with a session-start hook was found" +
          String.fromCharCode(10),
      );
  } else {
    let skipped = false;
    for (const target of supported) {
      const hook = await applyHook(
        target.id as HookClient,
        "remove",
        "could not edit the settings. Remove the Memoir hook manually.",
      );
      if (hook.outcome === "updated" || hook.outcome === "added")
        stdout.write(
          `Session hook (${target.id}): ${dryRun ? "would remove" : "removed"}\n`,
        );
      if (hook.outcome === "skipped") {
        skipped = true;
        failed = true;
        stdout.write(
          `Session hook (${target.id}): skipped (${hook.file}): ${hook.detail}\n`,
        );
      }
    }
    if (!skipped) stdout.write("Session hook: off\n");
  }
  if (platform === "win32") {
    const lnks = shortcutPaths(homeDir, env);
    if (lnks.length > 0) {
      if (dryRun) stdout.write(`Memoir icon: would add (${lnks.join(", ")})\n`);
      else
        await (options?.runScript ?? runPowerShell)(
          shortcutScript(launch, storePath, lnks),
        ).then(
          () =>
            stdout.write(
              "Memoir icon: added to the Start menu and desktop. Click it to open Memoir.\n",
            ),
          () => stdout.write("Memoir icon: skipped, run memoir ui instead\n"),
        );
    }
  }
  const launchers = launcherFiles(launch, storePath, homeDir, platform);
  if (launchers.length > 0) {
    const where =
      platform === "darwin" ? "Applications (Memoir.app)" : "your app menu";
    if (dryRun) stdout.write(`Memoir icon: would add to ${where}\n`);
    else {
      try {
        for (const file of launchers) {
          await fs.mkdir(path.dirname(file.path), { recursive: true });
          await fs.writeFile(file.path, file.content, { mode: file.mode });
          await fs.chmod(file.path, file.mode);
        }
        stdout.write(
          `Memoir icon: added to ${where}. Click it to open Memoir.\n`,
        );
      } catch {
        stdout.write("Memoir icon: skipped, run memoir ui instead\n");
      }
    }
  }
  if (restart.length > 0 && !dryRun) {
    stdout.write(
      `\nRestart ${new Intl.ListFormat("en").format(restart)} to load Memoir.\n`,
    );
  }
  if (found.some((t) => t.id === "codex"))
    stdout.write(
      "In the ChatGPT app, Memoir works in Codex threads, which run on your PC. Normal chats run online and can't reach it; use memoir context there.\n",
    );
  if (verify) {
    const clientA = found[0].id;
    const clientB = found[1]?.id ?? "verify-reader";
    const check = await verifyCrossToolRoundtrip(clientA, clientB);
    if (check.ok) {
      stdout.write(
        `Verification: passed (saved as ${clientA}, read as ${clientB} in an isolated check; your store was not modified).\n` +
          // This runs Memoir's own code, so it cannot prove an app loaded its config.
          `This checks Memoir itself, not your apps. To check them, restart them, tell one "save a Memoir note: verify test", then ask another to "search Memoir for verify test".\n`,
      );
    } else {
      stderr.write(`[memoir] Verification failed: ${check.detail}\n`);
      failed = true;
    }
  }
  // An update can outdate the index. Rebuild it now, or doctor and timeline stop until
  // an app starts. Never a reason to call the update failed.
  if (refresh && !dryRun)
    await readIndex(storePath, null, () => null).catch(() => null);
  if (dryRun || refresh) return failed ? 1 : 0;
  // Init may have created the policy during this setup.
  const policyText = await readOptional(permPath).catch(() => null);
  const parsedPolicy =
    policyText === null ? null : parsePermissions(policyText);
  const grants = parsedPolicy?.ok ? parsedPolicy.policy.clients : null;
  const candidates = [];
  // Choosing which apps to edit does not disconnect previously configured apps.
  for (const target of targets) {
    const { id, name } = target;
    const grant = grants?.get(id);
    if (!grant) continue;
    if (!configured.includes(target) && !(await configuredHere(target)))
      continue;
    const contact = await readContact(storePath, id);
    candidates.push({ id, name, ...permissionScopes(grant), ...contact });
  }
  const lines = firstHandoffLines(planFirstHandoff(candidates));
  if (lines.length > 0)
    stdout.write(`\nTry your first handoff:\n${lines.join("\n")}\n`);
  return failed ? 1 : 0;
}
