import { randomBytes } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readContact } from "../store/contacts.js";
import { defaultAskConfigPath } from "../ui/ask/settings.js";
import {
  firstHandoffLines,
  permissionScopes,
  planFirstHandoff,
} from "../ui/first-handoff.js";
import { CLAUDE_PLUGIN_REUPLOAD, saveClaudePlugin } from "./claude-plugin.js";
import readline from "node:readline/promises";
import { isDeepStrictEqual, parseArgs } from "node:util";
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
    const raw = JSON.parse(
      await fs.readFile(setupChoicePath(env, homeDir, platform), "utf8"),
    ) as { sessionStart?: unknown };
    return typeof raw.sessionStart === "boolean" ? raw.sessionStart : undefined;
  } catch {
    return undefined;
  }
}

async function saveSessionStartChoice(
  value: boolean,
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string,
  platform: NodeJS.Platform,
): Promise<void> {
  const file = setupChoicePath(env, homeDir, platform);
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await writeFileAtomic(file, `${JSON.stringify({ sessionStart: value })}\n`);
  } catch {
    // Remembering is a convenience; setup still works without it.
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

/**
 * Parses an app's JSON settings. Windows editors often save a UTF-8 BOM, which
 * JSON.parse rejects, and some apps ship the file empty; both are fine here.
 */
export function parseJsonSettings(text: string | null): unknown {
  const body = (text ?? "").replace(/^\uFEFF/u, "");
  return body.trim() === "" ? {} : (JSON.parse(body) as unknown);
}

function holdsMemoirEntry(text: string, format: "json" | "toml"): boolean {
  if (format === "toml")
    return stripMemoirToml(text).length !== text.split(/\r?\n/u).length;
  try {
    const servers = (parseJsonSettings(text) as { mcpServers?: unknown })
      ?.mcpServers;
    return (
      typeof servers === "object" && servers !== null && "memoir" in servers
    );
  } catch {
    return false;
  }
}

function serverEntry(
  target: ClientTarget,
  launch: LaunchCommand,
  storePath: string,
): Record<string, unknown> {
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
    try {
      const env = (
        JSON.parse(text.replace(/^\uFEFF/u, "")) as {
          mcpServers?: { memoir?: { env?: Record<string, unknown> } };
        }
      )?.mcpServers?.memoir?.env;
      return env ? pick(env.MEMOIR_CLIENT, env.MEMOIR_HOME) : null;
    } catch {
      return null;
    }
  }
  // Memoir's lines are the ones stripMemoirToml drops; kept lines are a subsequence.
  const kept = stripMemoirToml(text);
  const memoir: string[] = [];
  let k = 0;
  for (const line of text.split(/\r?\n/u)) {
    if (k < kept.length && kept[k] === line) k += 1;
    else memoir.push(line);
  }
  const value = (key: string): string | undefined => {
    const m = new RegExp(
      `\\b${key}\\s*=\\s*("(?:[^"\\\\]|\\\\.)*"|'[^']*')`,
      "u",
    ).exec(memoir.join("\n"));
    if (!m) return undefined;
    try {
      return m[1]!.startsWith('"')
        ? (JSON.parse(m[1]!) as string)
        : m[1]!.slice(1, -1);
    } catch {
      return undefined;
    }
  };
  return pick(value("MEMOIR_CLIENT"), value("MEMOIR_HOME"));
}

/** Returns the new file text, or null when `current` can't be merged safely. */
function mergeJson(
  current: string | null,
  entry: Record<string, unknown>,
): string | null {
  let config: unknown;
  try {
    config = parseJsonSettings(current);
  } catch {
    return null;
  }
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    return null;
  }
  const root = config as Record<string, unknown>;
  const servers = root.mcpServers ?? {};
  if (
    typeof servers !== "object" ||
    servers === null ||
    Array.isArray(servers)
  ) {
    return null;
  }
  const merged = { ...root, mcpServers: { ...servers, memoir: entry } };
  return `${JSON.stringify(merged, null, 2)}\n`;
}

function tomlString(value: string): string {
  return !value.includes("'") && !/[\x00-\x1f\x7f]/u.test(value)
    ? `'${value}'`
    : JSON.stringify(value);
}

const MEMOIR_KEY = `(?:memoir|"memoir"|'memoir')`;
const MEMOIR_TABLE_RE = new RegExp(
  `^\\s*\\[\\s*mcp_servers\\s*\\.\\s*${MEMOIR_KEY}\\s*(?:\\..*)?\\]\\s*(?:#.*)?$`,
  "u",
);
// An inline (`memoir = { ... }`) or dotted (`memoir.command = ...`) key under
// [mcp_servers], or a dotted `mcp_servers.memoir...` key before any table.
const MEMOIR_INLINE_RE = new RegExp(`^\\s*${MEMOIR_KEY}\\s*[.=]`, "u");
const ROOT_MEMOIR_RE = new RegExp(
  `^\\s*mcp_servers\\s*\\.\\s*${MEMOIR_KEY}\\s*[.=]`,
  "u",
);
const SERVERS_TABLE_RE = /^\s*\[\s*mcp_servers\s*\]\s*(?:#.*)?$/u;
const ANY_TABLE_RE = /^\s*\[/u;

/** Open minus closed brackets on a TOML line, outside strings and comments. */
function bracketDepth(line: string): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote !== null) {
      if (quote === '"' && ch === "\\") i += 1;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "#") break;
    else if (ch === "[" || ch === "{") depth += 1;
    else if (ch === "]" || ch === "}") depth -= 1;
  }
  return depth;
}

/** A Codex config's lines without Memoir's tables, inline entry or dotted keys. */
export function stripMemoirToml(current: string): string[] {
  const kept: string[] = [];
  let inMemoir = false;
  let inServers = false;
  let inRoot = true;
  let skipDepth = 0;
  for (const line of current.split(/\r?\n/u)) {
    // The rest of a multi line array or table that belongs to a dropped key.
    if (skipDepth > 0) {
      skipDepth += bracketDepth(line);
      continue;
    }
    if (ANY_TABLE_RE.test(line)) {
      inRoot = false;
      inMemoir = MEMOIR_TABLE_RE.test(line);
      inServers = SERVERS_TABLE_RE.test(line);
    }
    if (inMemoir) continue;
    if (
      (inServers && MEMOIR_INLINE_RE.test(line)) ||
      (inRoot && ROOT_MEMOIR_RE.test(line))
    ) {
      skipDepth = Math.max(0, bracketDepth(line));
      continue;
    }
    kept.push(line);
  }
  return kept;
}

/** Replaces Memoir's tables in a Codex config and keeps every other line. */
function mergeToml(
  current: string | null,
  launch: LaunchCommand,
  storePath: string,
): string {
  const body = stripMemoirToml(current ?? "")
    .join("\n")
    .trimEnd();
  const block = [
    "[mcp_servers.memoir]",
    `command = ${tomlString(launch.command)}`,
    `args = [${launch.args.map(tomlString).join(", ")}]`,
    `env = { MEMOIR_CLIENT = "codex", MEMOIR_HOME = ${tomlString(storePath)} }`,
  ].join("\n");
  return `${body === "" ? "" : `${body}\n\n`}${block}\n`;
}

async function configure(
  target: ClientTarget,
  launch: LaunchCommand,
  storePath: string,
  dryRun: boolean,
): Promise<{ outcome: Outcome; detail?: string }> {
  const current = await readOptional(target.configFile);
  const next =
    target.format === "toml"
      ? mergeToml(current, launch, storePath)
      : mergeJson(current, serverEntry(target, launch, storePath));
  if (next === null) {
    return {
      outcome: "skipped",
      detail: "config is not a JSON object; left untouched",
    };
  }
  if (current !== null) {
    const same =
      target.format === "toml"
        ? current.replace(/\r\n/gu, "\n") === next
        : current.replace(/^\uFEFF/u, "").trim() !== "" &&
          isDeepStrictEqual(parseJsonSettings(current), JSON.parse(next));
    if (same) return { outcome: "unchanged" };
  }
  if (!dryRun) {
    await fs.mkdir(path.dirname(target.configFile), { recursive: true });
    const backup = `${target.configFile}.memoir-backup`;
    // The backup is the file as it was before Memoir (docs/setup: restore it to
    // undo), so a rerun that only updates Memoir's own entry keeps it.
    if (
      current !== null &&
      (!(await exists(backup)) || !holdsMemoirEntry(current, target.format))
    ) {
      await fs.copyFile(target.configFile, backup);
    }
    await writeFileAtomic(target.configFile, next);
  }
  return { outcome: current === null ? "added" : "updated" };
}

// Same relative path from src/cli and dist/cli; the skill folder ships in the package.
export const SKILL_SOURCE = new URL(
  "../../skill/memoir/SKILL.md",
  import.meta.url,
);

/** D-70: copy the Memoir skill where skill reading tools look; never overwrite a different file. */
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

const quote = (arg: string) => `"${arg.replace(/"/gu, '\\"')}"`;

/** D-77: add or refresh Memoir's SessionStart hook in Claude Code's user settings. */
function sessionHookCommand(
  launch: LaunchCommand,
  storePath: string,
  client: string,
): string {
  return [
    launch.command,
    ...launch.args,
    "context",
    "--hook",
    "--home",
    storePath,
    "--client",
    client,
  ]
    .map(quote)
    .join(" ");
}

function isMemoirHookEntry(value: unknown): boolean {
  return JSON.stringify(value).includes('context\\" \\"--hook');
}

type HookChange = "install" | "refresh" | "remove";

export async function installNativeHook(
  file: string,
  client: "cursor" | "codex",
  launch: LaunchCommand,
  storePath: string,
  dryRun: boolean,
  change: HookChange = "install",
): Promise<{ outcome: Outcome; file: string; detail?: string }> {
  const remove = change === "remove";
  const command = sessionHookCommand(launch, storePath, client);
  const current = await readOptional(file);
  let config: Record<string, unknown>;
  try {
    const parsed: unknown = parseJsonSettings(current);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      throw new Error();
    config = parsed as Record<string, unknown>;
  } catch {
    return {
      outcome: "skipped",
      file,
      detail: "settings are not a JSON object; left untouched",
    };
  }
  const hooks = (config.hooks ?? {}) as Record<string, unknown>;
  if (typeof hooks !== "object" || Array.isArray(hooks))
    return {
      outcome: "skipped",
      file,
      detail: "hooks is not an object; left untouched",
    };
  const event = client === "cursor" ? "sessionStart" : "SessionStart";
  const groups = Array.isArray(hooks[event])
    ? [...(hooks[event] as unknown[])]
    : [];
  const kept = groups.filter((group) => !isMemoirHookEntry(group));
  const entry =
    client === "cursor"
      ? { command }
      : {
          matcher: "startup|resume",
          hooks: [{ type: "command", command, additionalContextLimit: 4000 }],
        };
  if (change !== "install" && kept.length === groups.length)
    return { outcome: "unchanged", file };
  if (
    !remove &&
    kept.length !== groups.length &&
    JSON.stringify(groups.find(isMemoirHookEntry)) === JSON.stringify(entry)
  )
    return { outcome: "unchanged", file };
  const nextGroups = remove ? kept : [...kept, entry];
  const nextConfig: Record<string, unknown> = {
    ...config,
    hooks: { ...hooks, [event]: nextGroups },
  };
  if (client === "cursor") nextConfig.version = 1;
  if (!dryRun) {
    if (current !== null)
      await fs.copyFile(file, `${file}.memoir-backup`).catch(() => {});
    await fs.mkdir(path.dirname(file), { recursive: true });
    await writeFileAtomic(
      file,
      `${JSON.stringify(nextConfig, null, 2)}
`,
    );
  }
  return { outcome: current === null ? "added" : "updated", file };
}

export async function installHook(
  homeDir: string,
  launch: LaunchCommand,
  storePath: string,
  dryRun: boolean,
  change: HookChange = "install",
): Promise<{ outcome: Outcome; file: string; detail?: string }> {
  const remove = change === "remove";
  const file = path.join(homeDir, ".claude", "settings.json");
  const command = sessionHookCommand(launch, storePath, "claude-code");
  const current = await readOptional(file);
  let settings: Record<string, unknown>;
  try {
    const parsed: unknown = parseJsonSettings(current);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      throw new Error();
    settings = parsed as Record<string, unknown>;
  } catch {
    return {
      outcome: "skipped",
      file,
      detail: "settings are not a JSON object; left untouched",
    };
  }
  const hooks = (settings.hooks ?? {}) as Record<string, unknown>;
  if (typeof hooks !== "object" || Array.isArray(hooks))
    return {
      outcome: "skipped",
      file,
      detail: "hooks is not an object; left untouched",
    };
  const groups = Array.isArray(hooks.SessionStart)
    ? [...hooks.SessionStart]
    : [];
  // Our entry is the one whose command runs `context --hook`; replace it, keep the rest.
  const ours = (group: unknown) =>
    JSON.stringify(group).includes('context\\" \\"--hook');
  const kept = groups.filter((g) => !ours(g));
  const entry = { hooks: [{ type: "command", command }] };
  if (change !== "install" && kept.length === groups.length)
    return { outcome: "unchanged", file };
  if (
    !remove &&
    kept.length !== groups.length &&
    JSON.stringify(groups.find(ours)) === JSON.stringify(entry)
  )
    return { outcome: "unchanged", file };
  const nextGroups = remove ? kept : [...kept, entry];
  const next = JSON.stringify(
    { ...settings, hooks: { ...hooks, SessionStart: nextGroups } },
    null,
    2,
  );
  if (!dryRun) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    if (current !== null) await fs.copyFile(file, `${file}.memoir-backup`);
    await writeFileAtomic(file, `${next}\n`);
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
  const ask = async (question: string) => {
    prompt.setPrompt(question);
    prompt.prompt();
    const answer = await lines.next();
    return answer.done ? undefined : answer.value.trim().toLowerCase();
  };
  try {
    const answer = await ask(
      "Press Enter to connect these apps, C to choose per app, or Q to cancel: ",
    );
    if (answer === "") return targets;
    if (answer !== "c") return [];
    const selected: ClientTarget[] = [];
    for (const target of targets) {
      const choice = await ask(`Connect ${target.name}? [y/N, Q to cancel] `);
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
    await saveSessionStartChoice(explicitHooks, env, homeDir, platform);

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
    if (result.outcome === "skipped") failed = true;
    else configured.push(target);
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
  if (hooks) {
    const change = refresh ? "refresh" : "install";
    const supported = found.filter((t) =>
      ["claude-code", "cursor", "codex"].includes(t.id),
    );
    for (const target of supported) {
      const file =
        target.id === "claude-code"
          ? path.join(homeDir, ".claude", "settings.json")
          : target.id === "cursor"
            ? path.join(homeDir, ".cursor", "hooks.json")
            : path.join(path.dirname(target.configFile), "hooks.json");
      const hook = await (
        target.id === "claude-code"
          ? installHook(homeDir, launch, storePath, dryRun, change)
          : installNativeHook(
              file,
              target.id as "cursor" | "codex",
              launch,
              storePath,
              dryRun,
              change,
            )
      ).catch(() => ({
        outcome: "skipped" as const,
        file,
        detail: "could not read or write the settings",
      }));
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
    const supported = found.filter((t) =>
      ["claude-code", "cursor", "codex"].includes(t.id),
    );
    for (const target of supported) {
      const file =
        target.id === "claude-code"
          ? path.join(homeDir, ".claude", "settings.json")
          : target.id === "cursor"
            ? path.join(homeDir, ".cursor", "hooks.json")
            : path.join(path.dirname(target.configFile), "hooks.json");
      const hook = await (
        target.id === "claude-code"
          ? installHook(homeDir, launch, storePath, dryRun, "remove")
          : installNativeHook(
              file,
              target.id as "cursor" | "codex",
              launch,
              storePath,
              dryRun,
              "remove",
            )
      ).catch(() => ({ outcome: "skipped" as const, file }));
      if (hook.outcome === "updated" || hook.outcome === "added")
        stdout.write(
          `Session hook (${target.id}): removed` + String.fromCharCode(10),
        );
    }
    stdout.write("Session hook: off" + String.fromCharCode(10));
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
