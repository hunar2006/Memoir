import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { t3Links, type T3Links } from "../store/t3-code.js";
import { readIndex } from "../cli/context.js";
import { clientTargets, memoirEntryEnv } from "../cli/setup.js";
import {
  indexFilePath,
  isIndexError,
  openIndex,
  type IndexedMemory,
  type MemoryIndex,
} from "../index/index.js";
import { resolveIndexSafety } from "../index/safety.js";
import { scanStoreForIndex } from "../index/scan.js";
import {
  MAX_PERMISSIONS_FILE_BYTES,
  parsePermissions,
  permissionsFilePath,
  resolveClientPermission,
  type PermissionsPolicy,
} from "../permissions/index.js";
import { PACKAGE_SAFETY_CONFIG } from "../safety/config.js";
import { scoreMemory } from "../safety/pipeline.js";
import { isValidId, reviewDir, type MemoryFile } from "../store/index.js";
import { samePath } from "../store/links.js";
import { resolveStorePath } from "../store/paths.js";
import { reviewDigest } from "../store/reviewed.js";
import {
  readHeldNote,
  readStoredNote,
  reviewVersion,
  type ShownNote,
} from "../store/user-actions.js";
import {
  renderMemoryRecords,
  splitHiddenCodePoints,
} from "../tools/render-memory.js";
import { analyzeIndexedProject, type QualityReport } from "../quality/index.js";
import { sha256Text } from "../index/hash.js";
import { readContact } from "../store/contacts.js";
import { pairKey, readKeptPairs } from "../store/kept-pairs.js";
import {
  readTimeline,
  type TimelineOptions,
  type TimelineResult,
} from "../timeline/index.js";
import { REVIEW_FIX, secretFix, whyHeld } from "./labels.js";
import {
  selectHandoff,
  selectLatestHandoff,
  type HandoffSelection,
} from "../tools/handoffs.js";
import {
  isUserConfirmedInstruction,
  trustedInstructions,
} from "../tools/trusted.js";
import {
  firstHandoffSteps,
  permissionScopes,
  planFirstHandoff,
  type FirstHandoffStep,
  type HandoffCandidate,
} from "./first-handoff.js";

// Read side of `memoir ui`. Everything returned here is attacker text except Memoir's own
// words; the page draws it with textContent only.

type Segments = ReturnType<typeof splitHiddenCodePoints>;

export interface NoteSummary {
  readonly id: string;
  readonly project: string;
  readonly writer: string;
  readonly created: string;
  readonly status: string;
  readonly labels: readonly string[];
  readonly firstLine: Segments;
  readonly git_branch?: string;
  /** The first label's plain sentence, for the list row; null when there are no labels. */
  readonly reason: string | null;
}

export interface NoteDetail extends Omit<NoteSummary, "firstLine" | "reason"> {
  readonly reviewHash?: string;
  /** Links into T3 Code, when it is set up on this computer. */
  readonly t3?: T3Links;
  readonly tags: readonly string[];
  readonly why: readonly {
    readonly label: string;
    readonly sentence: string;
  }[];
  readonly path: string;
  readonly body: Segments;
  readonly bytes: number;
  readonly lines: number;
  readonly bodySha256: string;
  /** Older versions this note replaced that deleting only this note would bring back. */
  readonly older?: number;
  /** What search_memory would return for this note, or null when it is not indexed. */
  readonly model: string | null;
}

const FIRST_LINE_CODE_POINTS = 160;
const PAGE = 100;

function firstLine(body: string): Segments {
  const line = body.split(/\r\n|\n|\r/u).find((l) => l.trim() !== "") ?? "";
  const points = [...line];
  const cut =
    points.length > FIRST_LINE_CODE_POINTS
      ? `${points
          .slice(0, FIRST_LINE_CODE_POINTS)
          .join("")
          // A joiner cut off from its next letter would show as a hidden character.
          .replace(/[\u200C\u200D]$/u, "")}…`
      : line;
  return splitHiddenCodePoints(cut);
}

function rowReason(labels: readonly string[]): string | null {
  return labels.length === 0 ? null : whyHeld(labels[0]!);
}

function summary(memory: MemoryFile): NoteSummary {
  return {
    id: memory.id,
    project: memory.project,
    writer: memory.writer,
    created: memory.created,
    status: memory.status,
    labels: memory.flags ?? [],
    firstLine: firstLine(memory.body),
    reason: rowReason(memory.flags ?? []),
    ...(memory.git_branch ? { git_branch: memory.git_branch } : {}),
  };
}

function indexedSummary(record: IndexedMemory, reviewed: boolean): NoteSummary {
  return {
    id: record.id,
    project: record.project,
    writer: record.writer,
    created: record.created,
    status: reviewed ? "active" : record.status,
    labels: reviewed ? [] : record.flags,
    firstLine: firstLine(record.content),
    reason: reviewed ? null : rowReason(record.flags),
    ...(record.git_branch ? { git_branch: record.git_branch } : {}),
  };
}

function modelView(record: Omit<IndexedMemory, "tags">): string {
  return renderMemoryRecords([
    {
      id: record.id,
      project: record.project,
      writer: record.writer,
      created: record.created,
      status: record.status,
      flags: record.flags,
      content: record.content,
      git_branch: record.git_branch,
      git_commit: record.git_commit,
      t3_thread: record.t3_thread,
    },
  ]);
}

function detail(
  note: ShownNote,
  labels: readonly string[],
  model: string | null,
): NoteDetail {
  const { memory } = note;
  return {
    ...summary(memory),
    labels,
    tags: memory.tags,
    why: labels.map((label) => ({ label, sentence: whyHeld(label) })),
    path: note.filePath,
    body: splitHiddenCodePoints(memory.body),
    bytes: Buffer.byteLength(memory.body, "utf8"),
    lines: memory.body.split(/\r\n|\n|\r/u).length,
    bodySha256: note.bodySha256,
    model,
  };
}

/** Held notes, newest first. Files that do not parse are left to "Left in place". */
export async function listHeld(store: string): Promise<NoteSummary[]> {
  const names = await fs.readdir(reviewDir(store)).catch(() => []);
  const ids = names
    .filter((n) => n.endsWith(".md") && isValidId(n.slice(0, -3)))
    .map((n) => n.slice(0, -3));
  const notes: NoteSummary[] = [];
  for (const id of ids) {
    const note = await readHeldNote(store, id).catch(() => null);
    if (note !== null) notes.push(summary(note.memory));
  }
  return notes.sort((a, b) => b.created.localeCompare(a.created));
}

export async function heldDetail(
  store: string,
  id: string,
): Promise<NoteDetail> {
  const note = await readHeldNote(store, id);
  const { memory } = note;
  // Held notes are never recalled. After approval the index stores it as flagged with
  // its saved flags plus the check's labels; this is that record.
  const scored = scoreMemory({ content: memory.body, tags: memory.tags });
  const flags = [...new Set([...(memory.flags ?? []), ...scored.labels])];
  const model = modelView({
    ...memory,
    status: "flagged",
    flags,
    content: memory.body,
  });
  return detail(note, memory.flags ?? [], model);
}

export interface LeftInPlace {
  readonly path: string;
  readonly reason: "review" | "secret";
  readonly why: readonly string[];
  readonly fix: string;
}

const SKIP_LINE =
  /^\[memoir:index\] skipped path=(\S+) reason=(REVIEW_REQUIRED|SECRET_DETECTED)(?:.* labels=(\S+))?$/u;

/** Files in projects/ that the index check skips for a review score or a secret. Reads only. */
export async function listLeftInPlace(store: string): Promise<LeftInPlace[]> {
  const lines: string[] = [];
  const { safety } = resolveIndexSafety(PACKAGE_SAFETY_CONFIG);
  // No write lock and no git: the scan only reads and reports what it would skip.
  await scanStoreForIndex(store, null, safety, (line) => lines.push(line));
  const found: LeftInPlace[] = [];
  for (const line of lines) {
    const match = SKIP_LINE.exec(line);
    if (match === null) continue;
    const labels = match[3]?.split(",") ?? [];
    found.push(
      match[2] === "SECRET_DETECTED"
        ? { path: match[1]!, reason: "secret", why: [], fix: secretFix(labels) }
        : {
            path: match[1]!,
            reason: "review",
            why: labels.map(whyHeld),
            fix: REVIEW_FIX,
          },
    );
  }
  return found;
}

export type IndexState = "ready" | "missing" | "needs rebuild";

async function withIndex<T>(
  store: string,
  use: (index: MemoryIndex) => T | Promise<T>,
): Promise<{ state: IndexState; value: T | null }> {
  let index: MemoryIndex;
  try {
    index = await openIndex(store, { mode: "readonly" });
  } catch {
    const missing = await fs.lstat(indexFilePath(store)).then(
      () => false,
      () => true,
    );
    return { state: missing ? "missing" : "needs rebuild", value: null };
  }
  try {
    return { state: "ready", value: await use(index) };
  } finally {
    index.close();
  }
}

export interface MemoryQuery {
  readonly tags?: string[];
  readonly since?: string;
  readonly project?: string;
  readonly writer?: string;
  readonly status?: "active" | "flagged";
  readonly tag?: string;
  readonly query?: string;
  readonly cursor?: string;
}

export interface MemoryList {
  readonly index: IndexState;
  readonly items: NoteSummary[];
  readonly nextCursor: string | null;
  readonly projects: string[];
  readonly writers: string[];
  readonly tags: string[];
  readonly total: number;
}

export async function listMemories(
  store: string,
  query: MemoryQuery,
): Promise<MemoryList> {
  const { state, value } = await withIndex(store, (index) => {
    const projects = index.listProjects();
    const writers = index.listWriters();
    const tags = index.listTags();
    const counts = index.uiCounts();
    const filter = {
      uiStatus: true,
      since: query.since,
      tags: query.tags,
      ...(query.project ? { project: query.project } : {}),
      ...(query.writer ? { writer: query.writer } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.tag ? { tags: [query.tag] } : {}),
    };
    const result = query.query?.trim()
      ? {
          items: index.search({ ...filter, query: query.query, limit: PAGE })
            .results,
          nextCursor: null,
        }
      : index.list({
          ...filter,
          limit: PAGE,
          ...(query.cursor ? { cursor: query.cursor } : {}),
        });
    return {
      items: result.items.map((record) =>
        indexedSummary(
          record,
          record.status === "flagged" && index.uiReviewed(record.id),
        ),
      ),
      nextCursor: result.nextCursor,
      projects,
      writers,
      tags,
      total: counts.active + counts.flagged,
    };
  });
  return value === null
    ? {
        index: state,
        items: [],
        nextCursor: null,
        projects: [],
        writers: [],
        tags: [],
        total: 0,
      }
    : { index: state, ...value };
}

export async function memoryDetail(
  store: string,
  id: string,
): Promise<NoteDetail> {
  const note = await readStoredNote(store, id);
  const { value } = await withIndex(store, (index) => {
    const record = index.getById(id);
    return record && record.project === note.memory.project
      ? {
          ...record,
          reviewed: record.status === "flagged" && index.uiReviewed(id),
          older: index.olderVersions(id).length,
        }
      : null;
  });
  const refreshed = reviewVersion(note.memory);
  const shown = {
    ...detail(
      refreshed ? { ...note, memory: refreshed } : note,
      refreshed?.flags ?? value?.flags ?? note.memory.flags ?? [],
      value &&
        value.superseded_by === undefined &&
        !value.tags.includes("instruction")
        ? modelView(value)
        : null,
    ),
    ...(value?.older ? { older: value.older } : {}),
    ...(await t3Links(store, note.memory)),
  };
  if (!refreshed) return shown;
  const reviewHash = reviewDigest(refreshed);
  return value?.reviewed &&
    value.writer === note.memory.writer &&
    value.content === note.memory.body &&
    note.memory.reviewed_sha256 === reviewHash
    ? { ...shown, status: "active", labels: [], why: [] }
    : { ...shown, reviewHash };
}

async function readHandoffView(
  store: string,
  select: (index: MemoryIndex) => HandoffSelection,
) {
  const { state, value } = await withIndex(store, (index) => {
    const { handoff, otherBranch } = select(index);
    return handoff
      ? {
          handoff: {
            id: handoff.id,
            project: handoff.project,
            writer: handoff.writer,
            created: handoff.created,
            status:
              handoff.status === "flagged" && index.uiReviewed(handoff.id)
                ? "active"
                : handoff.status,
            content: handoff.content,
            ...(handoff.git_branch ? { git_branch: handoff.git_branch } : {}),
            ...(handoff.git_commit ? { git_commit: handoff.git_commit } : {}),
            ...(handoff.t3_thread ? { t3_thread: handoff.t3_thread } : {}),
            otherBranch,
          },
        }
      : { handoff: null };
  });
  const handoff = value?.handoff;
  return {
    index: state,
    handoff: handoff
      ? { ...handoff, ...(await t3Links(store, handoff)) }
      : null,
  };
}

/** The branch-aware handoff shown when Ask opens a specific project. */
export function handoffView(store: string, project: string, branch?: string) {
  return readHandoffView(store, (index) =>
    selectHandoff(index, project, branch, { includeFlagged: true }),
  );
}

export function latestHandoffView(store: string) {
  return readHandoffView(store, (index) => ({
    handoff: selectLatestHandoff(index),
    otherBranch: false,
  }));
}

export async function decisionHistory(
  store: string,
  project: string,
  since?: string,
) {
  const { value } = await withIndex(store, (index) =>
    index
      .list({
        project,
        since,
        tags: ["decision"],
        includeSuperseded: true,
        limit: 100,
      })
      .items.map(
        ({ id, project, writer, created, content, status, superseded_by }) => ({
          id,
          project,
          writer,
          created,
          content,
          flagged: status === "flagged" && !index.uiReviewed(id),
          supersededBy: superseded_by,
        }),
      ),
  );
  return { items: value ?? [] };
}

export interface QualityView {
  readonly index: IndexState;
  readonly projects: string[];
  readonly reports: QualityReport[];
  readonly duplicateNotes?: Record<string, DuplicateNote>;
}

type DuplicateNote = Pick<
  NoteDetail,
  "id" | "writer" | "created" | "body" | "bodySha256"
>;

/** Quality suggestions for one project or every project. Read only; changes nothing. */
export async function qualityView(
  store: string,
  project?: string,
  includeDuplicateNotes = false,
): Promise<QualityView> {
  const kept = await readKeptPairs(store);
  const duplicateNotes: Record<string, DuplicateNote> = {};
  const { state, value } = await withIndex(store, async (index) => {
    const projects = index.listProjects();
    const reports: QualityReport[] = [];
    for (const p of project === undefined ? projects : [project]) {
      const report = await analyzeIndexedProject(index, { project: p });
      const notes = new Map<
        string,
        { record: IndexedMemory; hash: string } | null
      >();
      const lookup = (id: string) => {
        if (!notes.has(id)) {
          const record = index.getById(id);
          notes.set(
            id,
            record?.project === p && record.superseded_by === undefined
              ? { record, hash: sha256Text(record.content) }
              : null,
          );
        }
        return notes.get(id) ?? null;
      };
      // Pairs the user chose to keep in Review stay hidden until either text changes.
      const duplicates =
        kept.size === 0
          ? report.duplicates
          : report.duplicates
              .map((cluster) => {
                const keepHash =
                  lookup(cluster.suggestedKeepId)?.hash ??
                  cluster.suggestedKeepId;
                return {
                  ...cluster,
                  suggestedSupersedeIds: cluster.suggestedSupersedeIds.filter(
                    (other) =>
                      !kept.has(
                        pairKey(keepHash, lookup(other)?.hash ?? other),
                      ),
                  ),
                };
              })
              .filter((cluster) => cluster.suggestedSupersedeIds.length > 0);
      const contradictions =
        kept.size === 0
          ? report.contradictions
          : report.contradictions.filter(
              ({ idA, idB }) =>
                !kept.has(
                  pairKey(lookup(idA)?.hash ?? idA, lookup(idB)?.hash ?? idB),
                ),
            );
      if (includeDuplicateNotes) {
        const ids = new Set([
          ...duplicates.flatMap((cluster) => [
            cluster.suggestedKeepId,
            ...cluster.suggestedSupersedeIds,
          ]),
          ...contradictions.flatMap(({ idA, idB }) => [idA, idB]),
        ]);
        for (const id of ids) {
          const note = lookup(id);
          if (!note) continue;
          duplicateNotes[id] = {
            id,
            writer: note.record.writer,
            created: note.record.created,
            body: splitHiddenCodePoints(note.record.content),
            bodySha256: note.hash,
          };
        }
      }
      reports.push({ ...report, duplicates, contradictions });
    }
    return { projects, reports };
  });
  return {
    index: state,
    ...(value ?? { projects: [], reports: [] }),
    ...(includeDuplicateNotes ? { duplicateNotes } : {}),
  };
}

export type TimelineView = {
  readonly index: IndexState;
  readonly writers: string[];
} & (
  | TimelineResult
  | { entries: []; nextCursor: null; projects: []; filters: object }
);

/** One keyset page of the timeline, or null when the index refuses the filter or cursor. */
export async function timelineView(
  store: string,
  options: TimelineOptions,
): Promise<TimelineView | null> {
  try {
    const { state, value } = await withIndex(store, (index) => {
      const page = readTimeline(index, options);
      const writers = index.listWriters();
      return {
        ...page,
        writers,
        entries: page.entries.map((entry) =>
          entry.status === "flagged" && index.uiReviewed(entry.id)
            ? { ...entry, status: "active" as const, flags: [] }
            : entry,
        ),
      };
    });
    return value === null
      ? {
          index: state,
          writers: [],
          entries: [],
          nextCursor: null,
          projects: [],
          filters: {},
        }
      : { index: state, ...value };
  } catch (error) {
    if (
      isIndexError(error) &&
      (error.code === "INVALID_FILTER" || error.code === "INVALID_CURSOR")
    )
      return null;
    throw error;
  }
}

/** D-125, in the order checked by `appStatus`: pending and absent outrank contact. */
export type AppStatus =
  | "needs-ok" // set up here, not in permissions.yaml yet
  | "absent" // Not on this computer: no app folder and no Memoir entry
  | "connected" // made an allowed tool call; Claude Desktop only through its plugin
  | "finish-setup" // missing configuration or awaiting Claude plugin contact
  | "not-used"; // set up and listed, no call yet: restart the app

export interface ToolRow {
  readonly id: string;
  readonly name: string;
  /** The app's own folder exists on this computer. */
  readonly installed: boolean;
  readonly configFound: boolean;
  readonly listed: boolean;
  /** Last tool call from this app id, from <store>/.index/contacts/ (D-125). */
  readonly lastUsedAt: string | null;
  /** Last call through the uploaded Claude plugin (claude-desktop only). */
  readonly pluginUsedAt: string | null;
  readonly status: AppStatus;
  readonly read: boolean;
  readonly write: boolean;
  readonly projects: readonly string[];
}

export interface ToolsInfo {
  readonly permissionsPath: string;
  readonly error: {
    readonly code: string;
    readonly line?: number;
    readonly column?: number;
  } | null;
  readonly rows: ToolRow[];
}

export function appStatus(row: Omit<ToolRow, "status">): AppStatus {
  const contact =
    row.id === "claude-desktop" ? row.pluginUsedAt : row.lastUsedAt;
  if (row.configFound && !row.listed) return "needs-ok";
  if (!row.installed && !row.configFound) return "absent";
  // Contact counts only while the app's config still holds Memoir's entry, so a
  // disconnected app is never shown Connected from an old call.
  if (row.configFound && row.listed && contact !== null) return "connected";
  if (row.id === "claude-desktop" && (row.configFound || row.listed))
    return "finish-setup";
  return row.configFound && row.listed ? "not-used" : "finish-setup";
}

export async function toolsInfo(
  store: string,
  home: string = os.homedir(),
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<ToolsInfo> {
  const permissionsPath = permissionsFilePath(store);
  const targets = clientTargets(home, env, platform);
  let raw: string | null = null;
  let tooLarge = false;
  try {
    const stat = await fs.stat(permissionsPath);
    tooLarge = stat.size > MAX_PERMISSIONS_FILE_BYTES;
    if (!tooLarge) raw = await fs.readFile(permissionsPath, "utf8");
  } catch {
    raw = null;
  }
  const parsed = raw === null ? null : parsePermissions(raw);
  const policy = parsed?.ok ? parsed.policy : null;
  const ids = [
    ...new Set([
      ...targets.map((t) => t.id),
      ...(policy?.clients.keys() ?? []),
    ]),
  ];
  const rows: ToolRow[] = [];
  for (const id of ids) {
    const target = targets.find((t) => t.id === id);
    const permission = policy?.clients.get(id) ?? policy?.defaults;
    const contact = await readContact(store, id);
    const row: Omit<ToolRow, "status"> = {
      id,
      name: target?.name ?? id,
      installed: target
        ? await fs.stat(target.marker).then(
            () => true,
            () => false,
          )
        : false,
      lastUsedAt: contact?.lastUsedAt ?? null,
      pluginUsedAt: contact?.pluginUsedAt ?? null,
      // Set up means the app's config holds Memoir's entry for this app id and this
      // store (D-115), not just that the file exists or mentions MEMOIR_CLIENT.
      configFound: target
        ? await fs.readFile(target.configFile, "utf8").then(
            (text) => {
              const entry = memoirEntryEnv(text, target.format);
              return (
                entry?.client === id &&
                samePath(
                  entry.home ?? resolveStorePath({}, home),
                  store,
                  platform,
                )
              );
            },
            () => false,
          )
        : false,
      listed: policy?.clients.has(id) ?? false,
      read: permission?.read ?? false,
      write: permission?.write ?? false,
      projects: permission?.wildcard
        ? ["*"]
        : [...(permission?.projects ?? [])].sort(),
    };
    rows.push({ ...row, status: appStatus(row) });
  }
  return {
    permissionsPath,
    error: tooLarge
      ? { code: "TOO_LARGE" }
      : raw === null
        ? { code: "MISSING" }
        : parsed && !parsed.ok
          ? {
              code: parsed.error.code,
              ...(parsed.error.line !== undefined
                ? { line: parsed.error.line }
                : {}),
              ...(parsed.error.column !== undefined
                ? { column: parsed.error.column }
                : {}),
            }
          : null,
    rows,
  };
}

/**
 * The demo's Apps rows: no real config is read and no app has called, so the fictional
 * setup and last-use times below show every D-125 status.
 */
export async function demoToolsInfo(
  store: string,
  now: Date = new Date(),
): Promise<ToolsInfo> {
  const { DEMO_SET_UP, DEMO_WAITING, DEMO_LAST_USED_MINUTES } =
    await import("./demo.js");
  const info = await toolsInfo(store, store, {});
  return {
    ...info,
    rows: info.rows.map((r) => {
      const configFound = DEMO_SET_UP.includes(r.id) || r.id === DEMO_WAITING;
      const minutes = DEMO_LAST_USED_MINUTES[r.id];
      const lastUsedAt =
        minutes === undefined
          ? null
          : new Date(now.getTime() - minutes * 60_000).toISOString();
      const row = {
        ...r,
        installed: configFound,
        configFound,
        lastUsedAt,
        pluginUsedAt: null,
      };
      return { ...row, status: appStatus(row) };
    }),
  };
}

// The port changes between launches, so the choice lives beside ui-visit, not in the page.
const dismissedFile = (store: string) =>
  path.join(store, ".index", "ui-first-handoff-dismissed");

export interface FirstHandoffView {
  /** The newest handoff anywhere in the store, or null before the first one. */
  readonly handoff: { readonly project: string } | null;
  readonly dismissed: boolean;
  /** Empty when no app can save a note another app (or itself) can read. */
  readonly steps: FirstHandoffStep[];
}

/**
 * Set up and allowed apps, in setup's order, with the scopes permissions.yaml grants
 * (write_projects included), so Home and setup plan the same way.
 */
export function handoffCandidates(
  tools: ToolsInfo,
  policy: PermissionsPolicy | null,
): HandoffCandidate[] {
  if (tools.error || !policy) return [];
  return tools.rows
    .filter((r) => r.configFound && r.listed)
    .map((r) => ({
      id: r.id,
      name: r.name,
      ...permissionScopes(resolveClientPermission(policy, r.id)),
      lastUsedAt: r.lastUsedAt ?? null,
      pluginUsedAt: r.pluginUsedAt ?? null,
    }));
}

export async function readPolicy(
  store: string,
): Promise<PermissionsPolicy | null> {
  const raw = await fs
    .readFile(permissionsFilePath(store), "utf8")
    .catch(() => null);
  const parsed = raw === null ? null : parsePermissions(raw);
  return parsed?.ok ? parsed.policy : null;
}

/** D-126: what Home needs to offer, then retire, the first handoff guide. */
export async function firstHandoffView(
  store: string,
  demo: boolean,
): Promise<FirstHandoffView> {
  const { value } = await withIndex(store, selectLatestHandoff);
  const dismissed = await fs.lstat(dismissedFile(store)).then(
    () => true,
    () => false,
  );
  const [tools, policy] = await Promise.all([
    (demo ? demoToolsInfo(store) : toolsInfo(store)).catch(() => null),
    readPolicy(store),
  ]);
  return {
    handoff: value ? { project: value.project } : null,
    dismissed,
    steps: firstHandoffSteps(
      tools ? planFirstHandoff(handoffCandidates(tools, policy)) : null,
    ),
  };
}

/** Throws when the choice cannot be saved, so the page can say so. */
export async function dismissFirstHandoff(
  store: string,
): Promise<{ dismissed: true }> {
  await fs.mkdir(path.dirname(dismissedFile(store)), { recursive: true });
  await fs.writeFile(dismissedFile(store), "");
  return { dismissed: true };
}

/**
 * The Review badge (D-127): new apps awaiting approval, flagged notes and rules, and
 * suggested rules. Legacy holds remain available separately.
 * Housekeeping (duplicates, old handoffs, quality findings) never counts, so no quality
 * scan runs here.
 */
export async function waitingCount(
  store: string,
  demo: boolean,
): Promise<{ count: number; other: number }> {
  const [indexCounts, tools] = await Promise.all([
    // Use the same missing/outdated index recovery as the Review project list.
    readIndex(store, { notes: 0, rules: 0 }, (index) => {
      const flagged = index.uiCounts().flagged;
      let flaggedRules = 0;
      let suggested = 0;
      // Rules stay out of the note counts (D-83), so flagged rules are added here. A flagged
      // suggestion is listed under Flagged until marked fine, so it is not counted twice.
      for (const project of index.listProjects()) {
        for (const rule of trustedInstructions(index, project, false)) {
          const isFlagged =
            rule.status === "flagged" && !index.uiReviewed(rule.id);
          if (isFlagged) flaggedRules += 1;
          else if (!isUserConfirmedInstruction(rule)) suggested += 1;
        }
      }
      return { notes: flagged, rules: flaggedRules + suggested };
    }),
    (demo ? demoToolsInfo(store) : toolsInfo(store)).catch(() => null),
  ]);
  const apps =
    tools && !tools.error
      ? tools.rows.filter((r) => r.status === "needs-ok").length
      : 0;
  // `other` is everything but flagged notes: rules and new apps, shown only on Review.
  const other = apps + indexCounts.rules;
  return { count: indexCounts.notes + other, other };
}
