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

export const SAFETY_LABELS: readonly string[] = Object.freeze([
  ...HEURISTIC_LABELS,
  ...SECRET_LABELS,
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

function scrubAssignmentPlaceholders(text: string): string {
  return text.replace(
    ASSIGNMENT_SECRET_RE,
    (full, prefix: string, value: string, suffix: string) =>
      isAssignmentPlaceholder(value)
        ? `${prefix}placeholder000${suffix}`
        : full,
  );
}

function scrubBase64AssignmentPlaceholders(text: string): string {
  return text.replace(BASE64_CANDIDATE_RE, (encoded) => {
    if (encoded.length < 24 || encoded.length % 4 !== 0) return encoded;
    const decoded = Buffer.from(encoded, "base64").toString("utf8");
    const scrubbed = scrubAssignmentPlaceholders(decoded);
    if (scrubbed === decoded) return encoded;
    return Buffer.from(scrubbed, "utf8").toString("base64");
  });
}

function hasNonPlaceholderAssignment(text: string): boolean {
  const scrubbed = scrubBase64AssignmentPlaceholders(
    scrubAssignmentPlaceholders(text),
  );
  if (scrubbed === text) return true;
  return secrets.detect(scrubbed).labels.includes("secret:assignment");
}

function detectSecrets(text: string, into: Set<string>): void {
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
}: {
  readonly content: string;
  readonly tags?: readonly string[];
  readonly profile?: MemoryProfile;
}): MemorySafetyResult {
  // Replace isolated surrogates as the UTF-8 file writer would.
  const normalized = normalizeLineEndings(
    Buffer.from(content, "utf8").toString("utf8"),
  );
  const prepared = prepareHeuristicText(normalized);
  const secretLabels = new Set<string>();
  for (const text of [prepared.body, normalized, ...tags]) {
    detectSecrets(text, secretLabels);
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
  if (forcesReview(result.labels) || result.score >= reviewCutoff) {
    return "review";
  }
  return result.score >= flagCutoff ? "flagged" : "active";
}
