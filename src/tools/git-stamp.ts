import { runGitRead } from "../git/runner.js";
import { branchStamp } from "../store/format.js";
import {
  detectProject,
  gitTopLevel,
  serverCandidates,
} from "../store/index.js";

/** The branch and commit at a project folder, when it sits in a git repo. */
export async function gitStateForFolder(
  folder: string,
): Promise<{ git_branch?: string; git_commit?: string }> {
  try {
    if (!(await gitTopLevel(folder))) return {};
    const [ref, head] = await Promise.all([
      runGitRead(folder, ["symbolic-ref", "--quiet", "HEAD"], 3_000),
      runGitRead(folder, ["rev-parse", "--verify", "HEAD"], 3_000),
    ]);
    const prefix = "refs/heads/";
    const branch = ref?.startsWith(prefix)
      ? ref.slice(prefix.length).replace(/\r?\n$/u, "")
      : "";
    const commit = head?.trim() ?? "";
    return {
      ...(branch ? { git_branch: branchStamp(branch) } : {}),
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
