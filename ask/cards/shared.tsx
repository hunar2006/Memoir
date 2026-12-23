import { wordJoiners } from "../../src/safety/joiners";
import { useCallback, useEffect, useRef, useState } from "react";
import { Icon, type IconName, writerIconName } from "./icons";
import type { TextSegment } from "./types";

export function formatCount(n: number, one: string, many: string): string {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}

/** "Today, 10:29 AM", "Yesterday, 10:29 PM" or "Dec 13, 10:29 PM". */
export function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const time = date.toLocaleTimeString(undefined, { timeStyle: "short" });
  const day = (d: Date) => d.toLocaleDateString("en-CA");
  const now = new Date();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (day(date) === day(now)) return `Today, ${time}`;
  if (day(date) === day(yesterday)) return `Yesterday, ${time}`;
  return `${date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  })}, ${time}`;
}

const ageUnits = [
  [365 * 86400, "year"],
  [30 * 86400, "month"],
  [86400, "day"],
  [3600, "hour"],
  [60, "minute"],
  [1, "second"],
] as const;

function formatAge(date: Date): string {
  const seconds = (date.getTime() - Date.now()) / 1000;
  const [size, unit] = ageUnits.find(([n]) => Math.abs(seconds) >= n) ?? [
    1,
    "second",
  ];
  return new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(
    Math.trunc(seconds / size),
    unit,
  );
}

/** A short date or relative age with the full date on hover. */
export function When({
  iso,
  relative = false,
}: {
  iso: string;
  relative?: boolean;
}) {
  const date = new Date(iso);
  return (
    <time
      dateTime={iso}
      title={
        Number.isNaN(date.getTime())
          ? undefined
          : date.toLocaleString(undefined, {
              dateStyle: "full",
              timeStyle: "short",
            })
      }
    >
      {relative && !Number.isNaN(date.getTime())
        ? formatAge(date)
        : formatDateTime(iso)}
    </time>
  );
}

export function formatDateHeading(isoOrDay: string): string {
  const normalized =
    isoOrDay.length === 10 ? `${isoOrDay}T12:00:00Z` : isoOrDay;
  const date = new Date(normalized);
  return Number.isNaN(date.getTime())
    ? isoOrDay
    : date.toLocaleDateString(undefined, { dateStyle: "medium" });
}

export function formatTimeShort(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? iso.slice(11, 16)
    : date.toLocaleTimeString(undefined, { timeStyle: "short" });
}

export function formatSinceLabel(since: string): string {
  const trimmed = since.trim();
  const rel = /^(\d+)\s*([hdwm])$/iu.exec(trimmed);
  if (rel) {
    const n = Number(rel[1]);
    const unit = rel[2]!.toLowerCase();
    if (unit === "h") return `last ${formatCount(n, "hour", "hours")}`;
    if (unit === "d") return `last ${formatCount(n, "day", "days")}`;
    if (unit === "w") return `last ${formatCount(n, "week", "weeks")}`;
    if (unit === "m") return `last ${formatCount(n, "minute", "minutes")}`;
  }
  const date = new Date(trimmed);
  if (!Number.isNaN(date.getTime())) {
    return trimmed.length <= 10
      ? formatDateHeading(trimmed)
      : formatDateTime(trimmed);
  }
  return trimmed;
}

export function plainReason(sentence: string): string {
  return sentence.replace(/^It (\w)/u, (_, c: string) => c.toUpperCase());
}

export function countCodePoints(text: string): number {
  return Array.from(text).length;
}

export function shortId(id: string): string {
  return id.length > 12 ? id.slice(0, 12) : id;
}

export function isNotFoundError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as {
    code?: unknown;
    status?: unknown;
    message?: unknown;
  };
  if (record.code === "NOT_FOUND" || record.status === 404) return true;
  if (
    typeof record.message === "string" &&
    record.message.includes("NOT_FOUND")
  )
    return true;
  return false;
}

const ERROR_COPY: Readonly<Record<string, string>> = {
  OFFLINE: "Memoir stopped, so this view cannot reach it.",
  NO_SESSION: "This session ended. Reopen Memoir to continue.",
  FORBIDDEN: "This request was refused by Memoir.",
  NOT_FOUND: "That item was not found.",
  BODY_CHANGED: "This note changed since it loaded. Reload and try again.",
  LOCK_TIMEOUT: "Another Memoir process is writing. Try again in a moment.",
  GIT_UNAVAILABLE: "Git is not available, so history cannot be updated.",
  INVALID_INPUT: "The request parameters were not accepted by Memoir.",
  INVALID_RECORD: "This file is not a valid note.",
};

export function errorMessage(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code in ERROR_COPY) {
      return ERROR_COPY[code]!;
    }
    if (typeof code === "string" && code.length > 0) {
      return `Could not load this view (${code}).`;
    }
  }
  return "Could not load this view. Try again.";
}

function isHiddenCodePoint(cp: number): boolean {
  return (
    (cp >= 0x0000 && cp <= 0x0008) ||
    cp === 0x000b ||
    cp === 0x000c ||
    (cp >= 0x000e && cp <= 0x001f) ||
    cp === 0x007f ||
    cp === 0x00ad ||
    cp === 0x115f ||
    cp === 0x1160 ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    cp === 0x2800 ||
    cp === 0x3164 ||
    cp === 0xfeff ||
    cp === 0xffa0 ||
    (cp >= 0xe0000 && cp <= 0xe007f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  );
}

export function splitHiddenText(text: string): TextSegment[] {
  const parts: TextSegment[] = [];
  let plain = "";
  const joiners = wordJoiners(text);
  let offset = 0;
  for (const ch of text) {
    const at = offset;
    offset += ch.length;
    const cp = ch.codePointAt(0)!;
    if (!isHiddenCodePoint(cp) || joiners.has(at)) {
      plain += ch;
      continue;
    }
    if (plain !== "") {
      parts.push({ text: plain, hidden: false });
      plain = "";
    }
    const hex = cp.toString(16).toUpperCase().padStart(4, "0");
    parts.push({ text: `\\u{${hex}}`, hidden: true });
  }
  if (plain !== "") parts.push({ text: plain, hidden: false });
  return parts;
}

export function SegmentsText({ parts }: { parts: readonly TextSegment[] }) {
  if (parts.length === 0) {
    return <span className="ask-muted">(empty note)</span>;
  }
  return (
    <>
      {parts.map((part, index) =>
        part.hidden ? (
          <span
            key={index}
            className="ask-hidden-chip"
            title="Hidden character"
          >
            {part.text}
          </span>
        ) : (
          <span key={index}>{part.text}</span>
        ),
      )}
    </>
  );
}

export function PlainTextWithHidden({ text }: { text: string }) {
  const parts = splitHiddenText(text);
  return <SegmentsText parts={parts} />;
}

// Each connected app shows its own logo and current name; the writer id stays as stored.
const APPS: Readonly<Record<string, readonly [string, string]>> = {
  "claude-desktop": ["Claude Desktop", "claude"],
  "claude-code": ["Claude Code", "claude"],
  cursor: ["Grok Build", "grok-build"],
  codex: ["Codex", "chatgpt"],
  antigravity: ["Antigravity", "antigravity"],
};

// Writers that are not apps get a plain name too; ids never show as names.
const OTHER_NAMES: Readonly<Record<string, string>> = {
  user: "You",
  "import-claude": "Claude import",
  "import-chatgpt": "ChatGPT import",
  external: "Outside Memoir",
};

/** The app's current name for a writer id, or the id itself. */
export const appName = (writer: string): string =>
  APPS[writer]?.[0] ?? OTHER_NAMES[writer] ?? writer;

export function WriterBadge({ writer }: { writer: string }) {
  const app = APPS[writer];
  return (
    <span className="ask-who" title={writer}>
      {app ? (
        <img
          className={
            app[1] === "grok-build" || app[1] === "chatgpt"
              ? "app-logo mono"
              : "app-logo"
          }
          src={`/apps/${app[1]}.png`}
          alt=""
        />
      ) : (
        <Icon name={writerIconName(writer)} size="sm" />
      )}
      <bdi>{appName(writer)}</bdi>
    </span>
  );
}

export type StatusKind = "on" | "off" | "warn" | "held" | "flag";

const STATUS_ICON: Readonly<Record<StatusKind, IconName>> = {
  on: "check",
  off: "minus",
  warn: "warn",
  held: "alert",
  flag: "flag",
};

export function StatusBadge({
  kind,
  label,
}: {
  kind: StatusKind;
  label: string;
}) {
  return (
    <span className={`ask-status ask-st-${kind}`}>
      <Icon name={STATUS_ICON[kind]} size="sm" />
      <span>{label}</span>
    </span>
  );
}

export function SkeletonBlock({
  rows = 4,
  compact = false,
}: {
  rows?: number;
  compact?: boolean;
}) {
  return (
    <div
      className={compact ? "ask-skeleton ask-skeleton-compact" : "ask-skeleton"}
      role="status"
      aria-busy="true"
      aria-label="Loading"
    >
      <span className="ask-skel-title" />
      {Array.from({ length: rows }, (_, i) => (
        <span
          key={i}
          className={
            i % 2 === 0 ? "ask-skel-line ask-skel-wide" : "ask-skel-line"
          }
        />
      ))}
    </div>
  );
}

export function EmptyBlock({
  title,
  body,
  actionLabel,
  onAction,
}: {
  title: string;
  body?: string;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <div className="ask-empty">
      <h3 className="ask-empty-title">{title}</h3>
      {body ? <p className="ask-empty-body">{body}</p> : null}
      {actionLabel && onAction ? (
        <button type="button" className="ask-btn" onClick={onAction}>
          {actionLabel}
        </button>
      ) : null}
    </div>
  );
}

export function NotFoundBlock({
  title,
  body,
  actionLabel,
  onAction,
}: {
  title: string;
  body: string;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <div className="ask-empty ask-not-found" role="status">
      <StatusBadge kind="warn" label="Not found" />
      <h3 className="ask-empty-title">{title}</h3>
      <p className="ask-empty-body">{body}</p>
      {actionLabel && onAction ? (
        <button type="button" className="ask-btn" onClick={onAction}>
          {actionLabel}
        </button>
      ) : null}
    </div>
  );
}

export function ErrorBlock({
  message,
  onRetry,
}: {
  message: string;
  onRetry?: () => void;
}) {
  return (
    <div className="ask-error" role="alert">
      <StatusBadge kind="warn" label="Error" />
      <p className="ask-error-text">{message}</p>
      {onRetry ? (
        <button type="button" className="ask-btn ask-btn-sm" onClick={onRetry}>
          <Icon name="refresh" size="sm" />
          <span>Try again</span>
        </button>
      ) : null}
    </div>
  );
}

export function useCopyState() {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, []);

  const copy = useCallback(async (key: string, value: string) => {
    setCopyError(null);
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopiedKey(null), 2000);
    } catch {
      setCopyError("Clipboard access was denied.");
    }
  }, []);

  return { copiedKey, copyError, copy };
}

export interface ParsedHandoff {
  readonly structured: boolean;
  readonly goal?: string;
  readonly done: readonly string[];
  readonly decisions: readonly string[];
  readonly files: readonly string[];
  readonly next: readonly string[];
  readonly openQuestions: readonly string[];
  readonly raw: string;
}

type HandoffSection =
  "goal" | "done" | "decisions" | "files" | "next" | "openQuestions";
type HandoffListSection = Exclude<HandoffSection, "goal">;

const HANDOFF_LABELS: Readonly<Record<string, HandoffSection>> = {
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

const HANDOFF_LABEL_PATTERN =
  "(goal|done|decisions?|files?|next(?: steps?)?|open(?: questions?)?)";
const HANDOFF_HEADING = new RegExp(
  `^#{1,6}\\s+${HANDOFF_LABEL_PATTERN}\\s*:?\\s*$`,
  "iu",
);
const HANDOFF_LABEL_LINE = new RegExp(
  `^(?:\\*\\*)?${HANDOFF_LABEL_PATTERN}(?:\\*\\*)?\\s*:(?:\\*\\*)?\\s*(.*)$`,
  "iu",
);
const HANDOFF_BULLET = /^(?:[-*+]|\d+[.)])\s+(.*)$/u;

export function parseHandoffContent(body: string): ParsedHandoff {
  const lists: Record<HandoffListSection, string[]> = {
    done: [],
    decisions: [],
    files: [],
    next: [],
    openQuestions: [],
  };
  const goal: string[] = [];
  const seen = new Set<HandoffSection>();
  let current: HandoffSection | undefined;

  for (const rawLine of body.replace(/\r\n?/gu, "\n").split("\n")) {
    const line = rawLine.trim();
    if (line === "") continue;
    const heading = HANDOFF_HEADING.exec(line);
    const labeled = heading ? undefined : HANDOFF_LABEL_LINE.exec(line);
    if (heading || labeled) {
      const key = (heading ?? labeled)![1]!.toLowerCase().replace(/\s+/gu, " ");
      current = HANDOFF_LABELS[key];
      if (!current) continue;
      seen.add(current);
      const inline = labeled?.[2]?.trim() ?? "";
      if (inline) {
        if (current === "goal") {
          goal.push(inline);
        } else {
          const parts =
            current === "files" ? inline.split(",") : inline.split(";");
          for (const part of parts) {
            const clean = part.trim();
            if (clean) lists[current].push(clean);
          }
        }
      }
      continue;
    }
    if (current === undefined) break;
    const item = HANDOFF_BULLET.exec(line)?.[1]?.trim() ?? line;
    if (current === "goal") goal.push(item);
    else if (item) lists[current].push(item);
  }

  const structured = seen.size >= 2 || (seen.has("goal") && seen.has("next"));
  if (!structured) {
    return {
      structured: false,
      done: [],
      decisions: [],
      files: [],
      next: [],
      openQuestions: [],
      raw: body,
    };
  }
  return {
    structured: true,
    ...(goal.length > 0 ? { goal: goal.join(" ") } : {}),
    ...lists,
    raw: body,
  };
}
