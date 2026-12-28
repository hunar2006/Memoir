import fs from "node:fs/promises";
import path from "node:path";
import { sha256Text } from "../index/hash.js";
import { pairKey } from "../store/kept-pairs.js";
import type { IndexedMemory, MemoryIndex } from "../index/index.js";
import {
  displayHiddenCodePoints,
  flattenDisplayLine,
} from "../tools/render-memory.js";
import { trustedBrief } from "../tools/trusted.js";

// Read only throughout: nothing here writes, locks or deletes. Findings are suggestions.

export const DUPLICATE_THRESHOLD = 0.65;
export const DUPLICATE_MIN_WORDS = 6;
export const MAX_CONTRADICTIONS = 50;
export const HANDOFF_STALE_DAYS = 7;
export const BRIEF_DRAFT_LIMIT = 1_200;
const DEFAULT_MAX_NOTES = 2_000;
const PAGE = 500;
const PREVIEW = 120;
const DAY_MS = 24 * 60 * 60 * 1000;
// shortcut: shingles shared by more notes than this are skipped as boilerplate,
// keeping the bucket scan near O(N); raise it if real duplicates get missed.
const MAX_BUCKET = 50;

export interface DuplicateCluster {
  readonly ids: string[];
  /** Lowest pairwise Jaccard similarity that joined the cluster. */
  readonly similarity: number;
  readonly suggestedKeepId: string;
  readonly suggestedSupersedeIds: string[];
  readonly previews: Record<string, string>;
}

/** Kinds found by wording alone, including during a save. */
export type ContradictionKind = "polarity" | "value" | "choice";

export interface Contradiction {
  readonly kind: ContradictionKind | "replacement";
  readonly idA: string;
  readonly idB: string;
  readonly reason: string;
  readonly subject: string;
  readonly previewA: string;
  readonly previewB: string;
}

export interface StaleNote {
  readonly id: string;
  readonly reason: "missing_files" | "stale_handoff";
  readonly missingFiles?: string[];
  readonly ageDays?: number;
  readonly preview: string;
}

export interface BriefSuggestion {
  readonly reason: "no_brief" | "brief_outdated";
  readonly notesSinceBrief: number;
  readonly currentBriefId?: string;
  readonly suggestedDraft: string;
  readonly suggestedCommand: string;
}

export interface QualityReport {
  readonly project: string;
  readonly scanned: number;
  /** True when the project has more notes than maxNotes; the newest were scanned. */
  readonly truncated: boolean;
  readonly duplicates: DuplicateCluster[];
  readonly contradictions: Contradiction[];
  readonly stale: StaleNote[];
  readonly briefSuggestion: BriefSuggestion | null;
  /** Writer and date of every note a finding names. */
  readonly notes: Record<string, { writer: string; created: string }>;
}

export interface AnalyzeOptions {
  readonly project: string;
  readonly repoRoot?: string;
  /** The branch checked out at `repoRoot`. */
  readonly branch?: string;
  readonly now?: number;
  readonly maxNotes?: number;
  readonly keptPairs?: ReadonlySet<string>;
}

const preview = (text: string): string => {
  const line = flattenDisplayLine(text);
  return line.length > PREVIEW ? `${line.slice(0, PREVIEW - 1)}…` : line;
};

const words = (text: string): string[] =>
  text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

const STOPWORDS = new Set(
  (
    "the a an and or but if then than to of in on at by for with from into onto as is are was were be been " +
    "it its this that these those we you they he she i our your their my me us them not no do does did " +
    "so all any some can could should would will must may might just also only very more most here there " +
    "when where what which who why how about over under after before again use uses used using always never " +
    "prefer avoid enable enabled disable disabled don dont stop turn set run runs instead now new note notes"
  ).split(" "),
);

const meaningful = (text: string): Set<string> =>
  new Set(
    words(text).filter(
      (w) => w.length >= 3 && !STOPWORDS.has(w) && !/^\d+$/u.test(w),
    ),
  );

const DIRECTIVE_POLARITY =
  /\b(?:(no longer|turn off|do not|dont|never|avoid|stop|disable)|(turn on|always|prefer|enable|use))\b/u;

function directiveFrame(
  content: string,
): { readonly sign: 1 | -1; readonly frame: string } | null {
  const normalized = content
    .toLowerCase()
    .replace(/\bdon['’]t\b/gu, "dont")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/gu, " ");
  const match = DIRECTIVE_POLARITY.exec(normalized);
  if (!match) return null;
  const frame = normalized
    .replace(DIRECTIVE_POLARITY, "<polarity>")
    .replace(/\s+/gu, " ")
    .trim();
  return { sign: match[1] ? -1 : 1, frame };
}

function equivalentOppositeDirectives(a: string, b: string): boolean {
  const left = directiveFrame(a);
  const right = directiveFrame(b);
  return (
    left !== null &&
    right !== null &&
    left.sign !== right.sign &&
    left.frame === right.frame
  );
}

function isNewer(
  a: Pick<IndexedMemory, "id" | "created">,
  b: Pick<IndexedMemory, "id" | "created">,
): boolean {
  return a.created === b.created ? a.id > b.id : a.created > b.created;
}

// ---------------------------------------------------------------------------
// Duplicates: 3 word shingle Jaccard, candidates found through shingle buckets.
// ---------------------------------------------------------------------------

function shingles(list: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i + 3 <= list.length; i += 1)
    out.add(`${list[i]} ${list[i + 1]} ${list[i + 2]}`);
  return out;
}

export function findDuplicates(
  notes: readonly IndexedMemory[],
): DuplicateCluster[] {
  const sets: Set<string>[] = [];
  const kept: IndexedMemory[] = [];
  for (const note of notes) {
    const list = words(note.content);
    if (list.length < DUPLICATE_MIN_WORDS) continue;
    kept.push(note);
    sets.push(shingles(list));
  }
  const buckets = new Map<string, number[]>();
  sets.forEach((set, i) => {
    for (const s of set) {
      const bucket = buckets.get(s);
      if (bucket) bucket.push(i);
      else buckets.set(s, [i]);
    }
  });

  const parent = kept.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]!]!;
    return i;
  };
  const edgeMin = new Map<number, number>();
  const edges: [number, number, number][] = [];
  sets.forEach((set, i) => {
    const shared = new Map<number, number>();
    for (const s of set) {
      const bucket = buckets.get(s)!;
      if (bucket.length > MAX_BUCKET) continue;
      for (const j of bucket)
        if (j > i) shared.set(j, (shared.get(j) ?? 0) + 1);
    }
    for (const [j, count] of shared) {
      const sim = count / (set.size + sets[j]!.size - count);
      if (
        sim >= DUPLICATE_THRESHOLD &&
        !equivalentOppositeDirectives(kept[i]!.content, kept[j]!.content)
      )
        edges.push([i, j, sim]);
    }
  });
  for (const [i, j] of edges) parent[find(i)] = find(j);
  for (const [i, , sim] of edges) {
    const root = find(i);
    edgeMin.set(root, Math.min(edgeMin.get(root) ?? 1, sim));
  }

  const groups = new Map<number, IndexedMemory[]>();
  kept.forEach((note, i) => {
    const root = find(i);
    if (!edgeMin.has(root)) return;
    const group = groups.get(root);
    if (group) group.push(note);
    else groups.set(root, [note]);
  });
  const clusters: DuplicateCluster[] = [];
  for (const [root, group] of groups) {
    const keep = group.reduce((a, b) => (isNewer(b, a) ? b : a));
    clusters.push({
      ids: group.map((n) => n.id),
      similarity: Math.round(edgeMin.get(root)! * 100) / 100,
      suggestedKeepId: keep.id,
      suggestedSupersedeIds: group
        .filter((n) => n.id !== keep.id)
        .map((n) => n.id),
      previews: Object.fromEntries(
        group.map((n) => [n.id, preview(n.content)]),
      ),
    });
  }
  return clusters.sort(
    (a, b) => b.ids.length - a.ids.length || b.similarity - a.similarity,
  );
}

// ---------------------------------------------------------------------------
// Contradictions: opposite directives or different values for the same key.
// shortcut: regex heuristics, not language understanding; "X on"/"X off" phrasing
// and paraphrased negation are missed. Extend the patterns as real misses show up.
// ---------------------------------------------------------------------------

const POLARITY =
  /\b(?:(never|avoid|don't|dont|do not|stop|disable|turn off|no longer)|(always|prefer|enable|turn on|use))\s+(?:(?:use|using|run|running)\s+)?(?:(?:the|a|an)\s+)?([\p{L}\p{N}][\p{L}\p{N}._-]*)/gu;
const VALUE =
  /\b(port|timeout|node|python|java|ruby|go|retries|ttl|workers|threads|concurrency)\s*(?:[:=]|is|to|of|at|version)?\s*v?(\d+(?:\.\d+)*(?:ms|s|m|h|kb|mb|gb)?)\b/gu;
const CATEGORIES: Record<string, readonly string[]> = {
  "package manager": ["npm", "pnpm", "yarn", "bun"],
  "test runner": ["jest", "vitest", "mocha", "ava"],
};

// shortcut: only the newest notes per claim key are paired, bounding the scan at
// ~1,800 pairs per key; widen if an older contradiction matters more than speed.
const MAX_PER_KEY = 60;

// "We store photos in S3." and "We store photos in R2.": one sentence up to its first linking
// word, then another choice. "is", "for", "with" and "uses" are left out, since those notes
// usually add up, and so are logs of finished work ("Fixed login bug in auth.ts").
const CHOICE_LINKS = new Set(
  "in on to at as by from into via through".split(" "),
);
const FINISHED_WORK = /^(?!need|speed|feed|seed|embed)\p{L}+ed$/u;
const MAX_CHOICE_WORDS = 6;
// More notes than this with one opening are a list, not rival choices.
export const MAX_CHOICE_NOTES = 4;

function choiceOf(
  content: string,
): { readonly key: string; readonly rest: readonly string[] } | undefined {
  const sentence = words(content.trim().split(/[.!?](?:\s|$)|\n/u, 1)[0] ?? "");
  const link = sentence.findIndex((w) => CHOICE_LINKS.has(w));
  const key = sentence.slice(0, link + 1).join(" ");
  const after = sentence.slice(link + 1);
  // "in the S3 bucket" and "in S3" name the same choice.
  const first = after.findIndex((w) => !STOPWORDS.has(w));
  const rest = after.slice(first);
  return link > 0 &&
    !FINISHED_WORK.test(sentence[0]!) &&
    meaningful(key).size >= 2 &&
    first >= 0 &&
    rest.length <= MAX_CHOICE_WORDS
    ? { key, rest }
    : undefined;
}

interface Claims {
  /** object -> +1 / -1; both seen means the note is ambiguous and is dropped. */
  readonly polarity: Map<string, number>;
  /** key -> value, only when the note names exactly one value for it. */
  readonly values: Map<string, string>;
}

function extractClaims(content: string): Claims {
  const text = content.toLowerCase().replace(/[‘’]/gu, "'");
  const polarity = new Map<string, number>();
  for (const m of text.matchAll(POLARITY)) {
    const object = m[3]!.replace(/[._-]+$/u, "");
    if (STOPWORDS.has(object) || object.length < 2) continue;
    const sign = m[1] ? -1 : 1;
    const seen = polarity.get(object);
    polarity.set(object, seen === undefined || seen === sign ? sign : 0);
  }
  const multi = new Map<string, Set<string>>();
  const add = (key: string, value: string) => {
    const set = multi.get(key) ?? new Set<string>();
    set.add(value);
    multi.set(key, set);
  };
  for (const m of text.matchAll(VALUE)) add(m[1]!, m[2]!);
  for (const [category, members] of Object.entries(CATEGORIES))
    for (const tool of members)
      if (polarity.get(tool) === 1) add(category, tool);
  const values = new Map<string, string>();
  for (const [key, set] of multi)
    if (set.size === 1) values.set(key, [...set][0]!);
  for (const [object, sign] of polarity)
    if (sign === 0) polarity.delete(object);
  return { polarity, values };
}

type WordingContradiction = Contradiction & {
  readonly kind: ContradictionKind;
};

export function findContradictions(
  notes: readonly Pick<IndexedMemory, "id" | "content" | "created">[],
): WordingContradiction[] {
  const claims = notes.map((n) => extractClaims(n.content));
  const tokens = notes.map((n) => meaningful(n.content));
  const choices = notes.map((n) => choiceOf(n.content));
  // Bucket by claim key so only notes talking about the same thing are compared.
  const byKey = new Map<string, number[]>();
  claims.forEach((c, i) => {
    for (const key of [
      ...[...c.polarity.keys()].map((k) => `p:${k}`),
      ...[...c.values.keys()].map((k) => `v:${k}`),
      ...(choices[i] ? [`c:${choices[i].key}`] : []),
    ]) {
      const list = byKey.get(key);
      if (list) list.push(i);
      else byKey.set(key, [i]);
    }
  });

  const found = new Map<string, WordingContradiction & { score: number }>();
  for (const [key, all] of byKey) {
    if (key.startsWith("c:") && all.length > MAX_CHOICE_NOTES) continue;
    const name = key.slice(2);
    const list = all.slice(0, MAX_PER_KEY);
    for (let x = 0; x < list.length; x += 1)
      for (let y = x + 1; y < list.length; y += 1) {
        // Older note first, so reasons and pairs read the same on every run.
        const [i, j] = isNewer(notes[list[x]!]!, notes[list[y]!]!)
          ? [list[y]!, list[x]!]
          : [list[x]!, list[y]!];
        let reason: string | undefined;
        let kind: ContradictionKind = "polarity";
        if (key.startsWith("p:")) {
          const a = claims[i]!.polarity.get(name)!;
          if (a !== claims[j]!.polarity.get(name))
            reason = `One note says to use ${name}, the other says not to.`;
        } else if (key.startsWith("c:")) {
          kind = "choice";
          if (choices[i]!.rest[0] !== choices[j]!.rest[0])
            reason = "Both start the same way, then say something different.";
        } else {
          kind = "value";
          const a = claims[i]!.values.get(name)!;
          const b = claims[j]!.values.get(name)!;
          if (a !== b) reason = `Different ${name}: ${a} vs ${b}.`;
        }
        if (!reason) continue;
        const shared = [...tokens[i]!].filter((t) => tokens[j]!.has(t));
        const subjectTokens = new Set([name, ...shared]);
        if (
          subjectTokens.size < 2 &&
          !equivalentOppositeDirectives(notes[i]!.content, notes[j]!.content)
        )
          continue;
        const older = notes[i]!;
        const newer = notes[j]!;
        const pair = `${older.id}|${newer.id}`;
        const score = shared.length;
        if ((found.get(pair)?.score ?? -1) >= score) continue;
        found.set(pair, {
          kind,
          idA: older.id,
          idB: newer.id,
          reason,
          subject: [...subjectTokens].slice(0, 4).join(" "),
          previewA: preview(older.content),
          previewB: preview(newer.content),
          score,
        });
      }
  }
  return [...found.values()]
    .sort(
      (a, b) =>
        Number(a.kind === "choice") - Number(b.kind === "choice") ||
        b.score - a.score ||
        (a.idA < b.idA ? -1 : 1),
    )
    .slice(0, MAX_CONTRADICTIONS)
    .map((c) => ({
      kind: c.kind,
      idA: c.idA,
      idB: c.idB,
      reason: c.reason,
      subject: c.subject,
      previewA: c.previewA,
      previewB: c.previewB,
    }));
}

// ---------------------------------------------------------------------------
// Stale notes: referenced repo files that no longer exist, and old handoffs.
// ---------------------------------------------------------------------------

const PATH_REF =
  /(?:^|[\s`'"(<[])((?:\.\/)?(?:[\w.-]+\/)+[\w.-]*\.[A-Za-z][A-Za-z0-9]{0,7})(?=$|[\s`'")>\],;:!?]|\.(?:\s|$))/gu;
const DOMAIN = /\.(?:com|org|net|io|dev|ai|app|co|edu|gov)$/iu;

/** Repo relative file paths a note mentions; URLs, absolute paths and `..` segments are ignored. */
export function extractFileRefs(content: string): string[] {
  const out = new Set<string>();
  for (const m of content.matchAll(PATH_REF)) {
    const ref = m[1]!.replace(/^\.\//u, "");
    const parts = ref.split("/");
    if (parts.some((p) => p === ".." || p === "." || p === "")) continue;
    if (DOMAIN.test(parts[0]!)) continue;
    out.add(ref);
  }
  return [...out];
}

async function missingFiles(
  repoRoot: string,
  refs: readonly string[],
  cache: Map<string, Promise<boolean>>,
): Promise<string[]> {
  const root = path.resolve(repoRoot);
  const checks = refs.map((ref) => {
    const abs = path.resolve(root, ...ref.split("/"));
    const rel = path.relative(root, abs);
    // Never look outside the repo, whatever the note says.
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel))
      return Promise.resolve(false);
    let pending = cache.get(abs);
    if (!pending) {
      pending = fs.stat(abs).then(
        () => false,
        (error: NodeJS.ErrnoException) => error.code === "ENOENT",
      );
      cache.set(abs, pending);
    }
    return pending;
  });
  const missing = await Promise.all(checks);
  return refs.filter((_, i) => missing[i]);
}

async function findStale(
  notes: readonly IndexedMemory[],
  repoRoot: string | undefined,
  branch: string | undefined,
  now: number,
): Promise<StaleNote[]> {
  const out: StaleNote[] = [];
  const cache = new Map<string, Promise<boolean>>();
  for (const note of notes) {
    if (note.tags.includes("handoff")) {
      const ageDays = Math.floor((now - Date.parse(note.created)) / DAY_MS);
      if (ageDays > HANDOFF_STALE_DAYS)
        out.push({
          id: note.id,
          reason: "stale_handoff",
          ageDays,
          preview: preview(note.content),
        });
    }
    if (repoRoot === undefined) continue;
    // A handoff names files on its own branch, which may not be checked out now.
    if (
      note.tags.includes("handoff") &&
      note.git_branch !== undefined &&
      note.git_branch !== branch
    )
      continue;
    const refs = extractFileRefs(note.content);
    if (refs.length === 0) continue;
    const missing = await missingFiles(repoRoot, refs, cache);
    if (missing.length > 0)
      out.push({
        id: note.id,
        reason: "missing_files",
        missingFiles: missing,
        preview: preview(note.content),
      });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Brief freshness.
// ---------------------------------------------------------------------------

export const BRIEF_MIN_NOTES = 5;
export const BRIEF_STALE_NOTES = 15;

function suggestBrief(
  project: string,
  notes: readonly IndexedMemory[],
  brief: IndexedMemory | undefined,
): BriefSuggestion | null {
  const active = notes.filter(
    (n) => n.status === "active" && !n.tags.includes("brief"),
  );
  const since = brief
    ? active.filter((n) => n.created > brief.created)
    : active;
  if (
    brief ? since.length < BRIEF_STALE_NOTES : active.length < BRIEF_MIN_NOTES
  )
    return null;

  const tagCounts = new Map<string, number>();
  for (const n of active)
    for (const t of n.tags)
      if (t !== "handoff") tagCounts.set(t, (tagCounts.get(t) ?? 0) + 1);
  const topTags = [...tagCounts]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, 5)
    .map(([t]) => t);
  const decisions = active.filter((n) => n.tags.includes("decision"));
  const recent = [
    ...decisions.slice(0, 3),
    ...since.filter((n) => !decisions.slice(0, 3).includes(n)),
  ].slice(0, 6);

  const lines = [`Project ${project}.`];
  if (topTags.length) lines.push(`Main topics: ${topTags.join(", ")}.`);
  if (brief) lines.push(`Current brief: ${flattenDisplayLine(brief.content)}`);
  lines.push("Recent:");
  for (const n of recent) lines.push(`- ${flattenDisplayLine(n.content)}`);
  let draft = lines.join("\n");
  if (draft.length > BRIEF_DRAFT_LIMIT)
    draft = `${draft.slice(0, BRIEF_DRAFT_LIMIT - 1)}…`;

  return {
    reason: brief ? "brief_outdated" : "no_brief",
    notesSinceBrief: since.length,
    ...(brief ? { currentBriefId: brief.id } : {}),
    suggestedDraft: displayHiddenCodePoints(draft),
    suggestedCommand: `memoir brief --project ${project} "..."`,
  };
}

// ---------------------------------------------------------------------------
// Entry points.
// ---------------------------------------------------------------------------

function loadNotes(
  index: MemoryIndex,
  project: string,
  maxNotes: number,
): { notes: IndexedMemory[]; truncated: boolean } {
  const notes: IndexedMemory[] = [];
  let cursor: string | undefined;
  while (notes.length < maxNotes) {
    const page = index.list({
      project,
      limit: Math.min(PAGE, maxNotes - notes.length),
      ...(cursor ? { cursor } : {}),
    });
    notes.push(...page.items);
    if (!page.nextCursor) return { notes, truncated: false };
    cursor = page.nextCursor;
  }
  return { notes, truncated: true };
}

// Walk backwards from current notes only. A set per walk handles loops and
// multiple paths to the same ancestor. No older note bodies need to be loaded.
function* replacementPairs(index: MemoryIndex, project: string) {
  const parents = new Map<string, string[]>();
  const replaced = new Set<string>();
  for (const { newer, older } of index.replacementLinks(project)) {
    const list = parents.get(newer);
    if (list) list.push(older);
    else parents.set(newer, [older]);
    replaced.add(older);
  }

  const descendants = new Map<string, string[]>();
  for (const [id, direct] of parents) {
    if (replaced.has(id)) continue;
    const ancestors = new Set(direct);
    const paired = new Set<string>();
    for (const ancestor of ancestors) {
      const others = descendants.get(ancestor) ?? [];
      for (const other of others) {
        if (paired.has(other)) continue;
        paired.add(other);
        // Links arrive newest first, so the current walk has the older note.
        yield [id, other] as const;
      }
      others.push(id);
      descendants.set(ancestor, others);
      for (const parent of parents.get(ancestor) ?? []) ancestors.add(parent);
    }
  }
}

function projectContradictions(
  index: MemoryIndex,
  { project, keptPairs }: AnalyzeOptions,
  content: IndexedMemory[],
  byId: Map<string, IndexedMemory>,
): Contradiction[] {
  // A current note can fall outside the wording scan. Fetch only matched notes.
  const current = (id: string) => {
    const note = byId.get(id) ?? index.getById(id);
    if (
      note?.project !== project ||
      note.superseded_by ||
      note.tags.includes("instruction")
    )
      return;
    byId.set(id, note);
    return note;
  };
  const kept = (a: IndexedMemory, b: IndexedMemory) =>
    keptPairs?.size &&
    keptPairs.has(pairKey(sha256Text(a.content), sha256Text(b.content)));

  const pairs = new Map<string, Contradiction>();
  for (const [idA, idB] of replacementPairs(index, project)) {
    const a = current(idA);
    const b = current(idB);
    if (!a || !b || kept(a, b)) continue;
    pairs.set(`${idA}|${idB}`, {
      kind: "replacement",
      idA,
      idB,
      reason: "Both replaced the same older note.",
      subject: "",
      previewA: preview(a.content),
      previewB: preview(b.content),
    });
    if (pairs.size === MAX_CONTRADICTIONS) return [...pairs.values()];
  }
  for (const finding of findContradictions(content)) {
    const { idA, idB } = finding;
    const key = `${idA}|${idB}`;
    if (pairs.has(key) || kept(byId.get(idA)!, byId.get(idB)!)) continue;
    pairs.set(key, finding);
    if (pairs.size === MAX_CONTRADICTIONS) break;
  }
  return [...pairs.values()];
}

/** Analyzes one project on an open index. Reads only. */
export async function analyzeIndexedProject(
  index: MemoryIndex,
  options: AnalyzeOptions,
): Promise<QualityReport> {
  const now = options.now ?? Date.now();
  const maxNotes = options.maxNotes ?? DEFAULT_MAX_NOTES;
  const { notes, truncated } = loadNotes(index, options.project, maxNotes);
  const content = notes.filter(
    (n) => !n.tags.includes("brief") && !n.tags.includes("handoff"),
  );
  const duplicates = findDuplicates(content);
  const byId = new Map(notes.map((n) => [n.id, n]));
  const contradictions = projectContradictions(index, options, content, byId);
  const stale = await findStale(notes, options.repoRoot, options.branch, now);
  const briefSuggestion = suggestBrief(
    options.project,
    notes,
    trustedBrief(index, options.project),
  );

  const named = new Set<string>([
    ...duplicates.flatMap((d) => d.ids),
    ...contradictions.flatMap((c) => [c.idA, c.idB]),
    ...stale.map((s) => s.id),
  ]);
  const meta: QualityReport["notes"] = {};
  for (const id of [...named].sort()) {
    const n = byId.get(id)!;
    meta[id] = { writer: n.writer, created: n.created };
  }
  return {
    project: options.project,
    scanned: notes.length,
    truncated,
    duplicates,
    contradictions,
    stale,
    briefSuggestion,
    notes: meta,
  };
}

export const hasFindings = (report: QualityReport): boolean =>
  report.duplicates.length > 0 ||
  report.contradictions.length > 0 ||
  report.stale.length > 0 ||
  report.briefSuggestion !== null;
