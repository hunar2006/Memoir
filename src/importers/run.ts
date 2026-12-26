import fs from "node:fs/promises";
import { GIT_FAILURE_REASONS, type StoreGit } from "../git/index.js";
import { openIndex, rebuildIndex } from "../index/index.js";
import { readStoredNote, UserActionError } from "../store/user-actions.js";
import { PACKAGE_SAFETY_CONFIG } from "../safety/config.js";
import { classifyMemory, scoreMemory } from "../safety/pipeline.js";
import {
  countCodePoints,
  formatCreated,
  generateId,
  isValidSlug,
  MAX_BODY_CODE_POINTS,
  projectDir,
  writeMemoryFile,
  type MemoryFile,
} from "../store/index.js";
import { withWriteLock } from "../store/lock.js";
import { cliFailure } from "../tools/errors.js";

export type ImporterWriter =
  "import-claude" | "import-chatgpt" | "import-repo" | "user";

/** One note to write; a plain string is a note with no tags. */
export interface ImportItem {
  readonly text: string;
  readonly tags?: readonly string[];
  /** D-78: ids this note replaces; the caller checks they are in the project. */
  readonly supersedes?: readonly string[];
  /** D-79: the project folder's git state, when the caller knows it. */
  readonly git_branch?: string;
  readonly git_commit?: string;
  readonly t3_thread?: string;
}

/** D-76: a project brief is short enough to load into every session. */
export const MAX_BRIEF_CODE_POINTS = 1500;

export interface ImportRunOptions {
  /** Actions which replace existing notes recheck their versions under the lock. */
  readonly expectedNotes?: readonly { id: string; bodySha256: string }[];
  readonly store: string;
  readonly project: string;
  readonly importer: ImporterWriter;
  readonly items: readonly (string | ImportItem)[];
  readonly dryRun: boolean;
  readonly git: StoreGit;
  readonly out: (text: string) => void;
}

export class ImportError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** The line a command prints when an import fails. */
export function importFailureLine(error: unknown): string {
  const code =
    error instanceof ImportError
      ? `${error.code}: ${error.message}`
      : cliFailure(error);
  return `[memoir] ${code}\n`;
}

type Planned =
  | { readonly tier: "refused"; readonly reason: string }
  | { readonly tier: "duplicate" }
  | {
      readonly tier: "active" | "flagged";
      readonly body: string;
      readonly labels: readonly string[];
      readonly item: ImportItem;
    };

const lengthLimit = (tags: readonly string[] = []): number =>
  tags.includes("brief") || tags.includes("instruction")
    ? MAX_BRIEF_CODE_POINTS
    : MAX_BODY_CODE_POINTS;

/** SPEC 12: every item goes through the save_memory pipeline (9.1 steps 3 to 8). */
function plan(raw: string | ImportItem): Planned {
  const item = typeof raw === "string" ? { text: raw } : raw;
  const tags = [...(item.tags ?? [])];
  if (countCodePoints(item.text) > lengthLimit(tags))
    return { tier: "refused", reason: "CONTENT_TOO_LARGE" };
  const scored = scoreMemory({
    content: item.text,
    tags,
    profile: PACKAGE_SAFETY_CONFIG.profile,
    newText: true,
  });
  // Secret values are never printed, only their labels.
  if (scored.score === null)
    return { tier: "refused", reason: scored.secretLabels.join(",") };
  if (scored.body.length === 0) return { tier: "refused", reason: "EMPTY" };
  return {
    // D-84: imports never wait for approval either.
    tier:
      classifyMemory(scored, PACKAGE_SAFETY_CONFIG.cutoffs) === "active"
        ? "active"
        : "flagged",
    body: scored.body,
    labels: scored.labels,
    item,
  };
}

/** Why one text would be refused, in plain words. Never quotes the text. */
export function refusalReason(item: ImportItem): string {
  const planned = plan(item);
  const reason = planned.tier === "refused" ? planned.reason : "";
  if (reason === "EMPTY") return "it is empty";
  if (reason === "CONTENT_TOO_LARGE")
    return `it is ${countCodePoints(item.text).toLocaleString("en-US")} characters; the limit is ${lengthLimit(item.tags).toLocaleString("en-US")}`;
  return "it looks like it holds a password or key";
}

/** Runs one import. Returns the summary counts; throws ImportError when the run aborts. */
export async function runImport(options: ImportRunOptions) {
  const { store, project, importer, out } = options;
  if (!isValidSlug(project))
    throw new ImportError("INVALID_INPUT", "--project must be a valid slug");
  const planned = options.items.map(plan);
  const seen = new Set<string>();
  const counts = { active: 0, flagged: 0, review: 0, refused: 0, duplicate: 0 };

  const finish = (commitNote: string) => {
    out(
      `Imported to ${project}: ${counts.active} active, ${counts.flagged} flagged, ` +
        `${counts.review} review, ${counts.refused} refused, ${counts.duplicate} duplicate.${commitNote}\n`,
    );
    return counts;
  };

  if (options.dryRun) {
    planned.forEach((p, i) => {
      const detail =
        p.tier === "refused"
          ? ` (${p.reason})`
          : "labels" in p && p.labels.length
            ? ` [${p.labels.join(",")}]`
            : "";
      out(`item ${i + 1}: ${p.tier}${detail}\n`);
      counts[p.tier === "duplicate" ? "duplicate" : p.tier] += 1;
    });
    return finish(" Dry run: nothing written.");
  }

  return withWriteLock(
    store,
    async (lock) => {
      const index = await openIndex(store, {
        logger: () => {},
        git: options.git,
        assertWriteLock: () => lock.assertHeld(),
      });
      try {
        for (const expected of options.expectedNotes ?? []) {
          const note = await readStoredNote(store, expected.id);
          const row = index.getById(expected.id);
          if (
            !row ||
            row.project !== project ||
            row.superseded_by !== undefined ||
            (options.expectedNotes?.length === 2 &&
              note.memory.tags.some((t) =>
                ["brief", "instruction", "handoff"].includes(t),
              )) ||
            note.memory.project !== project ||
            note.bodySha256 !== expected.bodySha256
          )
            throw new UserActionError(
              "BODY_CHANGED",
              "The note changed. Try again.",
            );
        }
        const written: string[] = [];
        const saved: MemoryFile[] = [];
        try {
          for (const p of planned) {
            if (p.tier === "refused" || p.tier === "duplicate") {
              counts[p.tier] += 1;
              continue;
            }
            // D-40: the user can read every project, so exact duplicates are skipped.
            const tags = [...(p.item.tags ?? [])];
            const key = `${p.body}\u0000${tags.join(",")}`;
            const replacing =
              importer === "user" &&
              options.expectedNotes?.length &&
              p.item.supersedes?.length;
            if (
              seen.has(key) ||
              (!replacing &&
                index.findDuplicate(project, p.body, tags, {
                  // A file imported twice must not bring back a note the user replaced.
                  visibleOnly: importer === "user",
                }))
            ) {
              counts.duplicate += 1;
              continue;
            }
            seen.add(key);
            const memory: MemoryFile = {
              id: generateId(),
              project,
              tags,
              ...(p.item.supersedes?.length
                ? { supersedes: [...p.item.supersedes] }
                : {}),
              writer: importer,
              created: formatCreated(new Date()),
              status: p.tier,
              body: p.body,
              ...(p.tier === "active" ? {} : { flags: [...p.labels] }),
              ...(p.item.git_branch ? { git_branch: p.item.git_branch } : {}),
              ...(p.item.git_commit ? { git_commit: p.item.git_commit } : {}),
              ...(p.item.t3_thread ? { t3_thread: p.item.t3_thread } : {}),
            };
            await fs.mkdir(projectDir(store, project), { recursive: true });
            await lock.assertHeld();
            written.push(await writeMemoryFile(store, memory));
            saved.push(memory);
            counts[p.tier] += 1;
          }
        } catch (error) {
          await Promise.all(written.map((f) => fs.rm(f, { force: true })));
          throw error;
        }
        if (written.length === 0) return finish("");

        const tags = saved[0]!.tags;
        const commit = () =>
          options.git.commitImport(store, {
            ...(importer === "user" && saved.length === 1
              ? {
                  userKind: tags.includes("instruction")
                    ? "rule"
                    : tags.includes("brief")
                      ? "brief"
                      : tags.includes("handoff")
                        ? "handoff"
                        : "note",
                }
              : {}),
            filePaths: written,
            importerId: importer,
            project,
            counts: {
              active: counts.active,
              flagged: counts.flagged,
              review: counts.review,
              refused: counts.refused,
            },
            beforeCommit: () => lock.assertHeld(),
          });
        let committed;
        try {
          committed = await commit();
        } catch (error) {
          await Promise.all(written.map((f) => fs.rm(f, { force: true })));
          throw error;
        }
        // SPEC 11.10: a failed import commit removes every file it wrote.
        if (committed.status === "failed") {
          if (
            committed.error.reason === GIT_FAILURE_REASONS.OUTCOME_INDETERMINATE
          )
            throw new ImportError(
              "HISTORY_UNCERTAIN",
              "Check Git history before retrying.",
            );
          await Promise.all(written.map((f) => fs.rm(f, { force: true })));
          throw new ImportError(
            "GIT_FAILED",
            "commit failed; nothing was imported",
          );
        }
        if (importer === "user" && saved.length === 1) {
          await lock.assertHeld();
          try {
            await index.addMemory(project, saved[0]!.id);
          } catch {
            index.close();
            await rebuildIndex(store, {
              git: options.git,
              assertWriteLock: () => lock.assertHeld(),
            });
          }
        } else {
          index.close();
          await rebuildIndex(store, {
            git: options.git,
            assertWriteLock: () => lock.assertHeld(),
          });
        }
        return finish(
          committed.status === "committed"
            ? ` Commit ${committed.commit.slice(0, 12)}.`
            : " Git is unavailable, so no history was recorded.",
        );
      } finally {
        index.close();
      }
    },
    { waitTimeoutMs: 10_000 },
  );
}
