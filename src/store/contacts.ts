import fs from "node:fs/promises";
import path from "node:path";
import { INDEX_DIR_NAME } from "../index/paths.js";
import { WRITER_PATTERN } from "./validate.js";

// D-125: when each app last called a Memoir tool. Only times are kept, never queries or
// note text. They live in the disposable .index folder, which every store's .gitignore
// already lists, so they never reach Git.
//
// Each call creates an empty file named `<app id>.<kind>.<ms>`, then removes that app's
// older names of the same kind. A creation is atomic and nobody removes the newest name,
// so concurrent servers (the plugin and an older config for the same app) can never move
// either time backwards and need no lock.
const CONTACTS_DIR = "contacts";
const CALL = "call";
const PLUGIN = "plugin";
// Set in the env of the .mcp.json inside memoir.plugin (D-121), so a call that came
// through the uploaded Claude plugin can be told from one through the older config.
export const PLUGIN_LAUNCHER = "claude-plugin";

export interface AppContact {
  readonly lastUsedAt: string;
  /** Last call made through the uploaded Claude plugin, if any. */
  readonly pluginUsedAt: string | null;
}

const contactsDir = (storePath: string) =>
  path.join(storePath, INDEX_DIR_NAME, CONTACTS_DIR);

function checkId(client: string): void {
  if (!WRITER_PATTERN.test(client)) throw new Error("Invalid app id");
}

/** Times recorded for `client`, by kind, newest first. */
async function entries(
  storePath: string,
  client: string,
): Promise<{ name: string; kind: string; ms: number }[]> {
  const names = await fs.readdir(contactsDir(storePath)).catch(() => []);
  return names
    .map((name) => {
      const m = /^([a-z0-9-]+)\.(call|plugin)\.(\d{1,15})$/u.exec(name);
      return m && m[1] === client
        ? { name, kind: m[2]!, ms: Number(m[3]) }
        : null;
    })
    .filter((e) => e !== null)
    .sort((a, b) => b.ms - a.ms);
}

export async function readContact(
  storePath: string,
  client: string,
): Promise<AppContact | null> {
  if (!WRITER_PATTERN.test(client)) return null;
  const found = await entries(storePath, client);
  const iso = (ms: number | undefined) =>
    ms === undefined ? null : new Date(ms).toISOString();
  const last = iso(found[0]?.ms);
  return last === null
    ? null
    : {
        lastUsedAt: last,
        pluginUsedAt: iso(found.find((e) => e.kind === PLUGIN)?.ms),
      };
}

/**
 * Records a tool call from `client`. Never creates the store itself: folders are made
 * without `recursive`, so a missing store fails here and the caller ignores it.
 */
export async function recordContact(
  storePath: string,
  client: string,
  viaPlugin: boolean,
  now: Date = new Date(),
): Promise<void> {
  checkId(client);
  for (const dir of [
    path.dirname(contactsDir(storePath)),
    contactsDir(storePath),
  ]) {
    await fs.mkdir(dir).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    });
    // Like the index itself, never follow a link out of the store.
    if (!(await fs.lstat(dir)).isDirectory()) throw new Error("Not a folder");
  }
  const kind = viaPlugin ? PLUGIN : CALL;
  const ms = now.getTime();
  await fs
    .writeFile(
      path.join(contactsDir(storePath), `${client}.${kind}.${ms}`),
      "",
      {
        flag: "wx",
      },
    )
    .catch((error: unknown) => {
      // The same time from another server is already recorded.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    });
  // A delayed writer can itself be stale. Keep only the newest contact and
  // the newest plugin marker, which may be the same file.
  const found = await entries(storePath, client);
  const plugin = found.find((entry) => entry.kind === PLUGIN);
  for (const old of found)
    if (old !== plugin && (old !== found[0] || old.ms === plugin?.ms))
      // Two servers can prune the same file. Windows then answers EPERM or EBUSY to one
      // of them. This contact is already saved, and a file left behind goes next time.
      await fs
        .rm(path.join(contactsDir(storePath), old.name), { force: true })
        .catch((error: unknown) => {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== "EPERM" && code !== "EBUSY") throw error;
        });
}
