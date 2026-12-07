import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  detectProject,
  gitTopLevel,
  serverCandidates,
} from "../store/index.js";

const run = promisify(execFile);

/** The branch and commit at a project folder, when it sits in a git repo. */
export async function gitStateForFolder(
  folder: string,
): Promise<{ git_branch?: string; git_commit?: string }> {
  try {
    const top = await gitTopLevel(folder);
    if (!top) return {};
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
      ...(/^[0-9a-f]{40,64}$/u.test(commit) ? { git_commit: commit } : {}),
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
