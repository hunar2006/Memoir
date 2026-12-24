import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crc32 } from "node:zlib";
import { PLUGIN_LAUNCHER } from "../store/contacts.js";
import { writeFileAtomic } from "../store/files.js";
import { withWriteLock } from "../store/lock.js";
import { defaultAskConfigPath } from "../ui/ask/settings.js";
import { packageVersion } from "../version.js";
import type { LaunchCommand } from "./init.js";

// Newer Claude apps (19.x) start only the local servers that come from an uploaded
// plugin; they ignore claude_desktop_config.json. Setup writes this plugin with the
// user's own paths so connecting Claude is one upload (D-121).

export const CLAUDE_PLUGIN_NAME = "memoir.plugin";
export const CLAUDE_PLUGIN_REUPLOAD = "You may need to upload the plugin again";
// Same relative path from src/cli and dist/cli; the skill folder ships in the package.
export const SKILL_SOURCE = new URL(
  "../../skill/memoir/SKILL.md",
  import.meta.url,
);

/** Downloads when it exists (where people look for a file to upload), else home. */
export function claudePluginPath(homeDir: string): string {
  const downloads = path.join(homeDir, "Downloads");
  return path.join(
    existsSync(downloads) ? downloads : homeDir,
    CLAUDE_PLUGIN_NAME,
  );
}

/** The plugin for this computer: Memoir's launch command, the store and the bundled skill. */
export async function claudePluginBytes(
  launch: LaunchCommand,
  storePath: string,
): Promise<Buffer> {
  const skill = await fs
    .readFile(fileURLToPath(SKILL_SOURCE), "utf8")
    .catch(() => null);
  return zipStored(
    claudePluginFiles(launch, storePath, skill, packageVersion()),
  );
}

const pluginDigest = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");

/** Save the upload file and remember only its digest in Memoir's per-user settings. */
export async function saveClaudePlugin(
  launch: LaunchCommand,
  storePath: string,
  {
    homeDir = os.homedir(),
    env = process.env,
    platform = process.platform,
    dryRun = false,
  }: {
    homeDir?: string;
    env?: Readonly<Record<string, string | undefined>>;
    platform?: NodeJS.Platform;
    dryRun?: boolean;
  } = {},
): Promise<{
  path: string;
  upToDate: boolean;
  first: boolean;
  changed: boolean;
}> {
  const bytes = await claudePluginBytes(launch, storePath);
  const digest = pluginDigest(bytes);
  const settings = path.dirname(defaultAskConfigPath(env, homeDir, platform));
  const digestFile = path.join(settings, "claude-plugin.sha256");

  const save = async (assertHeld?: () => Promise<void>) => {
    const file = claudePluginPath(homeDir);
    const current = await fs.readFile(file).catch(() => null);
    const recorded = await fs.readFile(digestFile, "utf8").then(
      (text) => text.trim(),
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      },
    );
    // Earlier Memoir versions only wrote the archive. Use it once as a baseline
    // when present, then rely on the digest even if the archive is moved or deleted.
    const storedDigest = /^[0-9a-f]{64}$/u.test(recorded ?? "")
      ? recorded
      : null;
    const previous = storedDigest ?? (current && pluginDigest(current));
    const upToDate = current?.equals(bytes) === true;
    if (assertHeld) {
      if (!upToDate)
        await writeFileAtomic(file, bytes, { beforeRename: assertHeld });
      if (recorded !== digest)
        await writeFileAtomic(digestFile, `${digest}\n`, {
          replacing: true,
          beforeRename: assertHeld,
        });
    }
    return {
      path: file,
      upToDate,
      first: previous === null,
      changed: previous !== null && previous !== digest,
    };
  };

  if (dryRun) return save();
  await fs.mkdir(settings, { recursive: true });
  return withWriteLock(settings, (lock) => save(() => lock.assertHeld()));
}

export function claudePluginFiles(
  launch: LaunchCommand,
  storePath: string,
  skillText: string | null,
  version: string,
): { name: string; data: Buffer }[] {
  const json = (value: unknown) =>
    Buffer.from(JSON.stringify(value, null, 2) + "\n", "utf8");
  return [
    {
      name: ".claude-plugin/plugin.json",
      data: json({
        name: "memoir",
        version,
        description:
          "Memoir, your local memory shared by your AI apps: save, search and read project notes stored on this computer.",
        author: { name: "Memoir" },
        homepage: "https://github.com/hunar2006/Memoir",
        license: "MIT",
      }),
    },
    {
      name: ".mcp.json",
      data: json({
        mcpServers: {
          memoir: {
            command: launch.command,
            args: [...launch.args],
            env: {
              MEMOIR_CLIENT: "claude-desktop",
              MEMOIR_HOME: storePath,
              MEMOIR_LAUNCHER: PLUGIN_LAUNCHER,
            },
          },
        },
      }),
    },
    ...(skillText === null
      ? []
      : [
          {
            name: "skills/memoir/SKILL.md",
            data: Buffer.from(skillText, "utf8"),
          },
        ]),
  ];
}

/**
 * A plain zip with no compression and a fixed date, so the same input always gives the
 * same bytes and setup can tell when the file is already up to date.
 */
export function zipStored(files: { name: string; data: Buffer }[]): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  const DOS_TIME = 0;
  const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1; // 2026-01-01
  for (const file of files) {
    const name = Buffer.from(file.name, "utf8");
    const crc = crc32(file.data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4); // version needed
    head.writeUInt16LE(0x0800, 6); // names are UTF-8
    head.writeUInt16LE(0, 8); // stored
    head.writeUInt16LE(DOS_TIME, 10);
    head.writeUInt16LE(DOS_DATE, 12);
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(file.data.length, 18);
    head.writeUInt32LE(file.data.length, 22);
    head.writeUInt16LE(name.length, 26);
    head.writeUInt16LE(0, 28);
    local.push(head, name, file.data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt16LE(0, 10);
    entry.writeUInt16LE(DOS_TIME, 12);
    entry.writeUInt16LE(DOS_DATE, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(file.data.length, 20);
    entry.writeUInt32LE(file.data.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, name);
    offset += head.length + name.length + file.data.length;
  }
  const centralSize = central.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}
