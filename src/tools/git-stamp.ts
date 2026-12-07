import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  detectProject,
  gitTopLevel,
  serverCandidates,
} from "../store/index.js";

const run = promisify(execFile);
const OID_PATTERN = /^[0-9a-f]{40,64}$/u;

async function resolveGitDirs(
  repoRoot: string,
): Promise<{ readonly gitDir: string; readonly commonDir: string } | null> {
  const dotGit = path.join(repoRoot, ".git");
  const stat = await fs.lstat(dotGit).catch(() => null);
  if (!stat) return null;
  if (stat.isDirectory()) return { gitDir: dotGit, commonDir: dotGit };
  if (!stat.isFile()) return null;
  const text = await fs.readFile(dotGit, "utf8").catch(() => "");
  const match = /^gitdir:\s*(.+?)\s*$/mu.exec(text);
  if (!match) return null;
  const gitDir = path.resolve(repoRoot, match[1]!);
  const commonText = await fs
    .readFile(path.join(gitDir, "commondir"), "utf8")
    .catch(() => null);
  const commonDir =
    commonText !== null ? path.resolve(gitDir, commonText.trim()) : gitDir;
  return { gitDir, commonDir };
}

async function resolvePackedRef(
  commonDir: string,
  refName: string,
): Promise<string | null> {
  const packed = await fs
    .readFile(path.join(commonDir, "packed-refs"), "utf8")
    .catch(() => null);
  if (packed === null) return null;
  for (const rawLine of packed.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#") || line.startsWith("^")) continue;
    const space = line.indexOf(" ");
    if (space === -1) continue;
    if (line.slice(space + 1) === refName) {
      const oid = line.slice(0, space);
      return OID_PATTERN.test(oid) ? oid : null;
    }
  }
  return null;
}

/**
 * Direct filesystem read of `<gitDir>/HEAD` + loose/packed ref (< 0.3 ms on
 * Windows vs ~250 ms spawning two `git rev-parse` processes). Returns `null`
 * only if the repo uses an unusual storage backend (e.g. reftable) so callers
 * can fall back to `git rev-parse`.
 */
async function readGitStateFast(
  repoRoot: string,
): Promise<{ git_branch?: string; git_commit?: string } | null> {
  const dirs = await resolveGitDirs(repoRoot);
  if (!dirs) return {};
  const headText = await fs
    .readFile(path.join(dirs.gitDir, "HEAD"), "utf8")
    .catch(() => null);
  if (headText === null) return null;
  const trimmed = headText.trim();
  if (OID_PATTERN.test(trimmed)) {
    return { git_commit: trimmed };
  }
  if (!trimmed.startsWith("ref:")) return null;
  const refName = trimmed.slice(4).trim();
  if (
    refName.length === 0 ||
    refName.includes("..") ||
    refName.includes("\\") ||
    path.isAbsolute(refName)
  ) {
    return null;
  }

  const branch = refName.startsWith("refs/heads/")
    ? refName.slice("refs/heads/".length)
    : undefined;

  // Check loose ref in gitDir, then commonDir, then packed-refs.
  const candidates =
    dirs.gitDir === dirs.commonDir
      ? [path.join(dirs.gitDir, ...refName.split("/"))]
      : [
          path.join(dirs.gitDir, ...refName.split("/")),
          path.join(dirs.commonDir, ...refName.split("/")),
        ];
  for (const refPath of candidates) {
    const raw = await fs.readFile(refPath, "utf8").catch(() => null);
    if (raw !== null) {
      const oid = raw.trim();
      if (OID_PATTERN.test(oid)) {
        return {
          ...(branch ? { git_branch: branch } : {}),
          git_commit: oid,
        };
      }
      return null;
    }
  }

  const packedOid = await resolvePackedRef(dirs.commonDir, refName);
  if (packedOid !== null) {
    return {
      ...(branch ? { git_branch: branch } : {}),
      git_commit: packedOid,
    };
  }

  // Reftable repos store refs under `reftable/`; fall back to git CLI for them.
  const hasReftable = await fs
    .stat(path.join(dirs.commonDir, "reftable"))
    .then((s) => s.isDirectory())
    .catch(() => false);
  if (hasReftable) return null;

  // Unborn branch (no commits yet): branch is known, no commit hash yet.
  return branch ? { git_branch: branch } : {};
}

/** The branch and commit at a project folder, when it sits in a git repo. */
export async function gitStateForFolder(
  folder: string,
): Promise<{ git_branch?: string; git_commit?: string }> {
  try {
    const top = await gitTopLevel(folder);
    if (!top) return {};
    const fast = await readGitStateFast(top);
    if (fast !== null) return fast;

    const git = (args: string[]) =>
      run("git", ["-C", top, ...args], {
        timeout: 3000,
        windowsHide: true,
      }).then((r) => r.stdout.trim());
    const [branch, commit] = await Promise.all([
      git(["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => ""),
      git(["rev-parse", "HEAD"]).catch(() => ""),
    ]);
    return {
      ...(branch && branch !== "HEAD" ? { git_branch: branch } : {}),
      ...(OID_PATTERN.test(commit) ? { git_commit: commit } : {}),
    };
  } catch {
    // A stamp is a hint; no git, no repo or a slow git just means no stamp.
    return {};
  }
}

/** D-79: the detected project folder's branch and commit, when it is the project being saved. */
export async function gitStamp(
  store: string,
  project: string,
): Promise<{ git_branch?: string; git_commit?: string }> {
  try {
    const found = await detectProject(store, serverCandidates());
    if (!found.ok || found.project !== project) return {};
    return await gitStateForFolder(found.folder);
  } catch {
    // A stamp is a hint; no git, no repo or a slow git just means no stamp.
    return {};
  }
}
