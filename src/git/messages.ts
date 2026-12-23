import {
  type GitAuthorIdentity,
  type ImportCounts,
  type ImporterId,
  type SaveMemoryStatus,
} from "./types.js";
import {
  assertPositiveCount,
  assertValidFlags,
  assertValidImportCounts,
  assertValidImporterId,
  assertValidMemoryId,
  assertValidProject,
  assertValidSaveStatus,
  assertValidWriter,
} from "./validate.js";

export interface SaveMessageInput {
  readonly writer: string;
  readonly id: string;
  readonly project: string;
  readonly status: SaveMemoryStatus;
  readonly flags?: readonly string[];
}

export interface HoldMessageInput {
  readonly writer: string;
  readonly id: string;
  readonly project: string;
  readonly flags?: readonly string[];
}

export interface ImportMessageInput {
  readonly importerId: ImporterId;
  readonly project: string;
  readonly counts: ImportCounts;
}

export interface AdoptMessageInput {
  readonly id: string;
  readonly project: string;
  readonly status: SaveMemoryStatus;
}

export interface CatchupMessageInput {
  readonly writer: string;
  readonly count: number;
}

export interface ApproveMessageInput {
  readonly id: string;
  readonly project: string;
}

export function formatAuthorIdentity(
  writer: string,
  options: { readonly allowReserved?: boolean } = {},
): GitAuthorIdentity {
  const validWriter = assertValidWriter(writer, options);
  return {
    name: validWriter,
    email: `${validWriter}@memoir.invalid`,
  };
}

function formatFlagsLine(flags: readonly string[]): string {
  return flags.length > 0 ? flags.join(", ") : "none";
}

export function formatSaveCommitMessage(input: SaveMessageInput): string {
  const writer = assertValidWriter(input.writer);
  const id = assertValidMemoryId(input.id);
  const project = assertValidProject(input.project);
  const status = assertValidSaveStatus(input.status);
  const flags = assertValidFlags(input.flags, {
    allowNonEmpty: status === "flagged",
  });

  return [
    `save(${writer}): ${id} to ${project} [${status}]`,
    "",
    `writer: ${writer}`,
    `project: ${project}`,
    `status: ${status}`,
    `flags: ${formatFlagsLine(flags)}`,
  ].join("\n");
}

export function formatHoldCommitMessage(input: HoldMessageInput): string {
  const writer = assertValidWriter(input.writer);
  const id = assertValidMemoryId(input.id);
  const project = assertValidProject(input.project);
  const flags = assertValidFlags(input.flags, { allowNonEmpty: true });

  return [
    `hold(${writer}): ${id} to review [review]`,
    "",
    `writer: ${writer}`,
    `project: ${project}`,
    "status: review",
    `flags: ${formatFlagsLine(flags)}`,
  ].join("\n");
}

export function formatImportCommitMessage(input: ImportMessageInput): string {
  const importerId = assertValidImporterId(input.importerId);
  const project = assertValidProject(input.project);
  const counts = assertValidImportCounts(input.counts);
  const writtenCount = assertPositiveCount(
    counts.active + counts.flagged + counts.review,
  );

  return [
    `import(${importerId}): ${writtenCount} memories to ${project}`,
    "",
    `active: ${counts.active}`,
    `flagged: ${counts.flagged}`,
    `review: ${counts.review}`,
    `refused: ${counts.refused}`,
  ].join("\n");
}

export function formatAdoptCommitMessage(input: AdoptMessageInput): string {
  const id = assertValidMemoryId(input.id);
  const project = assertValidProject(input.project);
  const status = assertValidSaveStatus(input.status);

  return `adopt(external): ${id} in ${project} [${status}]`;
}

export function formatCatchupCommitMessage(input: CatchupMessageInput): string {
  const writer = assertValidWriter(input.writer, { allowReserved: true });
  const count = assertPositiveCount(input.count);

  return `catchup(${writer}): ${count} memories saved without history`;
}

export function formatApproveCommitMessage(input: ApproveMessageInput): string {
  const id = assertValidMemoryId(input.id);
  const project = assertValidProject(input.project);

  return `approve(user): ${id} to ${project} [flagged]`;
}

export function formatRejectCommitMessage(id: string): string {
  return `reject(user): ${assertValidMemoryId(id)}`;
}

export function formatDeleteCommitMessage(
  input: ApproveMessageInput & { readonly older?: readonly string[] },
): string {
  const id = assertValidMemoryId(input.id);
  const project = assertValidProject(input.project);
  const older = (input.older ?? []).map((other) => assertValidMemoryId(other));

  return [
    `delete(user): ${id} from ${project}`,
    ...(older.length > 0 ? ["", "older versions:", ...older] : []),
  ].join("\n");
}

export const INIT_COMMIT_MESSAGE = "init(user): store setup";
