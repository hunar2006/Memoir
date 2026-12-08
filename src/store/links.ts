import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { parse, stringify } from "yaml";
import { writeFileAtomic } from "./files.js";
import { isValidSlug } from "./validate.js";

export const LINKS_FILE_NAME = "links.yaml";
export const IDENTITIES_FILE_NAME = "project-identities.yaml";

export const linksFilePath = (store: string) =>
  path.join(store, LINKS_FILE_NAME);
export const identitiesFilePath = (store: string) =>
  path.join(store, IDENTITIES_FILE_NAME);

const runGit = promisify(execFile);

// Windows paths are case-insensitive, so links match regardless of case there.
const key = (folder: string, platform = process.platform) => {
  const resolved = path.resolve(folder);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
};

async function readSlugMap(
  file: string,
  field: string,
): Promise<Map<string, string>> {
  const entries = new Map<string, string>();
  const text = await fs.readFile(file, "utf8").catch(() => "");
  let parsed: unknown;
  try {
    parsed = parse(text);
  } catch {
    return entries;
  }
  const values = (parsed as Record<string, unknown> | null)?.[field];
  if (typeof values !== "object" || values === null) return entries;
  for (const [id, slug] of Object.entries(values))
    if (typeof slug === "string" && isValidSlug(slug)) entries.set(id, slug);
  return entries;
}

/** D-74: folder to slug, written only by `memoir link`. A missing or broken file means no links. */
export async function readLinks(store: string): Promise<Map<string, string>> {
  const raw = await readSlugMap(linksFilePath(store), "links");
  const links = new Map<string, string>();
  for (const [folder, slug] of raw) links.set(key(folder), slug);
  return links;
}

/** Stable project identity to slug, written the first time an identity is seen. */
export async function readProjectIdentities(
  store: string,
): Promise<Map<string, string>> {
  return readSlugMap(identitiesFilePath(store), "identities");
}

async function writeSlugMap(
  file: string,
  field: "links" | "identities",
  values: ReadonlyMap<string, string>,
  comment: string,
): Promise<void> {
  const body = stringify({ version: 1, [field]: Object.fromEntries(values) });
  await writeFileAtomic(file, `${comment}\n${body}`);
}

export async function writeLink(
  store: string,
  folder: string,
  slug: string | null,
): Promise<void> {
  const links = await readLinks(store);
  if (slug === null) links.delete(key(folder));
  else links.set(key(folder), slug);
  await writeSlugMap(
    linksFilePath(store),
    "links",
    links,
    "# Written by memoir link. Maps a project folder to a Memoir project.",
  );
}

/** D-86: the keys a repo is known by: its first remote (when git answers) and its root path. */
type Identity = {
  readonly keys: readonly string[];
  readonly how: string;
};

type RemoteLookup =
  { readonly ok: true; readonly url: string | null } | { readonly ok: false };

async function readFirstRemoteUrlFast(
  root: string,
): Promise<RemoteLookup | null> {
  const dotGit = path.join(root, ".git");
  const dotStat = await fs.lstat(dotGit).catch(() => null);
  if (!dotStat) return { ok: true, url: null };
  // Only handle standard `.git` directories on the fast path; linked worktrees
  // (`.git` files) and symlinks fall back to `git` CLI so repository boundaries stay exact.
  if (dotStat.isSymbolicLink() || !dotStat.isDirectory()) return null;
  const configPath = path.join(dotGit, "config");
  const configStat = await fs.lstat(configPath).catch(() => null);
  if (!configStat || configStat.isSymbolicLink() || !configStat.isFile()) {
    return null;
  }
  const configText = await fs.readFile(configPath, "utf8").catch(() => null);
  if (configText === null) return null;
  if (
    /^\s*\[include(?:if)?[\s\]]/imu.test(configText) ||
    /insteadof/iu.test(configText)
  ) {
    return null;
  }
  let inRemote = false;
  let firstUrl: string | null = null;
  let remoteSectionCount = 0;
  let urlCountInRemote = 0;
  for (const rawLine of configText.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[")) {
      const closeBracket = line.lastIndexOf("]");
      if (closeBracket === -1 || closeBracket !== line.length - 1) {
        // Section header with inline comments or extra tokens: fall back to git CLI.
        return null;
      }
      inRemote = /^\[remote\s+"[^"]+"\]$/iu.test(line);
      if (inRemote) {
        remoteSectionCount += 1;
        // Multi-remote repos fall back to `git remote` so ordering and overrides stay exact.
        if (remoteSectionCount > 1) return null;
      }
      continue;
    }
    if (!inRemote) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const keyName = line.slice(0, eq).trim().toLowerCase();
    if (keyName === "url") {
      urlCountInRemote += 1;
      if (urlCountInRemote > 1) return null;
      const value = line
        .slice(eq + 1)
        .replace(/\s+[#;].*$/u, "")
        .trim();
      if (value !== "" && !value.includes('"') && !value.includes("\\")) {
        firstUrl = value;
      } else {
        return null;
      }
    }
  }
  if (remoteSectionCount === 0) return { ok: true, url: null };
  return firstUrl !== null ? { ok: true, url: firstUrl } : null;
}

async function firstRemoteUrl(root: string): Promise<RemoteLookup> {
  const fast = await readFirstRemoteUrlFast(root);
  if (fast !== null) return fast;
  const opts = { timeout: 5_000, windowsHide: true };
  try {
    const remotes = await runGit("git", ["-C", root, "remote"], opts);
    const first = remotes.stdout
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .find(Boolean);
    if (!first) return { ok: true, url: null };
    const url = await runGit(
      "git",
      ["-C", root, "remote", "get-url", first],
      opts,
    );
    const value = url.stdout.trim();
    return { ok: true, url: value === "" ? null : value };
  } catch {
    // Slow, missing or refusing git: unknown, not "no remote".
    return { ok: false };
  }
}

/** D-86: a git remote identity when the repo has one, plus its root path. */
export async function projectIdentity(root: string): Promise<Identity> {
  const canonical = await fs.realpath(root).catch(() => root);
  const pathKey = `path:${key(canonical)}`;
  const remote = await firstRemoteUrl(root);
  if (remote.ok && remote.url !== null)
    return {
      keys: [`remote:${remote.url}`, pathKey],
      how: "git remote identity",
    };
  return { keys: [pathKey], how: "folder path identity" };
}

/** The slug any of the identity's keys already maps to. */
const lookup = (map: ReadonlyMap<string, string>, identity: Identity) =>
  identity.keys.map((k) => map.get(k)).find((slug) => slug !== undefined);

async function writeProjectIdentities(
  store: string,
  identities: ReadonlyMap<string, string>,
): Promise<void> {
  await writeSlugMap(
    identitiesFilePath(store),
    "identities",
    identities,
    "# Written by Memoir. Maps a stable project identity to a Memoir project.",
  );
}

function unusedSlug(base: string, used: ReadonlySet<string>): string {
  if (!used.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, 64 - suffix.length).replace(/-+$/u, "")}${suffix}`;
    if (!used.has(candidate) && isValidSlug(candidate)) return candidate;
  }
}

/**
 * Returns the identity's project and records every key for it, so a repo keeps its
 * project when git is slow (path key) or the folder moves (remote key).
 * shortcut: not under the store write lock (detection runs on every tool call, and the
 * save path owns that lock), so two different same-named repos first seen in the same
 * instant could both get one slug; upgrade to a small dedicated lock file if that shows up.
 */
async function projectForIdentity(
  store: string,
  identity: Identity,
  base: string,
  links: ReadonlyMap<string, string>,
): Promise<string> {
  const existing = await readProjectIdentities(store);
  const slug =
    lookup(existing, identity) ??
    unusedSlug(base, new Set([...links.values(), ...existing.values()]));
  if (identity.keys.some((k) => existing.get(k) !== slug)) {
    for (const k of identity.keys) if (!existing.has(k)) existing.set(k, slug);
    await writeProjectIdentities(store, existing);
  }
  return slug;
}

const samePath = (a: string, b: string) =>
  key(path.resolve(a)) === key(path.resolve(b));

/**
 * The main checkout for a real linked worktree, or null. Anything else with a
 * `.git` file (including submodules) keeps the old behavior and is its own root.
 */
async function worktreeMainCheckout(
  folder: string,
  gitFile: string,
): Promise<string | null> {
  try {
    const text = await fs.readFile(gitFile, "utf8");
    const match = /^gitdir:\s*(.+?)\s*$/mu.exec(text);
    if (!match) return null;
    const gitdir = path.resolve(folder, match[1]);
    const worktrees = path.dirname(gitdir);
    const name = path.basename(gitdir);
    const repoGit = path.dirname(worktrees);
    if (
      name === "" ||
      path.basename(worktrees) !== "worktrees" ||
      path.basename(repoGit) !== ".git"
    )
      return null;
    const repo = path.dirname(repoGit);
    const stat = await fs.stat(repoGit).catch(() => null);
    if (!stat?.isDirectory()) return null;
    const commonText = await fs.readFile(
      path.join(gitdir, "commondir"),
      "utf8",
    );
    const common = path.resolve(gitdir, commonText.trim());
    const [commonReal, repoGitReal] = await Promise.all([
      fs.realpath(common).catch(() => common),
      fs.realpath(repoGit).catch(() => repoGit),
    ]);
    if (!samePath(commonReal, repoGitReal)) return null;
    return fs.realpath(repo).catch(() => repo);
  } catch {
    return null;
  }
}

/** The nearest folder at or above `dir` that holds `.git`, or null. */
export async function gitTopLevel(dir: string): Promise<string | null> {
  let current = path.resolve(dir);
  for (;;) {
    const dotGit = path.join(current, ".git");
    const stat = await fs.lstat(dotGit).catch(() => null);
    if (stat) {
      if (stat.isFile()) {
        const main = await worktreeMainCheckout(current, dotGit);
        return main ?? current;
      }
      return current;
    }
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
 * D-74, D-86: the project for a folder. Explicit folders (env vars, a hook's cwd)
 * count even outside git; the server's own working folder counts only inside a git repo.
 */
export async function detectProject(
  store: string,
  candidates: readonly {
    folder: string | undefined;
    explicit: boolean;
    source: string;
  }[],
): Promise<Detection> {
  const links = await readLinks(store);
  for (const { folder, explicit, source } of candidates) {
    if (!folder) continue;
    const top = await gitTopLevel(folder);
    const root = top ?? path.resolve(folder);
    const linked = links.get(key(root));
    if (!linked && !top && !explicit) continue;
    const identity = await projectIdentity(root);
    const known = await readProjectIdentities(store);
    const mapped = lookup(known, identity);
    if (linked && mapped && linked !== mapped) {
      return {
        ok: false,
        reason: `This folder has conflicting project identities. Run memoir link <name> in ${root}.`,
      };
    }
    if (linked)
      return {
        ok: true,
        project: linked,
        folder: root,
        how: `linked in ${LINKS_FILE_NAME} (${source})`,
      };
    if (mapped) {
      // A key this repo is newly known by (a remote added later, a moved folder) is recorded.
      const project = identity.keys.every((k) => known.has(k))
        ? mapped
        : await projectForIdentity(store, identity, mapped, links).catch(
            () => mapped,
          );
      return {
        ok: true,
        project,
        folder: root,
        how: `${identity.how} (${source})`,
      };
    }
    const slug = folderSlug(root);
    if (!slug)
      return {
        ok: false,
        reason: `The folder name ${path.basename(root)} can't be a project name. Run memoir link <name> in ${root}.`,
      };
    let project: string;
    try {
      project = await projectForIdentity(store, identity, slug, links);
    } catch {
      return {
        ok: false,
        reason: `Memoir could not record this folder's project identity. Run memoir link <name> in ${root}.`,
      };
    }
    return {
      ok: true,
      project,
      folder: root,
      how: `${identity.how} (${source})`,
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
