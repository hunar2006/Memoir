import type { IndexedMemory, MemoryIndex } from "../index/index.js";
import {
  displayHiddenCodePoints,
  flattenDisplayLine,
  MEMORY_NOTICE,
} from "../tools/render-memory.js";

export const DEFAULT_TIMELINE_LIMIT = 25;
export const MAX_TIMELINE_LIMIT = 200;
const SUMMARY_MAX = 120;

export type TimelineKind =
  "brief" | "handoff" | "decision" | "instruction" | "note";

export interface TimelineOptions {
  project?: string;
  /** Allow-list of readable projects; the timeline never leaves it. */
  projects?: readonly string[];
  branch?: string;
  writer?: string;
  since?: string;
  until?: string;
  limit?: number;
  cursor?: string;
  includeSuperseded?: boolean;
  includeInstructions?: boolean;
}

export interface TimelineEntry {
  id: string;
  project: string;
  created: string;
  writer: string;
  status: IndexedMemory["status"];
  flags: string[];
  tags: string[];
  kind: TimelineKind;
  git_branch?: string;
  git_commit?: string;
  summary: string;
  content: string;
  superseded_by?: string;
}

export interface TimelineResult {
  entries: TimelineEntry[];
  nextCursor: string | null;
  filters: {
    project?: string;
    branch?: string;
    writer?: string;
    since?: string;
    until?: string;
  };
  projects: string[];
}

const DECISION_MARKER = /^(?:#+\s*)?(?:decision|decided|D-\d+)\b/iu;
const HANDOFF_MARKER = /^(?:#+\s*)?handoff\b/iu;

/** Tags win; otherwise a leading "Decision:", "D-12" or "Handoff" marker. Read only. */
export function classifyKind(
  tags: readonly string[],
  content: string,
): TimelineKind {
  if (tags.includes("instruction")) return "instruction";
  if (tags.includes("brief")) return "brief";
  if (tags.includes("handoff")) return "handoff";
  if (tags.includes("decision")) return "decision";
  const head = content.trimStart();
  if (HANDOFF_MARKER.test(head)) return "handoff";
  if (DECISION_MARKER.test(head)) return "decision";
  return "note";
}

function summarize(content: string): string {
  const first =
    content.split(/\r?\n/u).find((line) => line.trim() !== "") ?? "";
  const flat = flattenDisplayLine(first);
  return flat.length > SUMMARY_MAX
    ? `${flat.slice(0, SUMMARY_MAX - 3)}...`
    : flat;
}

function toEntry(m: IndexedMemory): TimelineEntry {
  return {
    id: m.id,
    project: m.project,
    created: m.created,
    writer: m.writer,
    status: m.status,
    flags: m.flags,
    tags: m.tags,
    kind: classifyKind(m.tags, m.content),
    ...(m.git_branch ? { git_branch: m.git_branch } : {}),
    ...(m.git_commit ? { git_commit: m.git_commit } : {}),
    summary: summarize(m.content),
    content: m.content,
    ...(m.superseded_by ? { superseded_by: m.superseded_by } : {}),
  };
}

/** Newest first, one keyset page. Index errors (bad filter, cursor) pass through. */
export function readTimeline(
  index: MemoryIndex,
  options: TimelineOptions = {},
): TimelineResult {
  const limit = Math.min(
    options.limit ?? DEFAULT_TIMELINE_LIMIT,
    MAX_TIMELINE_LIMIT,
  );
  const { items, nextCursor } = index.list({
    ...(options.project !== undefined ? { project: options.project } : {}),
    ...(options.projects !== undefined ? { projects: options.projects } : {}),
    ...(options.branch !== undefined ? { branch: options.branch } : {}),
    ...(options.writer !== undefined ? { writer: options.writer } : {}),
    ...(options.since !== undefined ? { since: options.since } : {}),
    ...(options.until !== undefined ? { until: options.until } : {}),
    ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
    includeSuperseded: options.includeSuperseded === true,
    includeInstructions: options.includeInstructions === true,
    limit,
  });
  const filters: TimelineResult["filters"] = {};
  for (const key of [
    "project",
    "branch",
    "writer",
    "since",
    "until",
  ] as const) {
    const value = options[key];
    if (value !== undefined) filters[key] = value;
  }
  return {
    entries: items.map(toEntry),
    nextCursor,
    filters,
    projects: index.listProjects(options.projects),
  };
}

function entryLine(e: TimelineEntry, prefix: string): string {
  const parts = [prefix, `[${e.project}]`];
  if (e.git_branch) parts.push(`(${flattenDisplayLine(e.git_branch)})`);
  parts.push(e.writer, `[${e.kind}]`);
  if (e.status === "flagged") parts.push("[flagged]");
  if (e.superseded_by) parts.push("[superseded]");
  parts.push(e.summary);
  return parts.join(" ");
}

/**
 * Plain text grouped by UTC date, newest first. `full` adds each body indented
 * under its line; `compact` prints one line per entry with the date inline.
 */
export function formatTimelineText(
  result: TimelineResult,
  options: { compact?: boolean; full?: boolean } = {},
): string {
  if (result.entries.length === 0) return "No notes match this timeline.\n";
  const lines = [MEMORY_NOTICE];
  let day = "";
  for (const e of result.entries) {
    const date = e.created.slice(0, 10);
    const time = e.created.slice(11, 16);
    if (options.compact) {
      lines.push(entryLine(e, `${date} ${time}`));
    } else {
      if (date !== day) {
        lines.push("", `${date} (UTC)`);
        day = date;
      }
      lines.push(entryLine(e, `  ${time}`));
    }
    if (options.full) {
      for (const line of displayHiddenCodePoints(e.content).split(/\r?\n/u)) {
        lines.push(`      ${line}`);
      }
    }
  }
  if (result.nextCursor) lines.push("", `More: --cursor ${result.nextCursor}`);
  return `${lines.join("\n")}\n`;
}
