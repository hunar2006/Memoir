// D-126: the two prompts for a first handoff. Setup prints them and Home shows them,
// so both come from here and read the same. No Node imports: the Home bundle uses it too.
import type { ClientPermission } from "../permissions/types.js";

export const SAVE_PROMPT =
  "Save a Memoir handoff for this project: what we did, what we decided and what comes next.";
export const CONTINUE_PROMPT =
  "Pick up where I left off, using my Memoir handoff for this project.";

export interface FirstHandoffStep {
  /** "1. In Claude Code, say:" */
  readonly lead: string;
  readonly prompt: string;
}

/** A project list, or "*" for every project. Empty means none. */
type Scope = "*" | readonly string[];

/**
 * One app that is set up and allowed, in setup's order, with its D-125 contact times
 * when known (a fresh install knows none). Claude Desktop counts only `pluginUsedAt`:
 * an old config entry also sets `lastUsedAt` without the plugin.
 */
export interface HandoffCandidate {
  readonly id: string;
  readonly name: string;
  readonly read: Scope;
  readonly write: Scope;
  readonly lastUsedAt?: string | null;
  readonly pluginUsedAt?: string | null;
}

const usedAt = (c: HandoffCandidate) =>
  (c.id === "claude-desktop" ? c.pluginUsedAt : c.lastUsedAt) ?? "";

/** Who saves, who continues (none: a new chat in the same app), and the shared project. */
export interface HandoffPlan {
  readonly save: string;
  readonly resume?: string;
  /** Set when the apps cannot reach every project, so "this project" could miss. */
  readonly project?: string;
}

/** Read and write scopes as permissions.yaml resolves them, write_projects included. */
export function permissionScopes(p: ClientPermission): {
  read: Scope;
  write: Scope;
} {
  const writeWildcard = p.writeWildcard ?? p.wildcard;
  const writeProjects = p.writeProjects ?? p.projects;
  return {
    read: !p.read ? [] : p.wildcard ? "*" : [...p.projects].sort(),
    write: !p.write ? [] : writeWildcard ? "*" : [...writeProjects].sort(),
  };
}

function overlap(a: Scope, b: Scope): Scope {
  if (a === "*") return b;
  if (b === "*") return a;
  return a.filter((p) => b.includes(p));
}

/**
 * Claude Desktop only runs Memoir from its uploaded plugin (D-121), so it is suggested
 * only after it has called Memoir through the plugin. Apps that have called come first, newest first; the
 * rest keep setup's order. The pair is the first whose writer can save a note the
 * reader can open; failing that, one app that can read what it saves.
 */
export function planFirstHandoff(
  candidates: readonly HandoffCandidate[],
): HandoffPlan | null {
  const apps = candidates
    .filter((c) => c.id !== "claude-desktop" || usedAt(c))
    .map((c, i) => ({ c, i }))
    .sort((x, y) => usedAt(y.c).localeCompare(usedAt(x.c)) || x.i - y.i)
    .map(({ c }) => c);
  const plan = (save: HandoffCandidate, resume?: HandoffCandidate) => {
    const shared = overlap(save.write, (resume ?? save).read);
    if (shared.length === 0) return null;
    // Prefer a real project over global when the scope is narrow.
    const project =
      shared === "*"
        ? undefined
        : (shared.find((p) => p !== "global") ?? shared[0]);
    return {
      save: save.name,
      ...(resume ? { resume: resume.name } : {}),
      ...(project ? { project } : {}),
    };
  };
  for (const save of apps)
    for (const resume of apps) {
      const found = resume !== save && plan(save, resume);
      if (found) return found;
    }
  for (const save of apps) {
    const found = plan(save);
    if (found) return found;
  }
  return null;
}

/** Save in the first app, continue in the second, or in a new chat when there is only one. */
export function firstHandoffSteps(
  plan: HandoffPlan | null,
): FirstHandoffStep[] {
  if (!plan) return [];
  const where = plan.project ? `the ${plan.project} project` : "this project";
  return [
    {
      lead: `1. In ${plan.save}, say:`,
      prompt: SAVE_PROMPT.replace("this project", where),
    },
    {
      lead: `2. In ${plan.resume ?? `a new ${plan.save} chat`}, say:`,
      prompt: CONTINUE_PROMPT.replace("this project", where),
    },
  ];
}

export function firstHandoffLines(plan: HandoffPlan | null): string[] {
  return firstHandoffSteps(plan).map((s) => `${s.lead} ${s.prompt}`);
}
