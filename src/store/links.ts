import fs from "node:fs/promises";
import path from "node:path";
import { parse, stringify } from "yaml";
import { writeFileAtomic } from "./files.js";
import { isValidSlug } from "./validate.js";

export const LINKS_FILE_NAME = "links.yaml";

export const linksFilePath = (store: string) =>
  path.join(store, LINKS_FILE_NAME);

// Windows paths are case-insensitive, so links match regardless of case there.
const key = (folder: string, platform = process.platform) => {
  const resolved = path.resolve(folder);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
};

/** D-74: folder to slug, written only by `memoir link`. A missing or broken file means no links. */
export async function readLinks(store: string): Promise<Map<string, string>> {
  const links = new Map<string, string>();
  const text = await fs.readFile(linksFilePath(store), "utf8").catch(() => "");
  let parsed: unknown;
  try {
    parsed = parse(text);
  } catch {
    return links;
  }
  const entries = (parsed as { links?: unknown } | null)?.links;
  if (typeof entries !== "object" || entries === null) return links;
  for (const [folder, slug] of Object.entries(entries))
    if (typeof slug === "string" && isValidSlug(slug))
      links.set(key(folder), slug);
  return links;
}

export async function writeLink(
  store: string,
  folder: string,
  slug: string | null,
): Promise<void> {
  const links = await readLinks(store);
  if (slug === null) links.delete(key(folder));
  else links.set(key(folder), slug);
  const body = stringify({ version: 1, links: Object.fromEntries(links) });
  await writeFileAtomic(
    linksFilePath(store),
    `# Written by memoir link. Maps a project folder to a Memoir project.\n${body}`,
  );
}

/** The nearest folder at or above `dir` that holds `.git`, or null. */
export async function gitTopLevel(dir: string): Promise<string | null> {
  let current = path.resolve(dir);
  for (;;) {
    if (
      await fs.stat(path.join(current, ".git")).then(
        () => true,
        () => false,
      )
    )
      return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export function folderSlug(folder: string): string | null {
  const slug = path
    .basename(folder)
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64)
    .replace(/-+$/u, "");
  return isValidSlug(slug) ? slug : null;
}

export type Detection =
  | {
      readonly ok: true;
      readonly project: string;
      readonly folder: string;
      readonly how: string;
    }
  | { readonly ok: false; readonly reason: string };

/**
 * D-74: the project for a folder. `explicit` folders (env vars, a hook's cwd) count even
 * outside git; the server's own working folder counts only inside a git repo.
 */
export async function detectProject(
  store: string,
  candidates: readonly {
    folder: string | undefined;
    explicit: boolean;
    source: string;
  }[],
): Promise<Detection> {
  for (const { folder, explicit, source } of candidates) {
    if (!folder) continue;
    const top = await gitTopLevel(folder);
    const root = top ?? path.resolve(folder);
    const links = await readLinks(store);
    const linked = links.get(key(root));
    if (!linked && !top && !explicit) continue;
    if (linked)
      return {
        ok: true,
        project: linked,
        folder: root,
        how: `linked in ${LINKS_FILE_NAME} (${source})`,
      };
    const slug = folderSlug(root);
    if (!slug)
      return {
        ok: false,
        reason: `The folder name ${path.basename(root)} can't be a project name. Run memoir link <name> in ${root}.`,
      };
    if ([...links.values()].includes(slug))
      return {
        ok: false,
        reason: `Another folder is already linked to ${slug}. Run memoir link <name> in ${root}.`,
      };
    return {
      ok: true,
      project: slug,
      folder: root,
      how: `folder name (${source})`,
    };
  }
  return {
    ok: false,
    reason:
      "No project given and no project folder found. Pass project, or run memoir link <name> in the project folder.",
  };
}

/** The folders a server process can learn its project from, in D-74 order. */
export function serverCandidates(
  env: Readonly<Record<string, string | undefined>> = process.env,
  cwd: string = process.cwd(),
) {
  return [
    {
      folder: env.MEMOIR_PROJECT_DIR,
      explicit: true,
      source: "MEMOIR_PROJECT_DIR",
    },
    {
      folder: env.CLAUDE_PROJECT_DIR,
      explicit: true,
      source: "CLAUDE_PROJECT_DIR",
    },
    { folder: cwd, explicit: false, source: "working folder" },
  ];
}
