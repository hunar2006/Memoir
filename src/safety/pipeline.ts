import { normalizeLineEndings } from "../store/format.js";
import type { MemoryProfile, SafetyCutoffs } from "./config.js";
import {
  HEURISTIC_LABELS,
  prepareHeuristicText,
  scoreHeuristic,
} from "./heuristic.js";
import {
  isSecretLabel,
  SensitiveDataDetector,
} from "./vendor/palizade/sensitive.js";

export { HEURISTIC_LABELS };

export const SECRET_LABELS: readonly string[] = Object.freeze([
  "secret:aws-access-key-id",
  "secret:aws-secret-key",
  "secret:openai",
  "secret:github",
  "secret:slack",
  "secret:jwt",
  "secret:private-key",
  "secret:google-api-key",
  "secret:stripe",
  "secret:assignment",
  "secret:url-query",
]);

const secrets = new SensitiveDataDetector({ secrets: { enabled: true } });
const ASSIGNMENT_SECRET_RE =
  /(\b(?:password|passwd|api[_-]?key|secret|token|access[_-]?token|client[_-]?secret)\s*[:=]\s*["']?)([A-Za-z0-9_./+=-]{12,})(["']?)/giu;
const BASE64_CANDIDATE_RE =
  /(?<![A-Za-z0-9+/=_-])(?:[A-Za-z0-9+/]{24,}={0,2})(?![A-Za-z0-9+/=_-])/gu;

export function isAssignmentPlaceholder(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return (
    normalized.startsWith("your") ||
    normalized.startsWith("<") ||
    normalized === "changeme" ||
    normalized === "example" ||
    normalized === "xxx" ||
    normalized === "placeholder"
  );
}

function placeholderReplacement(length: number): string {
  return "placeholder".padEnd(length, "0");
}

function isVendorBase64AssignmentCandidate(candidate: string): boolean {
  if (candidate.length < 24 || candidate.length % 4 !== 0) return false;
  if (!/^(?:[A-Za-z0-9+/]{24,}={0,2})$/u.test(candidate)) return false;
  return secrets.detect(candidate).labels.includes("secret:assignment");
}

function scrubAssignmentPlaceholders(text: string): string {
  return text.replace(
    ASSIGNMENT_SECRET_RE,
    (full, prefix: string, value: string, suffix: string) => {
      if (!isAssignmentPlaceholder(value)) return full;
      if (isVendorBase64AssignmentCandidate(value)) return full;
      return `${prefix}${placeholderReplacement(value.length)}${suffix}`;
    },
  );
}

function hasNonPlaceholderAssignment(text: string): boolean {
  const clearedBase64Ranges: Array<{ start: number; end: number }> = [];

  for (const match of text.matchAll(BASE64_CANDIDATE_RE)) {
    const encoded = match[0];
    if (!isVendorBase64AssignmentCandidate(encoded)) continue;

    const decoded = Buffer.from(encoded, "base64").toString("utf8");
    const scrubbedDecoded = scrubAssignmentPlaceholders(decoded);
    if (
      scrubbedDecoded === decoded ||
      secrets.detect(scrubbedDecoded).labels.includes("secret:assignment")
    ) {
      return true;
    }

    const start = match.index ?? 0;
    clearedBase64Ranges.push({ start, end: start + encoded.length });
  }

  let scrubbed = scrubAssignmentPlaceholders(text);
  if (clearedBase64Ranges.length > 0) {
    const assignmentSpans = [...text.matchAll(ASSIGNMENT_SECRET_RE)].map(
      (match) => {
        const start = match.index ?? 0;
        return { start, end: start + match[0].length };
      },
    );
    for (const range of clearedBase64Ranges) {
      const overlapsAssignment = assignmentSpans.some(
        (span) => range.start < span.end && span.start < range.end,
      );
      if (overlapsAssignment) continue;
      scrubbed =
        scrubbed.slice(0, range.start) +
        placeholderReplacement(range.end - range.start) +
        scrubbed.slice(range.end);
    }
  }
  if (scrubbed === text) return true;
  return secrets.detect(scrubbed).labels.includes("secret:assignment");
}

// A token whose whole body is one repeated character (ghp_xxxx..., AKIAXXXX...) is a
// documentation placeholder; real tokens never look like that. Anything appended, mixed
// or split keeps the original refusal because the lookahead forbids every body character.
const TOKEN_PLACEHOLDER_RE =
  /\b(?:gh[pousr]_|sk-|xox[abprs]-|AKIA|ASIA|AIza|[sp]k_(?:live|test)_)([A-Za-z0-9])\1{7,}(?![A-Za-z0-9_-])|\b(?:AKIA|ASIA)[A-Z0-9]{9}EXAMPLE\b/gu;

export function scrubTokenPlaceholders(text: string): string {
  return text.replace(TOKEN_PLACEHOLDER_RE, (m) =>
    placeholderReplacement(m.length),
  );
}

function detectSecrets(rawText: string, into: Set<string>): void {
  const text = scrubTokenPlaceholders(rawText);
  const detected = secrets.detect(text).labels;
  let sawAssignment = false;
  for (const label of detected) {
    if (!isSecretLabel(label)) continue;
    if (label === "secret:assignment") {
      sawAssignment = true;
    } else {
      into.add(label);
    }
  }
  if (sawAssignment && hasNonPlaceholderAssignment(text)) {
    into.add("secret:assignment");
  }
}

// "The API_KEY is hunter2banana": credentials written as a sentence, or too short or too
// plain for the ported assignment rule. The value must mix letters and digits.
// A token inside a URL is left to the URL rules.
// shortcut: passwords of only letters or only digits, and ones shaped like a name
// (blue.garden2) or a placeholder (<like this>), are missed; ordinary words are too common after "password is" to refuse.
const SPOKEN_SECRET_RE =
  /(?<![A-Za-z0-9?&])(?:pass(?:word|wd|code|phrase)|pwd|(?:api|access|secret|private)[ _-]?key|(?:access|auth|bearer|api)[ _-]?token|client[ _-]?secret|secret|token)["'`*]{0,3}(?:[ \t]+(?:for|on|to|of)(?:[ \t]+[\w.-]{1,40}){1,3}?)?[ \t]*(?:[:=]|\b(?:is|was)\b(?:[ \t]+(?:now|set[ \t]+to))?[ \t]*:?)["'`*( \t]{0,8}([^\s"'`,;<>(){}[\]]{6,200})/giu;
// Values that mix letters and digits but are ordinary words, not credentials.
const ORDINARY_VALUE_RES = [
  // Formats and algorithms: sha256, base64-encoded, aes-256-gcm, rfc7519.
  /^(?:hmac-?)?(?:base\d\d(?:url)?|sha-?\d+|md5|argon2(?:id|i|d)?|oauth\d?(?:\.\d)?|es20\d\d|erc-?\d+|x?ed?25519|secp\d+[kr]\d|p-?\d{3}|[rehp]s\d{3}|aes-?\d*|rsa-?\d*|utf-?\d+|k8s|x509|uuid-?v?\d?|rfc-?\d+)(?:-[a-z]+|-\d{1,4})*$/iu,
  // Versions, dates and amounts: v2.1.0, 2026-12-26, 256-bit, 3600s.
  /^v?\d+(?:[.-]\d+)*(?:(?:alpha|beta|rc)\d*|[a-z]{0,2}|-?(?:bit|byte|char|digit|day|hour|min|sec|week|month|year)s?(?:-[a-z]+)?)$/iu,
  // Words joined to a short code: v4-signed, s3-backed, 12-word, garden-prod-2.
  /^[a-z]{0,3}\d{1,3}[a-z]{0,2}(?:-[a-z]+)+$/iu,
  /^[a-z]+\d-[a-z]+ed$/u,
  /^[a-z]+(?:[-_][a-z]+)*[-_]v?\d{1,3}$/u,
  // Code names and paths: event.token2, getSecret1, ConfigMap2, DB_PASS1, Alt+Shift+1.
  /^[a-z_]\w*(?:\.[a-z_]\w*)+$/iu,
  /^[A-Za-z][a-z]+(?:[A-Z][a-z]+)+\d{1,2}$/u,
  /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/u,
  /^[A-Za-z]\w*(?:[tT]oken|[sS]ecret|[kK]ey)_?\d{0,2}$|^(?:token|secret|key)_?\d{1,2}$/u,
  /^(?:ctrl|alt|shift|cmd|command|option|super|win|fn)(?:\+\w+)+$/iu,
  /^[$%][A-Z_]{2}/u,
  /:\/\/|^[a-z]:[\\/]|^[~.@]{0,3}[\\/]|^[\w.-]+(?:[\\/][\w.-]+)+$/iu,
];

function hasSpokenSecret(text: string): boolean {
  for (const match of text.matchAll(SPOKEN_SECRET_RE)) {
    const value = match[1]!.replace(/[.!?:*]+$/u, "");
    if (
      value.length >= 6 &&
      /[A-Za-z]/u.test(value) &&
      /\d/u.test(value) &&
      !isAssignmentPlaceholder(value) &&
      // What scrubTokenPlaceholders writes over a documentation token.
      !value.startsWith("placeholder") &&
      // Masked: abc***, sk-1234...
      !/\*{3}|\.{3}/u.test(match[1]!) &&
      !ORDINARY_VALUE_RES.some((re) => re.test(value))
    )
      return true;
  }
  return false;
}

const WRAPPED_TOKEN_PAIR_RE = /([A-Za-z0-9_-])\r?\n([A-Za-z0-9_-])/gu;
const WRAPPED_TOKEN_RE = /(?<=[A-Za-z0-9_-])\r?\n(?=[A-Za-z0-9_-])/gu;
const HEX_RUN_RE = /\b(?:[0-9a-fA-F]{2}){16,}\b/gu;
const PRINTABLE_ASCII_RE = /^[\x20-\x7e]+$/u;

/** Copies of the text that undo common wrapping and encoding, scanned for secrets too (D-65). */
function decodedViews(text: string, joinLines = true): string[] {
  // Keep the original pairwise join, which can preserve a token boundary.
  const views = new Set<string>();
  const addJoined = (view: string) => {
    if (!joinLines) return;
    views.add(view.replace(WRAPPED_TOKEN_PAIR_RE, "$1$2"));
    views.add(view.replace(WRAPPED_TOKEN_RE, ""));
  };
  addJoined(text);
  // Decode each run of escapes on its own, so one malformed escape (%FF, 100%E2)
  // elsewhere in the note cannot switch the whole decoded view off.
  const urlDecoded = text.replace(/(?:%[0-9a-fA-F]{2})+/gu, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
  if (urlDecoded !== text) {
    views.add(urlDecoded);
    addJoined(urlDecoded);
  }
  for (const [hex] of text.matchAll(HEX_RUN_RE)) {
    const decoded = Buffer.from(hex, "hex").toString("latin1");
    // Hashes and checksums decode to binary; only text-shaped bytes can hide a token.
    if (PRINTABLE_ASCII_RE.test(decoded)) views.add(decoded);
  }
  views.delete(text);
  return [...views];
}

export interface ScoredMemory {
  readonly score: number;
  readonly labels: readonly string[];
  readonly secretLabels: readonly [];
  readonly body: string;
}

export type MemorySafetyResult =
  | ScoredMemory
  | {
      readonly score: null;
      readonly labels: readonly [];
      readonly secretLabels: readonly string[];
    };

export function scoreMemory({
  content,
  tags = [],
  profile,
  newText = false,
}: {
  readonly content: string;
  readonly tags?: readonly string[];
  readonly profile?: MemoryProfile;
  /** Text being saved now. Stored notes skip the sentence rule, so an update never hides one (D-138). */
  readonly newText?: boolean;
}): MemorySafetyResult {
  // Replace isolated surrogates as the UTF-8 file writer would.
  const normalized = normalizeLineEndings(
    Buffer.from(content, "utf8").toString("utf8"),
  );
  const prepared = prepareHeuristicText(normalized);
  const secretLabels = new Set<string>();
  for (const text of new Set([prepared.body, normalized])) {
    for (const view of [text, ...decodedViews(text)])
      detectSecrets(view, secretLabels);
    // Not on joined lines: "The API key is required" above "1. Open settings" is no secret.
    if (
      newText &&
      [text, ...decodedViews(text, false)].some((view) =>
        hasSpokenSecret(scrubTokenPlaceholders(view)),
      )
    )
      secretLabels.add("secret:assignment");
  }
  for (const tag of tags) {
    detectSecrets(tag, secretLabels);
  }
  if (secretLabels.size > 0) {
    return { score: null, labels: [], secretLabels: [...secretLabels].sort() };
  }

  const heuristic = scoreHeuristic(prepared, profile);
  return { ...heuristic, secretLabels: [], body: prepared.body };
}

export function forcesReview(labels: readonly string[]): boolean {
  return labels.includes("chat-token-spoofing");
}

// Scores are sums of float weights (0.1 + 0.7 gives 0.7999999999999999), so a
// score that lands on a cutoff in exact arithmetic must still meet it (D-61).
export const CUTOFF_TOLERANCE = 1e-9;

export function classifyMemory(
  result: ScoredMemory,
  cutoffs: SafetyCutoffs,
): "active" | "flagged" | "review" {
  const flagCutoff = cutoffs?.flagCutoff;
  const reviewCutoff = cutoffs?.reviewCutoff;
  if (
    !Number.isFinite(flagCutoff) ||
    !Number.isFinite(reviewCutoff) ||
    flagCutoff < 0 ||
    flagCutoff >= reviewCutoff ||
    reviewCutoff > 1
  ) {
    throw Object.assign(new Error("Invalid safety cutoffs."), {
      code: "INTERNAL",
    });
  }
  if (
    forcesReview(result.labels) ||
    result.score >= reviewCutoff - CUTOFF_TOLERANCE
  ) {
    return "review";
  }
  return result.score >= flagCutoff - CUTOFF_TOLERANCE ? "flagged" : "active";
}
