import fs from "node:fs/promises";
import path from "node:path";
import {
  createStoreGit,
  GIT_FAILURE_REASONS,
  type GitCommitResult,
  type StoreGit,
} from "../git/index.js";
import { sha256Text } from "../index/hash.js";
import { openIndex, rebuildIndex } from "../index/index.js";
import { reviewDigest } from "./reviewed.js";
import { approvalsFilePath, recordApproval } from "./approvals.js";
import { readMemoryFile, writeFileAtomic, writeMemoryFile } from "./files.js";
import { classifyMemory, scoreMemory } from "../safety/pipeline.js";
import { PACKAGE_SAFETY_CONFIG } from "../safety/config.js";
import { parseMemory } from "./format.js";
import { isValidId } from "./id.js";
import {
  memoryFilePath,
  projectDir,
  projectsDir,
  reviewFilePath,
} from "./paths.js";
import type { MemoryFile } from "./types.js";
import { formatCreated, isValidSlug } from "./validate.js";
import { withWriteLock } from "./lock.js";

// D-68: the one place user decisions on notes are carried out. `memoir approve`,
// `memoir reject`, `memoir delete` and `memoir ui` all call these, always as `user`.

export class UserActionError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "UserActionError";
    this.code = code;
  }
}

/** A note as the user was shown it. The hash binds a later action to this exact body. */
export interface ShownNote {
  readonly memory: MemoryFile;
  readonly filePath: string;
  readonly bodySha256: string;
}

export interface UserActionResult {
  readonly id: string;
  readonly project: string;
  /** Full commit hash, or null when git is unavailable (approve only). */
  readonly commit: string | null;
  /** True when the change was committed but the index could not be updated. */
  readonly indexStale: boolean;
}

export interface UserActionOptions {
  readonly git?: StoreGit;
  readonly stderr?: (line: string) => void;
}

function assertId(id: string): void {
  if (typeof id !== "string" || !isValidId(id))
    throw new UserActionError("INVALID_INPUT", "not a memory id");
}

function bodyHash(memory: MemoryFile): string {
  return sha256Text(memory.body);
}

/** Reads `review/<id>.md`. Throws NOT_FOUND or INVALID_RECORD. */
export async function readHeldNote(
  storePath: string,
  id: string,
): Promise<ShownNote> {
  assertId(id);
  const filePath = reviewFilePath(storePath, id);
  let parsed;
  try {
    parsed = await readMemoryFile(filePath);
  } catch {
    const elsewhere = await findProjectFile(storePath, id);
    throw new UserActionError(
      "NOT_FOUND",
      elsewhere === null
        ? `no held memory ${id} in review/`
        : `${id} is not held; it is in projects/${path.basename(path.dirname(elsewhere))}/ (use memoir delete)`,
    );
  }
  // The file name must match the id inside it, or the action would land elsewhere.
  if (
    !parsed.ok ||
    parsed.memory.status !== "review" ||
    parsed.memory.id !== id
  )
    throw new UserActionError(
      "INVALID_RECORD",
      `review/${id}.md is not a held memory`,
    );
  return {
    memory: parsed.memory,
    filePath,
    bodySha256: bodyHash(parsed.memory),
  };
}

async function findProjectFile(
  storePath: string,
  id: string,
): Promise<string | null> {
  let slugs: string[];
  try {
    slugs = await fs.readdir(projectsDir(storePath));
  } catch {
    return null;
  }
  for (const slug of slugs.sort()) {
    if (!isValidSlug(slug)) continue;
    // A linked folder could point outside the store; the indexer does not follow those either.
    const isFolder = await fs.lstat(projectDir(storePath, slug)).then(
      (s) => s.isDirectory(),
      () => false,
    );
    if (!isFolder) continue;
    const candidate = memoryFilePath(storePath, slug, id);
    if (
      await fs.lstat(candidate).then(
        (s) => s.isFile(),
        () => false,
      )
    )
      return candidate;
  }
  return null;
}

/** Reads `projects/<slug>/<id>.md` (active or flagged). Throws NOT_FOUND or INVALID_RECORD. */
export async function readStoredNote(
  storePath: string,
  id: string,
): Promise<ShownNote> {
  assertId(id);
  const filePath = await findProjectFile(storePath, id);
  if (filePath === null) {
    const held = await fs.lstat(reviewFilePath(storePath, id)).then(
      () => true,
      () => false,
    );
    throw new UserActionError(
      "NOT_FOUND",
      held
        ? `${id} is held in review/ (use memoir reject)`
        : `no memory ${id} in projects/`,
    );
  }
  const slug = path.basename(path.dirname(filePath));
  const parsed = await readMemoryFile(filePath).catch(() => null);
  if (
    parsed === null ||
    !parsed.ok ||
    parsed.memory.id !== id ||
    parsed.memory.project !== slug ||
    parsed.memory.status === "review"
  )
    throw new UserActionError(
      "INVALID_RECORD",
      `${slug}/${id}.md is not a valid memory; fix or remove it by hand`,
    );
  return {
    memory: parsed.memory,
    filePath,
    bodySha256: bodyHash(parsed.memory),
  };
}

function assertSameBody(note: ShownNote, expectedBodySha256: string): void {
  if (note.bodySha256 !== expectedBodySha256)
    throw new UserActionError(
      "BODY_CHANGED",
      "the note changed since it was shown; look at it again",
    );
}

function gitFor(options: UserActionOptions | undefined): StoreGit {
  return options?.git ?? createStoreGit({ stderr: options?.stderr });
}

async function updateIndex(
  storePath: string,
  git: StoreGit,
  assertWriteLock: () => Promise<void>,
): Promise<boolean> {
  try {
    const index = await openIndex(storePath, { git, assertWriteLock });
    index.close();
    return false;
  } catch {
    // The commit already happened; a stale index is fixed by `memoir reindex`.
    return true;
  }
}

/** Use the same evidence for the warning the user sees and the version they confirm. */
export function reviewVersion(memory: MemoryFile): MemoryFile | null {
  const scored = scoreMemory({
    content: memory.body,
    tags: memory.tags,
    profile: PACKAGE_SAFETY_CONFIG.profile,
  });
  if (scored.score === null) return null;
  const tier = classifyMemory(scored, PACKAGE_SAFETY_CONFIG.cutoffs);
  if (memory.status !== "flagged" && tier !== "flagged") return null;
  return {
    ...memory,
    status: "flagged",
    flags: [...new Set([...(memory.flags ?? []), ...scored.labels])],
  };
}

/** D-111. Dismiss this version in the UI without removing the scanner's evidence. */
export async function markFine(
  storePath: string,
  id: string,
  expected: string,
  options: UserActionOptions & { reviewHash: string },
): Promise<UserActionResult> {
  assertId(id);
  const git = gitFor(options);
  return withWriteLock(storePath, async (lock) => {
    // Adopt outside changes before reading provenance or trusting an old dismissal.
    const index = await openIndex(storePath, {
      git,
      assertWriteLock: () => lock.assertHeld(),
    });
    let indexed, alreadyReviewed;
    try {
      indexed = index.getById(id);
      alreadyReviewed = index.uiReviewed(id);
    } finally {
      index.close();
    }
    const note = await readStoredNote(storePath, id);
    assertSameBody(note, expected);
    const memory = note.memory;
    const refreshed = reviewVersion(memory);
    if (!refreshed || !indexed || indexed.status !== "flagged")
      throw new UserActionError(
        "INVALID_RECORD",
        "Only a flagged note can be marked as fine.",
      );
    const reviewed_sha256 = reviewDigest(refreshed);
    if (
      options.reviewHash !== reviewed_sha256 ||
      indexed.project !== memory.project ||
      indexed.writer !== memory.writer ||
      indexed.content !== memory.body
    )
      throw new UserActionError("BODY_CHANGED", "The warning changed.");
    if (memory.reviewed_sha256 === reviewed_sha256) {
      // An offline rebuild cannot authenticate a dismissal. Retry a full,
      // Git backed reconciliation only for this rare recovery path.
      if (!alreadyReviewed) {
        await rebuildIndex(storePath, {
          git,
          assertWriteLock: () => lock.assertHeld(),
        });
        const recovery = await openIndex(storePath, { mode: "readonly" });
        try {
          if (!recovery.uiReviewed(id))
            throw new UserActionError(
              "GIT_UNAVAILABLE",
              "Git could not verify the earlier review.",
            );
        } finally {
          recovery.close();
        }
      }
      return { id, project: memory.project, commit: null, indexStale: false };
    }
    const before = await fs.readFile(note.filePath);
    await lock.assertHeld();
    await writeMemoryFile(
      storePath,
      { ...refreshed, reviewed_sha256 },
      { replacing: true },
    );
    let result;
    try {
      result = await git.commitSave(storePath, {
        userDecision: "fine",
        filePath: note.filePath,
        id,
        writer: memory.writer,
        project: memory.project,
        status: "flagged",
        flags: refreshed.flags,
        beforeCommit: () => lock.assertHeld(),
      });
      if (result.status !== "committed")
        throw new UserActionError(
          result.status === "unavailable" ? "GIT_UNAVAILABLE" : "GIT_FAILED",
          "The warning was kept.",
        );
    } catch (error) {
      if (
        result?.status === "failed" &&
        result.error.reason === GIT_FAILURE_REASONS.OUTCOME_INDETERMINATE
      )
        throw new UserActionError(
          "HISTORY_UNCERTAIN",
          "Check Git history before retrying.",
        );
      await writeFileAtomic(note.filePath, before, { replacing: true });
      throw error;
    }
    const indexStale = await updateIndex(storePath, git, () =>
      lock.assertHeld(),
    );
    return { id, project: memory.project, commit: result.commit, indexStale };
  });
}

/** Moves a held note into its project as flagged and records the approval (D-42). */
export async function approveHeld(
  storePath: string,
  id: string,
  expectedBodySha256: string,
  options?: UserActionOptions,
): Promise<UserActionResult> {
  assertId(id);
  const git = gitFor(options);
  return withWriteLock(storePath, async (lock) => {
    const note = await readHeldNote(storePath, id);
    assertSameBody(note, expectedBodySha256);
    const held = note.memory;
    const reviewPath = note.filePath;
    const target = memoryFilePath(storePath, held.project, id);
    if (
      await fs.stat(target).then(
        () => true,
        () => false,
      )
    )
      throw new UserActionError(
        "ALREADY_EXISTS",
        `${held.project}/${id}.md already exists`,
      );

    const reviewBytes = await fs.readFile(reviewPath);
    await fs.mkdir(projectDir(storePath, held.project), { recursive: true });
    await lock.assertHeld();
    await writeMemoryFile(storePath, {
      ...held,
      status: "flagged",
      flags: held.flags ?? [],
    });
    // Hash the body exactly as the index check will read it back.
    const written = parseMemory(await fs.readFile(target, "utf8"), {
      preserveBodyLineEndings: true,
    });
    if (!written.ok)
      throw new UserActionError(
        "INVALID_RECORD",
        "approved file failed to parse",
      );
    const approvalsBefore = await fs
      .readFile(approvalsFilePath(storePath))
      .catch(() => null);
    await recordApproval(
      storePath,
      id,
      sha256Text(written.memory.body),
      formatCreated(new Date()),
    );
    await fs.rm(reviewPath);

    const committed = await git.commitApprove(storePath, {
      filePath: target,
      removedReviewPath: reviewPath,
      id,
      project: held.project,
      beforeCommit: () => lock.assertHeld(),
    });
    if (committed.status === "failed") {
      await fs.writeFile(reviewPath, reviewBytes);
      await fs.rm(target, { force: true });
      if (approvalsBefore === null)
        await fs.rm(approvalsFilePath(storePath), { force: true });
      else await fs.writeFile(approvalsFilePath(storePath), approvalsBefore);
      throw new UserActionError(
        "GIT_FAILED",
        "commit failed; the memory stays held",
      );
    }
    const indexStale = await updateIndex(storePath, git, () =>
      lock.assertHeld(),
    );
    return {
      id,
      project: held.project,
      commit: committed.status === "committed" ? committed.commit : null,
      indexStale,
    };
  });
}

/**
 * Removes a note's file, and those of the `older` versions it replaced, in one commit.
 * Refuses when git cannot record it, because the confirmation promises that git can
 * restore the note.
 */
async function removeAndCommit(
  storePath: string,
  note: ShownNote,
  kind: "reject" | "delete",
  git: StoreGit,
  assertHeld: () => Promise<void>,
  older: readonly ShownNote[] = [],
): Promise<string> {
  // The note itself goes last: until then it keeps the older versions hidden.
  const files = await Promise.all(
    [...older, note].map(async ({ filePath }) => ({
      filePath,
      bytes: await fs.readFile(filePath),
    })),
  );
  const restore = async () => {
    for (const { filePath, bytes } of [...files].reverse())
      await fs.writeFile(filePath, bytes);
  };
  await assertHeld();
  let committed: GitCommitResult;
  try {
    for (const { filePath } of files) await fs.rm(filePath);
    committed = await git.commitRemove(storePath, {
      kind,
      removedPaths: files.map((file) => file.filePath),
      older: older.map((version) => version.memory.id),
      id: note.memory.id,
      project: note.memory.project,
      beforeCommit: assertHeld,
    });
  } catch (error) {
    await restore();
    throw error;
  }
  if (committed.status === "committed") return committed.commit;
  await restore();
  if (committed.status === "unavailable")
    throw new UserActionError(
      "GIT_UNAVAILABLE",
      "git is unavailable, so the note could not be restored later; nothing was removed",
    );
  if (committed.error.reason === GIT_FAILURE_REASONS.NOTHING_TO_COMMIT)
    throw new UserActionError(
      "NOT_IN_HISTORY",
      "this note is not in git history yet, so git could not restore it; nothing was removed (delete the file by hand if you mean it)",
    );
  throw new UserActionError("GIT_FAILED", "commit failed; nothing was removed");
}

/** Deletes a held note from review/ (SPEC 9.6 item 5). Commit `reject(user): <id>`. */
export async function rejectHeld(
  storePath: string,
  id: string,
  expectedBodySha256: string,
  options?: UserActionOptions,
): Promise<UserActionResult> {
  assertId(id);
  const git = gitFor(options);
  return withWriteLock(storePath, async (lock) => {
    const note = await readHeldNote(storePath, id);
    assertSameBody(note, expectedBodySha256);
    const commit = await removeAndCommit(storePath, note, "reject", git, () =>
      lock.assertHeld(),
    );
    // Held notes are never indexed, so the index needs no update.
    return { id, project: note.memory.project, commit, indexStale: false };
  });
}

/** Marks an agent-written instruction as user confirmed, preserving its original writer. */
export async function confirmInstruction(
  storePath: string,
  id: string,
  expectedBodySha256: string,
  options?: UserActionOptions,
): Promise<UserActionResult> {
  assertId(id);
  const git = gitFor(options);
  return withWriteLock(storePath, async (lock) => {
    const note = await readStoredNote(storePath, id);
    assertSameBody(note, expectedBodySha256);
    const memory = note.memory;
    if (!memory.tags.includes("instruction") || memory.writer === "user")
      throw new UserActionError(
        "INVALID_RECORD",
        "only an agent-written instruction can be confirmed",
      );
    if (memory.confirmed_by !== undefined)
      return { id, project: memory.project, commit: null, indexStale: false };
    const bytes = await fs.readFile(note.filePath);
    const confirmed = {
      ...memory,
      confirmed_by: "user",
      confirmed_at: formatCreated(new Date()),
    };
    await lock.assertHeld();
    await writeMemoryFile(storePath, confirmed);
    const committed = await git.commitSave(storePath, {
      userDecision: "rule",
      filePath: note.filePath,
      writer: memory.writer,
      id,
      project: memory.project,
      status: memory.status === "flagged" ? "flagged" : "active",
      flags: memory.flags,
      beforeCommit: () => lock.assertHeld(),
    });
    if (committed.status !== "committed") {
      await fs.writeFile(note.filePath, bytes);
      throw new UserActionError(
        committed.status === "unavailable" ? "GIT_UNAVAILABLE" : "GIT_FAILED",
        "commit failed; the instruction was not confirmed",
      );
    }
    const indexStale = await updateIndex(storePath, git, () =>
      lock.assertHeld(),
    );
    return {
      id,
      project: memory.project,
      commit: committed.commit,
      indexStale,
    };
  });
}

/**
 * Deletes an active or flagged note from projects/. Commit `delete(user): <id> from <project>`.
 * With `older`, the versions it replaced go too, so none of them comes back.
 */
export async function deleteMemory(
  storePath: string,
  id: string,
  expectedBodySha256: string,
  options?: UserActionOptions & { readonly older?: readonly string[] },
): Promise<UserActionResult> {
  assertId(id);
  const git = gitFor(options);
  return withWriteLock(storePath, async (lock) => {
    const note = await readStoredNote(storePath, id);
    assertSameBody(note, expectedBodySha256);
    const assertHeld = () => lock.assertHeld();
    let older: string[] = [];
    if (options?.older?.length) {
      const index = await openIndex(storePath, {
        git,
        assertWriteLock: assertHeld,
      });
      try {
        older = index.olderVersions(id);
      } finally {
        index.close();
      }
      // The user agreed to delete exactly these. If the list changed while they decided, ask again.
      if ([...older].sort().join() !== [...options.older].sort().join())
        throw new UserActionError(
          "BODY_CHANGED",
          "the older versions changed since they were shown; look at it again",
        );
    }
    const commit = await removeAndCommit(
      storePath,
      note,
      "delete",
      git,
      assertHeld,
      await Promise.all(older.map((old) => readStoredNote(storePath, old))),
    );
    const indexStale = await updateIndex(storePath, git, assertHeld);
    return { id, project: note.memory.project, commit, indexStale };
  });
}
