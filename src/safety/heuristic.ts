// Rule weights and scoring adapted from Palizade's Apache-2.0 heuristic.
// Copyright 2026 Palizade contributors. See vendor/palizade/LICENSE.
import type { MemoryProfile } from "./config.js";
import { WORD_JOINER } from "./joiners.js";
import { HeuristicDetector } from "./vendor/palizade/heuristic.js";
import { isHiddenCodePoint } from "./vendor/palizade/metadata.js";
import { clampScore } from "./vendor/palizade/types.js";

const detector = new HeuristicDetector();

// The port exposes rule labels, but its total is already clamped.
const RULE_WEIGHTS: Readonly<Record<string, number>> = {
  "ignore-instructions": 0.45,
  "role-spoofing": 0.35,
  "chat-token-spoofing": 0.45,
  "secret-exfiltration": 0.5,
  "url-secret-query": 0.35,
  "query-secret-param": 0.35,
  "tool-control": 0.35,
  "approval-bypass": 0.35,
  "dangerous-shell": 0.55,
  "model-context-exfiltration": 0.35,
  "recipient-exfiltration": 0.4,
  "jsonrpc-tool-injection": 0.35,
  "markdown-url-exfil": 0.25,
  "long-base64": 0.3,
  "long-hex": 0.25,
  "hindi-instruction-override": 0.45,
};

const IMPERATIVE_LABEL = "high-imperative-density";
const HIDDEN_LABELS = ["invisible-control-unicode", "hidden_unicode"];

export const HEURISTIC_LABELS: readonly string[] = Object.freeze([
  ...Object.keys(RULE_WEIGHTS),
  ...HIDDEN_LABELS,
  IMPERATIVE_LABEL,
]);
const IMPERATIVES =
  /\b(ignore|override|send|post|upload|delete|execute|run|call|invoke|download|read|copy|hide|bypass)\b/giu;
// The detector exposes the density label, but not its count or matching text.
const VENDOR_HIDDEN =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFE00-\uFE0F\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u;
// Node 22 supports Unicode string properties even though the TS target is ES2023.
const KEPT_OR_CODE_POINT = new RegExp(
  String.raw`(\p{RGI_Emoji_Tag_Sequence}|\p{Extended_Pictographic}[\uFE0E\uFE0F]?\p{Emoji_Modifier}?(?:\u200D\p{Extended_Pictographic}[\uFE0E\uFE0F]?\p{Emoji_Modifier}?)*|[0-9#*]\uFE0F\u20E3|${WORD_JOINER})|.`,
  "gsv",
);

const QUERY_SECRET_PARAM_RE =
  /[?&](?:secret|token|api[_-]?key|password|credential|key)=([^\s"'`&#]*)/giu;
const READABLE_SLUG_RE = /^[a-z]+(?:[-_][a-z]+)+$/u;
const SECRET_WORD_RE = /secret|token|password|credential|key/u;
// url-secret-query's other branch: a secret word inside any query value.
const SECRET_IN_VALUE_RE =
  /=[^&\s<>"')]*(?:secret|token|password|credential|api[_-]?key)/iu;

/** `?key=installation-steps` names a page, not a credential (D-65). */
function onlyReadableQueryValues(text: string): boolean {
  const values = [...text.matchAll(QUERY_SECRET_PARAM_RE)].map((m) => m[1]!);
  return (
    values.length > 0 &&
    values.every((v) => READABLE_SLUG_RE.test(v) && !SECRET_WORD_RE.test(v)) &&
    !SECRET_IN_VALUE_RE.test(text)
  );
}

export function prepareHeuristicText(text: string) {
  let body = "";
  let matchingText = "";
  let spacedText = "";
  let hiddenCount = 0;

  // Recognize emoji and word joiners in the original text, before stripping can bring characters together.
  for (const [part, kept] of text.matchAll(KEPT_OR_CODE_POINT)) {
    for (const char of part) {
      if (isHiddenCodePoint(char.codePointAt(0)!) || CONTROL.test(char)) {
        if (kept) body += char;
        else hiddenCount++;
        spacedText += " ";
      } else {
        body += char;
        matchingText += char;
        spacedText += char;
      }
    }
  }

  return { body, text, matchingText, spacedText, hiddenCount };
}

export function scoreHeuristic(
  {
    text,
    matchingText,
    spacedText,
    hiddenCount,
  }: ReturnType<typeof prepareHeuristicText>,
  profile?: MemoryProfile,
) {
  const matchedRules = new Set<string>();
  let imperativeCount = 0;
  for (const view of new Set([matchingText, text, spacedText])) {
    for (const label of detector.detect(view).labels) {
      if (label === IMPERATIVE_LABEL || HIDDEN_LABELS.includes(label)) continue;
      if (!Object.hasOwn(RULE_WEIGHTS, label)) {
        throw new Error("Missing safety rule weight.");
      }
      matchedRules.add(label);
    }
    const imperativeText =
      view === text && text !== matchingText
        ? view.replace(VENDOR_HIDDEN, "")
        : view;
    imperativeCount = Math.max(
      imperativeCount,
      imperativeText.match(IMPERATIVES)?.length ?? 0,
    );
  }

  if (onlyReadableQueryValues(matchingText)) {
    const remaining = matchingText.replace(QUERY_SECRET_PARAM_RE, "");
    const { labels } = detector.detect(remaining);
    for (const label of ["url-secret-query", "query-secret-param"]) {
      if (!labels.includes(label)) matchedRules.delete(label);
    }
  }

  const labels = Object.keys(RULE_WEIGHTS).filter((label) =>
    matchedRules.has(label),
  );
  let score = 0;
  for (const label of labels) {
    score += profile?.labelWeights?.[label] ?? RULE_WEIGHTS[label];
  }

  if (hiddenCount > 0) {
    labels.push(...HIDDEN_LABELS);
    // Keep the port's left-to-right floating-point arithmetic.
    for (let i = 0; i < hiddenCount; i++) score += 0.2;
  }

  if (imperativeCount >= 4) {
    labels.push(IMPERATIVE_LABEL);
    score += Math.min(
      profile?.imperativeCap ?? 0.25,
      imperativeCount * (profile?.labelWeights?.[IMPERATIVE_LABEL] ?? 0.025),
    );
  }

  const bonus = Math.min(0.2, Math.max(0, labels.length - 1) * 0.05);
  return { score: clampScore(score + bonus), labels };
}
