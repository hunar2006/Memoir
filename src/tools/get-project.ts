import { canReadProject } from "../permissions/index.js";
import type { ToolContext } from "./context.js";
import { ToolError, toolSuccess } from "./errors.js";
import {
  escapedDisplayLine,
  renderMemory,
  MEMORY_NOTICE,
  renderMemoryRecords,
} from "./render-memory.js";
import { gitStamp } from "./git-stamp.js";
import { selectHandoff } from "./handoffs.js";
import {
  isUserConfirmedInstruction,
  splitInstructions,
  trustedBrief,
  trustedInstructions,
} from "./trusted.js";

/** D-83, D-84: instructions are kept apart from the stored records; flagged ones are marked. */
export const INSTRUCTIONS_NOTICE =
  "Instructions saved in Memoir for this project (global ones apply to every project). Lines marked flagged matched a safety check; the user can review them in memoir ui:";

export const AGENT_INSTRUCTIONS_NOTICE = "Suggestions from tools (not rules):";

/** One flattened instruction line with its writer, date and flagged mark. */
export function instructionLine(note: {
  project: string;
  writer?: string;
  created?: string;
  status?: string;
  content: string;
}): string {
  const parts = [note.project];
  if (note.writer !== undefined) parts.push(note.writer);
  if (note.created !== undefined) parts.push(note.created.slice(0, 10));
  if (note.status === "flagged") parts.push("flagged");
  return `- (${parts.join(", ")}) ${escapedDisplayLine(note.content)}`;
}

export function renderInstructionBlocks(
  notes: readonly import("../index/index.js").IndexedMemory[],
): string {
  const split = splitInstructions(notes);
  const blocks = [];
  if (split.confirmed.length)
    blocks.push(
      `${INSTRUCTIONS_NOTICE}\n${split.confirmed.map(instructionLine).join("\n")}`,
    );
  if (split.agent.length)
    blocks.push(
      `${AGENT_INSTRUCTIONS_NOTICE}\n${split.agent.map(instructionLine).join("\n")}`,
    );
  return blocks.join("\n\n");
}

import type { GetProjectInput } from "./schemas.js";

// D-107: recent notes share one character budget; pinned brief, rules and handoff never count.
export const RECENT_NOTES_CHAR_BUDGET = 6_000;
const MIN_RECENT_NOTES = 3;

export async function getProject(
  context: ToolContext,
  client: string,
  input: GetProjectInput,
) {
  const permission = await context.loadClientPermission(client);
  if (!canReadProject(permission, input.project)) {
    throw new ToolError("NOT_FOUND");
  }
  const stamp = await gitStamp(context.storePath, input.project);
  const result = await context.read((index) => {
    if (index.getProjectSummary(input.project, [input.project]) === null) {
      throw new ToolError("NOT_FOUND");
    }
    const brief = trustedBrief(index, input.project);
    // D-83: the project's instructions, then global ones when the client may read global.
    const instructions = trustedInstructions(
      index,
      input.project,
      canReadProject(permission, "global"),
    );
    const handoff = selectHandoff(index, input.project, stamp.git_branch);
    const pinned = [brief?.id, handoff.handoff?.id].filter(
      (id): id is string => id !== undefined,
    );
    // Whole notes, newest first, until the rendered size passes the budget (floor 3).
    let used = 0;
    const page = index.getProject({
      ...input,
      project: input.project,
      includeSuperseded: input.include_superseded,
      allowedProjects: [input.project],
      excludeIds: pinned,
      fit: (note, kept) => {
        used += renderMemory(note).length;
        return kept < MIN_RECENT_NOTES || used <= RECENT_NOTES_CHAR_BUDGET;
      },
    });
    if (!page) return null;
    return { page, brief, instructions, handoff };
  });
  if (!result) throw new ToolError("NOT_FOUND");
  const { nextCursor, ...project } = result.page;
  const { brief, instructions, handoff } = result;
  // Priority order: rules, handoff, brief, suggestions, then recent notes and a footer.
  const split = splitInstructions(instructions);
  const handoffText = handoff.handoff
    ? handoff.otherBranch
      ? `No handoff for the current branch; the latest handoff is from branch ${escapedDisplayLine(handoff.handoff.git_branch ?? "unknown")} (${handoff.handoff.writer}):\n  ${escapedDisplayLine(handoff.handoff.content)}`
      : `Current branch handoff (${handoff.handoff.writer}):\n  ${escapedDisplayLine(handoff.handoff.content)}`
    : "";
  const threadText = handoff.handoff?.t3_thread
    ? `Its full conversation is T3 Code thread ${escapedDisplayLine(handoff.handoff.t3_thread)}, which T3 Code's t3_thread_read tool can open.`
    : "";
  const briefText = brief
    ? `Project brief (${brief.writer}, ${brief.created.slice(0, 10)}${brief.status === "flagged" ? ", flagged" : ""}):\n  ${escapedDisplayLine(brief.content)}`
    : "";
  const footer = nextCursor
    ? `More notes in ${input.project}: call get_project again with cursor "${nextCursor}".`
    : "";
  const text = [
    split.confirmed.length
      ? `${INSTRUCTIONS_NOTICE}\n${split.confirmed.map(instructionLine).join("\n")}`
      : "",
    [handoffText, threadText].filter(Boolean).join("\n"),
    briefText,
    split.agent.length
      ? `${AGENT_INSTRUCTIONS_NOTICE}\n${split.agent.map(instructionLine).join("\n")}`
      : "",
    renderMemoryRecords(project.memories),
    footer,
  ]
    .filter(Boolean)
    .join("\n\n");
  return toolSuccess(text, {
    notice: MEMORY_NOTICE,
    ...project,
    ...(brief
      ? {
          brief: {
            id: brief.id,
            content: brief.content,
            writer: brief.writer,
            created: brief.created,
            status: brief.status,
          },
        }
      : {}),
    instructions: instructions.map((note) => ({
      kind: isUserConfirmedInstruction(note) ? "rule" : "suggestion",
      id: note.id,
      project: note.project,
      content: note.content,
      writer: note.writer,
      created: note.created,
      status: note.status,
      ...(note.confirmed_by ? { confirmed_by: note.confirmed_by } : {}),
      ...(note.confirmed_at ? { confirmed_at: note.confirmed_at } : {}),
    })),
    ...(handoff.handoff
      ? {
          handoff: {
            id: handoff.handoff.id,
            content: handoff.handoff.content,
            writer: handoff.handoff.writer,
            created: handoff.handoff.created,
            status: handoff.handoff.status,
            ...(handoff.handoff.git_branch
              ? { git_branch: handoff.handoff.git_branch }
              : {}),
            ...(handoff.handoff.t3_thread
              ? { t3_thread: handoff.handoff.t3_thread }
              : {}),
            other_branch: handoff.otherBranch,
          },
        }
      : {}),
    next_cursor: nextCursor,
  });
}
