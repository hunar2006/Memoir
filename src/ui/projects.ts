import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  CONTEXT_FULL_LIMIT,
  CONTEXT_SHORT_LIMIT,
  formatContext,
  loadProjectContext,
  readIndex,
} from "../cli/context.js";
import type { StoreGit } from "../git/index.js";
import {
  MAX_BRIEF_CODE_POINTS,
  refusalReason,
  runImport,
  type ImportItem,
} from "../importers/run.js";
import { countCodePoints } from "../store/index.js";
import { sha256Text } from "../index/hash.js";
import {
  isUserConfirmedInstruction,
  trustedBrief,
  trustedInstructions,
} from "../tools/trusted.js";
import { readStoredNote, UserActionError } from "../store/user-actions.js";

const run = promisify(execFile);

// D-80: the Projects view, copy context, add, edit, pin and activity. Writes go through the
// import pipeline as `user`, so they get the same checks as `memoir add`.

export interface ProjectRow {
  readonly project: string;
  readonly active: number;
  readonly flagged: number;
  readonly writers: readonly string[];
  readonly lastWrite: string | null;
  readonly brief: string | null;
  readonly briefFlagged: boolean;
  readonly instructions: readonly {
    id: string;
    text: string;
    writer: string;
    flagged: boolean;
    confirmed: boolean;
    bodySha256: string;
  }[];
}

export interface Page {
  readonly limit?: number;
  readonly offset?: number;
}

function emptyRow(project: string): ProjectRow {
  return {
    project,
    active: 0,
    flagged: 0,
    writers: [],
    lastWrite: null,
    brief: null,
    briefFlagged: false,
    instructions: [],
  };
}

/** One page of project rows plus the project count. Only the page's projects are queried. */
export async function listProjectPage(
  store: string,
  page: Page = {},
): Promise<{ items: ProjectRow[]; total: number }> {
  const offset = page.offset ?? 0;
  const end = page.limit === undefined ? undefined : offset + page.limit;
  // `global` is always listed, so its instructions can be added before any note exists.
  const withGlobal = (projects: string[]) =>
    projects.includes("global") ? projects : [...projects, "global"];
  return readIndex(
    store,
    {
      items: withGlobal([]).slice(offset, end).map(emptyRow),
      total: 1,
    },
    (index) => {
      const listed = index.listProjects();
      const all = withGlobal(listed);
      const items = all.slice(offset, end).map((project): ProjectRow => {
        if (!listed.includes(project)) return emptyRow(project);
        const newest = index.list({ project, limit: 1 }).items[0];
        const brief = trustedBrief(index, project);
        return {
          project,
          ...index.uiCounts(project),
          writers: index.listWriters(project),
          lastWrite: newest?.created ?? null,
          brief: brief?.content ?? null,
          briefFlagged:
            brief?.status === "flagged" && !index.uiReviewed(brief.id),
          // D-84: flagged instructions still apply; the UI marks them for the user to check.
          instructions: trustedInstructions(index, project, false).map(
            (note) => ({
              id: note.id,
              text: note.content,
              writer: note.writer,
              flagged: note.status === "flagged" && !index.uiReviewed(note.id),
              confirmed: isUserConfirmedInstruction(note),
              bodySha256: sha256Text(note.content),
            }),
          ),
        };
      });
      return { items, total: all.length };
    },
  );
}

export async function listProjectRows(
  store: string,
  page: Page = {},
): Promise<ProjectRow[]> {
  return (await listProjectPage(store, page)).items;
}

export async function projectContextText(
  store: string,
  project: string,
): Promise<{ full: string; short: string }> {
  const ctx = await readIndex(store, { notes: [] }, (index) =>
    loadProjectContext(index, project),
  );
  return {
    full: formatContext(project, ctx, CONTEXT_FULL_LIMIT),
    short: formatContext(project, ctx, CONTEXT_SHORT_LIMIT),
  };
}

type Outcome = "saved" | "flagged" | "held" | "duplicate";

async function write(
  store: string,
  git: StoreGit,
  project: string,
  item: ImportItem,
  expectedNotes?: readonly { id: string; bodySha256: string }[],
): Promise<{ outcome: Outcome }> {
  const counts = await runImport({
    expectedNotes,
    store,
    project,
    importer: "user",
    items: [item],
    dryRun: false,
    git,
    out: () => {},
  });
  if (counts.active) return { outcome: "saved" };
  if (counts.flagged) return { outcome: "flagged" };
  if (counts.duplicate) return { outcome: "duplicate" };
  throw new UserActionError("REFUSED", `Not saved: ${refusalReason(item)}.`);
}

export const addInstruction = (
  store: string,
  git: StoreGit,
  project: string,
  text: string,
) => write(store, git, project, { text, tags: ["instruction"] });

export const addNote = (
  store: string,
  git: StoreGit,
  project: string,
  text: string,
) => write(store, git, project, { text });

/** The note as it is now, refused if it changed since the page showed it. */
async function current(store: string, id: string, bodySha256: string) {
  const note = await readStoredNote(store, id);
  if (note.bodySha256 !== bodySha256)
    throw new UserActionError(
      "CHANGED",
      "The note changed since you opened it. Reload and try again.",
    );
  return note.memory;
}

/** Edit never changes a file: the new text is a `user` note that supersedes the old one. */
export async function editNote(
  store: string,
  git: StoreGit,
  id: string,
  bodySha256: string,
  text: string,
) {
  const old = await current(store, id, bodySha256);
  // The new note is trusted, so its stamps come from the index: a file changed by hand
  // could hold any value until Memoir checks it.
  const checked = await readIndex(store, undefined, (index) =>
    index.getById(id),
  );
  return write(
    store,
    git,
    old.project,
    {
      text,
      tags: old.tags,
      supersedes: [id],
      ...(!checked || checked.writer === "external"
        ? {}
        : {
            git_branch: checked.git_branch,
            git_commit: checked.git_commit,
            t3_thread: checked.t3_thread,
          }),
    },
    [{ id, bodySha256 }],
  );
}

/** A merge writes one new note. Neither source file is changed. */
export async function mergeNotes(
  store: string,
  git: StoreGit,
  id: string,
  bodySha256: string,
  otherId: string,
  otherSha256: string,
  text: string,
) {
  const a = await current(store, id, bodySha256);
  const b = await current(store, otherId, otherSha256);
  const protectedNote = (tags: string[]) =>
    tags.some((t) => ["instruction", "handoff", "brief"].includes(t));
  if (
    id === otherId ||
    a.project !== b.project ||
    protectedNote(a.tags) ||
    protectedNote(b.tags)
  )
    throw new UserActionError(
      "INVALID_INPUT",
      "Choose two ordinary notes in the same project.",
    );
  return write(
    store,
    git,
    a.project,
    {
      text,
      tags: [...new Set([...a.tags, ...b.tags])].slice(0, 10),
      supersedes: [id, otherId],
    },
    [
      { id, bodySha256 },
      { id: otherId, bodySha256: otherSha256 },
    ],
  );
}

/** Pin makes a note the brief: a `user` copy tagged brief replacing the note and old briefs. */
export async function pinNote(
  store: string,
  git: StoreGit,
  id: string,
  bodySha256: string,
) {
  const old = await current(store, id, bodySha256);
  if (countCodePoints(old.body) > MAX_BRIEF_CODE_POINTS)
    throw new UserActionError(
      "TOO_LONG",
      "A brief is at most 1,500 characters. Edit the note shorter first.",
    );
  const briefs = await readIndex(
    store,
    [],
    (index) =>
      index.list({ project: old.project, tags: ["brief"], limit: 4 }).items,
  );
  return write(
    store,
    git,
    old.project,
    {
      text: old.body,
      tags: [...new Set([...old.tags, "brief"])],
      supersedes: [...new Set([id, ...briefs.map((b) => b.id)])],
    },
    [{ id, bodySha256 }],
  );
}

export interface ActivityRow {
  readonly writer: string;
  readonly when: string;
  readonly what: string;
}

/** Writes only, from the store's git log; reads are not logged (D-68). */
export async function activity(
  store: string,
  page: Page = {},
): Promise<ActivityRow[]> {
  // Paged callers pass limit + 1 to learn whether another page exists.
  const count = page.limit ?? 60;
  try {
    const { stdout } = await run(
      "git",
      [
        "-C",
        store,
        "log",
        "--no-show-signature",
        ...(page.offset ? [`--skip=${page.offset}`] : []),
        "-n",
        String(count),
        "--format=%an%x1f%aI%x1f%s%x1f%(trailers:key=Memoir-Kind,valueonly,separator=%x2C)",
      ],
      { timeout: 5000, windowsHide: true, maxBuffer: 1 << 20 },
    );
    return stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [writer = "", when = "", what = "", kind = ""] =
          line.split("\x1f");
        const type = ["note", "brief", "rule", "handoff"].includes(kind)
          ? kind
          : "note";
        return {
          writer,
          when,
          what: what
            .replace(
              /^import\(user\): 1 memories to /u,
              "Added a " + type + " to ",
            )
            .replace(
              /^(import\([^)]+\)|catchup\([^)]+\)): 1 memories /u,
              "$1: 1 memory ",
            ),
        };
      });
  } catch {
    return [];
  }
}
