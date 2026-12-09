import { escapedDisplayLine } from "./render-memory.js";

/** A handoff note's labeled sections; `structured` is false for freeform (v0.2.3) notes. */
export interface StructuredHandoff {
  readonly structured: boolean;
  readonly goal?: string;
  readonly done: readonly string[];
  readonly decisions: readonly string[];
  readonly files: readonly string[];
  readonly next: readonly string[];
  readonly openQuestions: readonly string[];
  readonly raw: string;
}

type Section =
  "goal" | "done" | "decisions" | "files" | "next" | "openQuestions";
type ListSection = Exclude<Section, "goal">;

const LABELS: Record<string, Section> = {
  goal: "goal",
  done: "done",
  decision: "decisions",
  decisions: "decisions",
  file: "files",
  files: "files",
  next: "next",
  "next step": "next",
  "next steps": "next",
  open: "openQuestions",
  "open question": "openQuestions",
  "open questions": "openQuestions",
};

const LABEL =
  "(goal|done|decisions?|files?|next(?: steps?)?|open(?: questions?)?)";
// "## Goal" (colon optional), or "Goal: text" / "**Goal:** text" (colon required).
const HEADING = new RegExp(`^#{1,6}\\s+${LABEL}\\s*:?\\s*$`, "iu");
const LABEL_LINE = new RegExp(
  `^(?:\\*\\*)?${LABEL}(?:\\*\\*)?\\s*:(?:\\*\\*)?\\s*(.*)$`,
  "iu",
);
const BULLET = /^(?:[-*+]|\d+[.)])\s+(.*)$/u;

const MAX_HANDOFF_CODE_POINTS = 8000;
const MAX_ITEM_CODE_POINTS = 1000;

function sectionOf(label: string): Section {
  return LABELS[label.toLowerCase().replace(/\s+/gu, " ")]!;
}

function splitInline(section: Section, text: string): string[] {
  const parts = section === "files" ? text.split(",") : text.split(";");
  return parts.map((part) => part.trim()).filter(Boolean);
}

export function parseHandoff(body: string): StructuredHandoff {
  const lists: Record<ListSection, string[]> = {
    done: [],
    decisions: [],
    files: [],
    next: [],
    openQuestions: [],
  };
  const goal: string[] = [];
  const seen = new Set<Section>();
  let current: Section | undefined;
  for (const rawLine of body.replace(/\r\n?/gu, "\n").split("\n")) {
    const line = rawLine.trim();
    if (line === "") continue;
    const heading = HEADING.exec(line);
    const labeled = heading ? undefined : LABEL_LINE.exec(line);
    if (heading || labeled) {
      current = sectionOf((heading ?? labeled)![1]!);
      seen.add(current);
      const inline = labeled?.[2]?.trim() ?? "";
      if (inline) {
        if (current === "goal") goal.push(inline);
        else lists[current].push(...splitInline(current, inline));
      }
      continue;
    }
    if (current === undefined) break;
    const item = BULLET.exec(line)?.[1]?.trim() ?? line;
    if (current === "goal") goal.push(item);
    else if (item) lists[current].push(item);
  }
  const structured = seen.size >= 2 || (seen.has("goal") && seen.has("next"));
  if (!structured)
    return {
      structured: false,
      done: [],
      decisions: [],
      files: [],
      next: [],
      openQuestions: [],
      raw: body,
    };
  return {
    structured: true,
    ...(goal.length ? { goal: goal.join(" ") } : {}),
    ...lists,
    raw: body,
  };
}

const oneLine = (text: string) => {
  const flat = text.replace(/\s+/gu, " ").trim();
  return Array.from(flat).slice(0, MAX_ITEM_CODE_POINTS).join("");
};

export function formatStructuredHandoff(input: {
  goal: string;
  done?: readonly string[];
  decisions?: readonly string[];
  files?: readonly string[];
  next: string | readonly string[];
  openQuestions?: readonly string[];
}): string {
  const clean = (items: readonly string[] | undefined) =>
    (items ?? []).map(oneLine).filter(Boolean);
  const sections: [string, string[]][] = [
    ["Done", clean(input.done)],
    ["Decisions", clean(input.decisions)],
    ["Files", clean(input.files)],
    ["Next", clean(typeof input.next === "string" ? [input.next] : input.next)],
    ["Open questions", clean(input.openQuestions)],
  ];
  const render = () =>
    [
      `Goal: ${oneLine(input.goal)}`,
      ...sections
        .filter(([, items]) => items.length)
        .map(
          ([label, items]) =>
            `${label}:\n${items.map((i) => `- ${i}`).join("\n")}`,
        ),
    ].join("\n\n") + "\n";
  let text = render();
  // Drop items from the longest section until the note fits the store's body limit.
  while (Array.from(text).length > MAX_HANDOFF_CODE_POINTS) {
    const longest = sections.reduce((a, b) =>
      b[1].length > a[1].length ? b : a,
    );
    longest[1].pop();
    text = render();
  }
  return text;
}

/** An indented summary for a terminal or agent; hidden code points are shown escaped. */
export function renderHandoffBriefing(parsed: StructuredHandoff): string {
  // Escaped like a record body: this text is read by agents and pasted into chats.
  const flat = escapedDisplayLine;
  if (!parsed.structured)
    return parsed.raw
      .split(/\r?\n/u)
      .map(flat)
      .filter(Boolean)
      .map((line) => `  ${line}`)
      .join("\n");
  const lines: string[] = [];
  if (parsed.goal) lines.push(`  Goal: ${flat(parsed.goal)}`);
  const lists: [string, readonly string[]][] = [
    ["Done", parsed.done],
    ["Decisions", parsed.decisions],
    ["Files", parsed.files],
    ["Next", parsed.next],
    ["Open questions", parsed.openQuestions],
  ];
  for (const [label, items] of lists) {
    if (!items.length) continue;
    lines.push(`  ${label}:`);
    for (const item of items) lines.push(`    - ${flat(item)}`);
  }
  return lines.join("\n");
}
