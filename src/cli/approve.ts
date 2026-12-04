import fs from "node:fs/promises";
import { createStoreGit } from "../git/index.js";
import { sha256Text } from "../index/hash.js";
import { rebuildIndex } from "../index/index.js";
import { approvalsFilePath, recordApproval } from "../store/approvals.js";
import {
  formatCreated,
  isValidId,
  memoryFilePath,
  parseMemory,
  projectDir,
  readMemoryFile,
  resolveStorePath,
  reviewFilePath,
  writeMemoryFile,
  type MemoryFile,
} from "../store/index.js";
import { withWriteLock } from "../store/lock.js";
import { assertStoreAvailable } from "../tools/context.js";

class ApproveError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** `memoir approve <id>` (D-42, SPEC 9.6 item 5). Returns the exit code. */
export async function runApprove(
  args: readonly string[],
  out: (text: string) => void = (t) => process.stdout.write(t),
  err: (text: string) => void = (t) => process.stderr.write(t),
): Promise<number> {
  try {
    if (args.length !== 1 || !isValidId(args[0]!))
      throw new ApproveError("INVALID_INPUT", "usage: memoir approve <id>");
    const id = args[0]!;
    const store = resolveStorePath();
    await assertStoreAvailable(store);
    const git = createStoreGit({ stderr: (line) => err(line) });

    const result = await withWriteLock(store, async (lock) => {
      const reviewPath = reviewFilePath(store, id);
      let held: MemoryFile;
      try {
        const parsed = await readMemoryFile(reviewPath);
        // The file name must match the id inside it, or the move would write elsewhere.
        if (
          !parsed.ok ||
          parsed.memory.status !== "review" ||
          parsed.memory.id !== id
        )
          throw new ApproveError(
            "INVALID_RECORD",
            `review/${id}.md is not a held memory`,
          );
        held = parsed.memory;
      } catch (error) {
        if (error instanceof ApproveError) throw error;
        throw new ApproveError("NOT_FOUND", `no held memory ${id} in review/`);
      }
      const target = memoryFilePath(store, held.project, id);
      if (
        await fs.stat(target).then(
          () => true,
          () => false,
        )
      )
        throw new ApproveError(
          "ALREADY_EXISTS",
          `${held.project}/${id}.md already exists`,
        );

      const reviewBytes = await fs.readFile(reviewPath);
      await fs.mkdir(projectDir(store, held.project), { recursive: true });
      await lock.assertHeld();
      await writeMemoryFile(store, {
        ...held,
        status: "flagged",
        flags: held.flags ?? [],
      });
      // Hash the body exactly as the index check will read it back.
      const written = parseMemory(await fs.readFile(target, "utf8"), {
        preserveBodyLineEndings: true,
      });
      if (!written.ok)
        throw new ApproveError(
          "INVALID_RECORD",
          "approved file failed to parse",
        );
      const approvalsBefore = await fs
        .readFile(approvalsFilePath(store))
        .catch(() => null);
      await recordApproval(
        store,
        id,
        sha256Text(written.memory.body),
        formatCreated(new Date()),
      );
      await fs.rm(reviewPath);

      const committed = await git.commitApprove(store, {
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
          await fs.rm(approvalsFilePath(store), { force: true });
        else await fs.writeFile(approvalsFilePath(store), approvalsBefore);
        throw new ApproveError(
          "GIT_FAILED",
          "commit failed; the memory stays held",
        );
      }
      const stats = await rebuildIndex(store, {
        git,
        assertWriteLock: () => lock.assertHeld(),
      });
      return { project: held.project, committed, stats };
    });

    const commitNote =
      result.committed.status === "committed"
        ? ` Commit ${result.committed.commit.slice(0, 12)}.`
        : " Git is unavailable, so no history was recorded.";
    out(`Approved ${id} into ${result.project} as flagged.${commitNote}\n`);
    return 0;
  } catch (error) {
    const code =
      error instanceof ApproveError
        ? `${error.code}: ${error.message}`
        : ((error as { code?: string }).code ?? "INTERNAL");
    err(`[memoir] ${code}\n`);
    return 1;
  }
}
