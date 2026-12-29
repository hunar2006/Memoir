import { createInterface } from "node:readline/promises";
import { isValidId, resolveStorePath } from "../store/index.js";
import {
  approveHeld,
  deleteMemory,
  readHeldNote,
  readStoredNote,
  rejectHeld,
  UserActionError,
  type ShownNote,
  type UserActionResult,
} from "../store/user-actions.js";
import { assertStoreAvailable } from "../tools/context.js";
import { cliFailure } from "../tools/errors.js";
import { readIndex } from "./context.js";
import { displayHiddenCodePoints } from "../tools/render-memory.js";

/** How the command asks for its `y`. Tests pass their own; there is no flag to skip it. */
export interface ConfirmIO {
  readonly isTTY: boolean;
  ask(question: string): Promise<string>;
}

export function terminalConfirm(): ConfirmIO {
  return {
    isTTY: process.stdin.isTTY === true && process.stdout.isTTY === true,
    async ask(question) {
      const rl = createInterface({
        input: process.stdin,
        output: process.stdout,
      });
      try {
        return await rl.question(question);
      } finally {
        rl.close();
      }
    },
  };
}

const PREVIEW_LINES = 5;

/** Hidden characters as codes, plus C1 controls, which some terminals treat as escapes (U+009B). */
function forTerminal(text: string): string {
  return displayHiddenCodePoints(text).replace(
    /[\u0080-\u009f]/gu,
    (c) =>
      `\\u{${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}}`,
  );
}

interface NoteAction {
  readonly command: "approve" | "reject" | "delete";
  readonly read: (store: string, id: string) => Promise<ShownNote>;
  readonly heading: (note: ShownNote) => string;
  readonly act: (
    store: string,
    id: string,
    bodySha256: string,
    options: { stderr: (line: string) => void; older?: readonly string[] },
  ) => Promise<UserActionResult>;
  readonly done: (result: UserActionResult) => string;
}

function commitNote(result: UserActionResult): string {
  return result.commit === null
    ? " Git is unavailable, so no history was recorded."
    : ` Commit ${result.commit.slice(0, 12)}.`;
}

function describe(note: ShownNote, heading: string): string {
  const { memory } = note;
  const lines = memory.body.split(/\r\n|\n|\r/u);
  const shown = lines
    .slice(0, PREVIEW_LINES)
    .map((line) => `  | ${forTerminal(line)}`);
  const more = lines.length - PREVIEW_LINES;
  return [
    heading,
    `  writer:  ${memory.writer}`,
    `  project: ${memory.project}`,
    `  created: ${memory.created}`,
    ...shown,
    ...(more > 0 ? [`  (${more} more ${more === 1 ? "line" : "lines"})`] : []),
    "",
  ].join("\n");
}

async function runNoteAction(
  action: NoteAction,
  args: readonly string[],
  out: (text: string) => void,
  err: (text: string) => void,
  io: ConfirmIO,
): Promise<number> {
  try {
    if (args.length !== 1 || !isValidId(args[0]!))
      throw new UserActionError(
        "INVALID_INPUT",
        `usage: memoir ${action.command} <id>`,
      );
    // D-68: a person types y. A script or an agent cannot pass a flag to skip it.
    if (!io.isTTY)
      throw new UserActionError(
        "CONFIRMATION_REQUIRED",
        "run this yourself in a terminal",
      );
    const id = args[0]!;
    const store = resolveStorePath();
    await assertStoreAvailable(store);
    const note = await action.read(store, id);
    out(describe(note, action.heading(note)));
    const older =
      action.command === "delete"
        ? await readIndex(store, [] as string[], (index) =>
            index.olderVersions(id),
          )
        : [];
    const answer = await io.ask(
      older.length > 0
        ? `It replaced ${older.length} older ${older.length === 1 ? "version" : "versions"}. Type y to delete ${older.length === 1 ? "both" : "them all"}, only to delete just this note and show the older one again, anything else to cancel: `
        : `Type y to ${action.command}, anything else to cancel: `,
    );
    const onlyThis = older.length > 0 && /^only$/iu.test(answer.trim());
    if (!onlyThis && !/^y(es)?$/iu.test(answer.trim())) {
      out("Cancelled. Nothing changed.\n");
      return 1;
    }
    const result = await action.act(store, id, note.bodySha256, {
      stderr: (line) => err(line),
      older: onlyThis ? [] : older,
    });
    out(action.done(result));
    if (result.indexStale) err("[memoir] INDEX_STALE: run memoir reindex\n");
    return 0;
  } catch (error) {
    const code =
      error instanceof UserActionError
        ? `${error.code}: ${error.message}`
        : cliFailure(error);
    err(`[memoir] ${code}\n`);
    return 1;
  }
}

const APPROVE: NoteAction = {
  command: "approve",
  read: readHeldNote,
  heading: (note) =>
    `Approve held note ${note.memory.id} into ${note.memory.project}. It stays marked flagged.`,
  act: approveHeld,
  done: (r) =>
    `Approved ${r.id} into ${r.project} as flagged.${commitNote(r)}\n`,
};

const REJECT: NoteAction = {
  command: "reject",
  read: readHeldNote,
  heading: (note) =>
    `Reject held note ${note.memory.id}. It is deleted from review/; git can restore it.`,
  act: rejectHeld,
  done: (r) => `Rejected ${r.id}.${commitNote(r)}\n`,
};

const DELETE: NoteAction = {
  command: "delete",
  read: readStoredNote,
  heading: (note) =>
    `Delete memory ${note.memory.id} from ${note.memory.project}. Git can restore it.`,
  act: deleteMemory,
  done: (r) => `Deleted ${r.id} from ${r.project}.${commitNote(r)}\n`,
};

type Writer = (text: string) => void;
const stdout: Writer = (t) => process.stdout.write(t);
const stderr: Writer = (t) => process.stderr.write(t);

/** `memoir approve <id>` (D-42, SPEC 9.6 item 5). Returns the exit code. */
export function runApprove(
  args: readonly string[],
  out: Writer = stdout,
  err: Writer = stderr,
  io: ConfirmIO = terminalConfirm(),
): Promise<number> {
  return runNoteAction(APPROVE, args, out, err, io);
}

/** `memoir reject <id>`: deletes a held note from review/. */
export function runReject(
  args: readonly string[],
  out: Writer = stdout,
  err: Writer = stderr,
  io: ConfirmIO = terminalConfirm(),
): Promise<number> {
  return runNoteAction(REJECT, args, out, err, io);
}

/** `memoir delete <id>`: deletes an active or flagged note from projects/. */
export function runDelete(
  args: readonly string[],
  out: Writer = stdout,
  err: Writer = stderr,
  io: ConfirmIO = terminalConfirm(),
): Promise<number> {
  return runNoteAction(DELETE, args, out, err, io);
}
