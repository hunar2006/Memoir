import fs from "node:fs/promises";
import path from "node:path";
import { WRITER_PATTERN } from "./validate.js";

// D-125: when each app last called a Memoir tool, one small file per app id under
// <store>/.contacts/. Only times are kept, never queries or note text. One file per app
// means servers started by different apps never write the same file.
const CONTACTS_DIR = ".contacts";
// Set in the env of the .mcp.json inside memoir.plugin (D-121), so a call that came
// through the uploaded Claude plugin can be told from one through the older config.
export const PLUGIN_LAUNCHER = "claude-plugin";

export interface AppContact {
  readonly lastUsedAt: string;
  /** Last call made through the uploaded Claude plugin, if any. */
  readonly pluginUsedAt: string | null;
}

const isTime = (v: unknown): v is string =>
  typeof v === "string" && !Number.isNaN(Date.parse(v));

function contactFile(storePath: string, client: string): string {
  if (!WRITER_PATTERN.test(client)) throw new Error("Invalid app id");
  return path.join(storePath, CONTACTS_DIR, `${client}.json`);
}

export async function readContact(
  storePath: string,
  client: string,
): Promise<AppContact | null> {
  try {
    const raw: unknown = JSON.parse(
      await fs.readFile(contactFile(storePath, client), "utf8"),
    );
    const v = raw as { lastUsedAt?: unknown; pluginUsedAt?: unknown } | null;
    if (!isTime(v?.lastUsedAt)) return null;
    return {
      lastUsedAt: v.lastUsedAt,
      pluginUsedAt: isTime(v.pluginUsedAt) ? v.pluginUsedAt : null,
    };
  } catch {
    return null;
  }
}

/**
 * Records a tool call from `client` (already checked against WRITER_PATTERN). Never
 * creates the store itself: the folder is made without `recursive`, so a missing store
 * fails here and the caller ignores it.
 */
export async function recordContact(
  storePath: string,
  client: string,
  viaPlugin: boolean,
  now: Date = new Date(),
): Promise<void> {
  const at = now.toISOString();
  const before = await readContact(storePath, client);
  await fs.mkdir(path.join(storePath, CONTACTS_DIR)).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  });
  // ponytail: plain write, last writer wins; a torn read only shows Not used yet once.
  await fs.writeFile(
    contactFile(storePath, client),
    JSON.stringify({
      lastUsedAt: at,
      pluginUsedAt: viaPlugin ? at : (before?.pluginUsedAt ?? null),
    }) + "\n",
  );
}
