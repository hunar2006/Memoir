import fs from "node:fs/promises";
import { writeFileAtomic } from "../store/files.js";

export type JsonObject = Record<string, unknown>;

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function hasManagedServerValues(entry: JsonObject): boolean {
  const env = entry.env;
  return (
    (entry.type === undefined || entry.type === "stdio") &&
    (entry.command === undefined || typeof entry.command === "string") &&
    (entry.args === undefined ||
      (Array.isArray(entry.args) &&
        entry.args.every((arg) => typeof arg === "string"))) &&
    (env === undefined ||
      (isJsonObject(env) &&
        ["MEMOIR_CLIENT", "MEMOIR_HOME"].every(
          (key) => env[key] === undefined || typeof env[key] === "string",
        )))
  );
}

/** Reject malformed UTF-8 before any app config can be rewritten. */
export async function readConfigText(file: string): Promise<string | null> {
  try {
    const bytes = await fs.readFile(file);
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return null;
    throw error;
  }
}

/** JSON.parse validates syntax but collapses duplicate keys and rounds numbers. */
export function parseConfigObject(
  text: string | null,
  rejectLossyNumbers = true,
): JsonObject | null {
  const body = (text ?? "").replace(/^\uFEFF/u, "");
  if (/^[ \t\r\n]*$/u.test(body)) return {};

  try {
    const parsed: unknown = JSON.parse(body);
    if (!isJsonObject(parsed)) return null;

    const scopes: Set<string>[] = [];
    // A string followed by a colon is a key because JSON.parse validated the syntax.
    const tokens =
      /"(?:[^"\\]|\\.)*"([ \t\r\n]*:)?|[{}]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/gu;
    for (const match of body.matchAll(tokens)) {
      const token = match[0];
      if (token === "{") {
        scopes.push(new Set());
      } else if (token === "}") {
        scopes.pop();
      } else if (match[1] !== undefined) {
        const key = JSON.parse(token.slice(0, -match[1].length)) as string;
        const scope = scopes.at(-1)!;
        if (scope.has(key)) return null;
        scope.add(key);
      } else if (
        rejectLossyNumbers &&
        !token.startsWith('"') &&
        JSON.stringify(Number(token)) !== token
      ) {
        return null;
      }
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function writeConfigText(
  file: string,
  current: string | null,
  next: string,
  backup = false,
): Promise<void> {
  // Write through a symlink, as dotfile managers use, instead of replacing it with a file.
  // A link to a missing file throws, so the caller reports it and leaves the link alone.
  const resolve = async () =>
    (await fs.lstat(file).catch(() => null)) ? fs.realpath(file) : file;
  const target = await resolve();
  const checkCurrent = async () => {
    if (
      (await resolve()) !== target ||
      (await readConfigText(target)) !== current
    )
      throw new Error("Config changed during edit");
  };
  await writeFileAtomic(target, next, {
    beforeRename: async () => {
      await checkCurrent();
      if (backup && current !== null) {
        await fs.copyFile(file, file + ".memoir-backup");
        await checkCurrent();
      }
    },
  });
}

export function formatConfigObject(
  text: string | null,
  value: JsonObject,
): string {
  const bom = text?.startsWith("\uFEFF") ? "\uFEFF" : "";
  const eol = text?.includes("\r\n") ? "\r\n" : "\n";
  return bom + JSON.stringify(value, null, 2).replaceAll("\n", eol) + eol;
}
