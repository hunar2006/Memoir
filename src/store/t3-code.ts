import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readProjectIdentities } from "./links.js";

/** A T3 Code thread or environment id, as T3 Code writes them. */
export const T3_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:_%.-]{0,199}$/u;

/** The T3 Code thread this process runs in, for agents T3 Code gives an id (not Grok Build). */
export function currentT3Thread(): { t3_thread?: string } {
  const id = process.env.T3CODE_THREAD_ID ?? "";
  return T3_ID_PATTERN.test(id) ? { t3_thread: id } : {};
}

// T3 Code refuses a whole link whose `repo` is on a host it does not know.
const REPO_HOSTS = [
  "github.com",
  "gitlab.com",
  "bitbucket.org",
  "codeberg.org",
];

/** A git remote as T3 Code's `repo` parameter takes it, or null for one it might refuse. */
export function repoParameter(remote: string): string | null {
  const scp = /^[\w.-]+@([\w.-]+):(?!\/)([\w./-]+)$/u.exec(remote);
  try {
    const url = new URL(scp ? `https://${scp[1]}/${scp[2]}` : remote);
    if (!REPO_HOSTS.includes(url.hostname)) return null;
    const repo = url.pathname.replace(/\.git$/u, "").replace(/^\/|\/$/gu, "");
    return repo ? `https://${url.hostname}/${repo}` : null;
  } catch {
    return null;
  }
}

export interface T3Links {
  /** Opens the thread a note was saved in. */
  readonly thread?: string;
  /** Opens a new T3 Code draft, never sent by itself, that picks up this handoff. */
  readonly continue?: string;
  /** The repo T3 Code finds the draft's project by; without one the draft has no project. */
  readonly repo?: string;
}

/**
 * Links into the T3 Code app on this computer, or `{}` when it isn't set up here. They use
 * the app's own scheme, not its website, so no project name leaves this computer.
 */
export async function t3Links(
  store: string,
  note: {
    readonly id: string;
    readonly project: string;
    readonly t3_thread?: string;
  },
): Promise<{ t3?: T3Links }> {
  const home = (process.env.T3CODE_HOME?.trim() || "~/.t3").replace(
    /^~(?=$|[\\/])/u,
    () => os.homedir(),
  );
  const environment = await fs
    .readFile(path.join(home, "userdata", "environment-id"), "utf8")
    .then((id) => id.trim())
    .catch(() => "");
  if (!T3_ID_PATTERN.test(environment)) return {};
  const query = new URLSearchParams({
    // Names the handoff by id, never by its text: a note is data, not the user's words.
    prompt: `Pick up where I left off in the Memoir project ${note.project}. Read handoff ${note.id} with search_memory (ids). If a newer handoff replaced it, use that one.`,
  });
  let repo: string | null = null;
  const identities = await readProjectIdentities(store).catch(
    () => new Map<string, string>(),
  );
  for (const [key, project] of identities) {
    repo =
      project === note.project && key.startsWith("remote:")
        ? repoParameter(key.slice(7))
        : null;
    if (!repo) continue;
    query.set("repo", repo);
    break;
  }
  return {
    t3: {
      ...(note.t3_thread
        ? {
            thread: `t3code://threads/${encodeURIComponent(environment)}/${encodeURIComponent(note.t3_thread)}`,
          }
        : {}),
      ...(repo ? { repo } : {}),
      continue: `t3code://new?${query.toString().replaceAll("+", "%20")}`,
    },
  };
}
