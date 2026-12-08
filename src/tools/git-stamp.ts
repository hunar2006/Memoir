import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  detectProject,
  gitTopLevel,
  serverCandidates,
} from "../store/links.js";

const run = promisify(execFile);
const OID_PATTERN = /^[0-9a-f]{40,64}$/u;
const REF_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

function isSafeGitRefName(refName: string): boolean {
  if (
    !refName.startsWith("refs/") ||
    refName.length > 256 ||
    refName.includes("..") ||
    refName.includes("@{") ||
    refName.endsWith(".") ||
    refName.endsWith(".lock")
  ) {
    return false;
  }
  const segments = refName.split("/");
  return (
    segments.length >= 2 &&
    segments.every(
      (seg) =>
        REF_SEGMENT_PATTERN.test(seg) &&
        !seg.endsWith(".") &&
        !seg.endsWith(".lock"),
    )
  );
}

function isContainedInDir(candidate: string, dir: string): boolean {
  const rel = path.relative(dir, candidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

async function readNonSymlinkTextInDir(
  filePath: string,
  allowedDir: string,
): Promise<string | null> {
  const st = await fs.lstat(filePath).catch(() => null);
  if (!st || st.isSymbolicLink() || !st.isFile()) return null;
  const realFile = await fs.realpath(filePath).catch(() => null);
  const realDir = await fs.realpath(allowedDir).catch(() => null);
  if (!realFile || !realDir || !isContainedInDir(realFile, realDir)) {
    return null;
  }
  return await fs.readFile(realFile, "utf8").catch(() => null);
}

async function resolveGitDirs(
  repoRoot: string,
): Promise<
  | { readonly kind: "none" }
  | { readonly kind: "fallback" }
  | { readonly kind: "ok"; readonly gitDir: string; readonly commonDir: string }
> {
  const dotGit = path.join(repoRoot, ".git");
  const stat = await fs.lstat(dotGit).catch(() => null);
  if (!stat) return { kind: "none" };
  if (stat.isSymbolicLink()) return { kind: "fallback" };
  if (stat.isDirectory()) {
    return { kind: "ok", gitDir: dotGit, commonDir: dotGit };
  }
  if (!stat.isFile()) return { kind: "fallback" };
  // Linked worktree / submodule `.git` file: fall back to git so external gitdir paths are validated by git itself.
  return { kind: "fallback" };
}

async function resolvePackedRef(
  commonDir: string,
  refName: string,
): Promise<string | null> {
  const packed = await readNonSymlinkTextInDir(
    path.join(commonDir, "packed-refs"),
    commonDir,
  );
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
 * whenever the repo uses linked worktrees, symlinks, reftable, or unusual ref
 * syntax so callers fall back to `git rev-parse`.
 */
async function readGitStateFast(
  repoRoot: string,
): Promise<{ git_branch?: string; git_commit?: string } | null> {
  const dirs = await resolveGitDirs(repoRoot);
  if (dirs.kind === "none") return {};
  if (dirs.kind === "fallback") return null;

  // Check for reftable backend BEFORE reading loose or packed refs.
  const hasReftable = await fs
    .lstat(path.join(dirs.commonDir, "reftable"))
    .then(() => true, () => false);
  if (hasReftable) return null;
  const configText = await readNonSymlinkTextInDir(
    path.join(dirs.commonDir, "config"),
    dirs.commonDir,
  );
  if (configText !== null && /refstorage\s*=\s*reftable/iu.test(configText)) {
    return null;
  }

  const headText = await readNonSymlinkTextInDir(
    path.join(dirs.gitDir, "HEAD"),
    dirs.gitDir,
  );
  if (headText === null) return null;
  const trimmed = headText.trim();
  if (OID_PATTERN.test(trimmed)) {
    return { git_commit: trimmed };
  }
  if (!trimmed.startsWith("ref:")) return null;
  const refName = trimmed.slice(4).trim();
  if (!isSafeGitRefName(refName)) {
    return null;
  }

  const branch = refName.startsWith("refs/heads/")
    ? refName.slice("refs/heads/".length)
    : undefined;

  const refPath = path.join(dirs.gitDir, ...refName.split("/"));
  const looseStat = await fs.lstat(refPath).catch(() => null);
  if (looseStat !== null) {
    const raw = await readNonSymlinkTextInDir(refPath, dirs.gitDir);
    if (raw === null) return null;
    const oid = raw.trim();
    if (OID_PATTERN.test(oid)) {
      return {
        ...(branch ? { git_branch: branch } : {}),
        git_commit: oid,
      };
    }
    return null;
  }

  const packedOid = await resolvePackedRef(dirs.commonDir, refName);
  if (packedOid !== null) {
    return {
      ...(branch ? { git_branch: branch } : {}),
      git_commit: packedOid,
    };
  }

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
  projectDirs?: readonly string[],
): Promise<{ git_branch?: string; git_commit?: string }> {
  try {
    const candidates =
      projectDirs !== undefined
        ? projectDirs.map((folder, index) => ({
            folder,
            explicit: index < projectDirs.length - 1,
            source: "session",
          }))
        : serverCandidates();
    const found = await detectProject(store, candidates);
    if (!found.ok || found.project !== project) return {};
    return await gitStateForFolder(found.folder);
  } catch {
    // A stamp is a hint; no git, no repo or a slow git just means no stamp.
    return {};
  }
}
