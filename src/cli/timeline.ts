import fs from "node:fs/promises";
import { parseArgs } from "node:util";
import { indexFilePath, isIndexError, openIndex } from "../index/index.js";
import {
  detectProject,
  isValidSlug,
  projectsDir,
  resolveStorePath,
} from "../store/index.js";
import { branchStamp } from "../store/format.js";
import {
  formatTimelineText,
  MAX_TIMELINE_LIMIT,
  readTimeline,
  type TimelineOptions,
  type TimelineResult,
} from "../timeline/index.js";

export const TIMELINE_USAGE =
  "usage: memoir timeline [--project <slug> | --here] [--branch <name>] [--writer <client>] [--since <iso|24h|7d|today>] [--until <iso>] [--limit 1-200] [--cursor <token>] [--include-superseded] [--json] [--full]";

const RELATIVE = /^(\d{1,5})([hdw])$/u;
const UNIT_MS = { h: 3_600_000, d: 86_400_000, w: 604_800_000 } as const;

/** ISO passes through for the index to check; `24h`, `7d`, `2w`, `today`, `yesterday` resolve against now. */
export function resolveTimeArg(value: string, now: number): string {
  const v = value.trim().toLowerCase();
  const rel = RELATIVE.exec(v);
  if (rel) {
    const ms = Number(rel[1]) * UNIT_MS[rel[2] as keyof typeof UNIT_MS];
    return new Date(now - ms).toISOString();
  }
  if (v === "today" || v === "yesterday") {
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    if (v === "yesterday") start.setDate(start.getDate() - 1);
    return start.toISOString();
  }
  return value;
}

const emptyResult = (options: TimelineOptions): TimelineResult => ({
  entries: [],
  nextCursor: null,
  filters: {
    ...(options.project ? { project: options.project } : {}),
    ...(options.branch ? { branch: options.branch } : {}),
    ...(options.writer ? { writer: options.writer } : {}),
    ...(options.since ? { since: options.since } : {}),
    ...(options.until ? { until: options.until } : {}),
  },
  projects: [],
});

const exists = (p: string) =>
  fs.stat(p).then(
    () => true,
    () => false,
  );

/** `memoir timeline`: read only; never builds or changes the index. Returns the exit code. */
export async function runTimeline(
  args: readonly string[],
  io: {
    out?: (t: string) => void;
    err?: (t: string) => void;
    now?: number;
    cwd?: string;
  } = {},
): Promise<number> {
  const out = io.out ?? ((t) => process.stdout.write(t));
  const err = io.err ?? ((t) => process.stderr.write(t));
  const now = io.now ?? Date.now();
  const invalid = (detail?: string) => {
    err(
      `[memoir] INVALID_INPUT: ${detail ? `${detail}\n` : ""}${TIMELINE_USAGE}\n`,
    );
    return 1;
  };

  let values;
  try {
    ({ values } = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: false,
      options: {
        project: { type: "string" },
        here: { type: "boolean", default: false },
        branch: { type: "string" },
        writer: { type: "string" },
        since: { type: "string" },
        until: { type: "string" },
        limit: { type: "string" },
        cursor: { type: "string" },
        "include-superseded": { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        full: { type: "boolean", default: false },
      },
    }));
  } catch {
    return invalid();
  }

  if (values.project !== undefined && !isValidSlug(values.project))
    return invalid("--project must be a project slug");
  if (values.project !== undefined && values.here)
    return invalid("use --project or --here, not both");
  let limit: number | undefined;
  if (values.limit !== undefined) {
    limit = Number(values.limit);
    if (!/^\d+$/u.test(values.limit) || limit < 1 || limit > MAX_TIMELINE_LIMIT)
      return invalid(`--limit must be 1 to ${MAX_TIMELINE_LIMIT}`);
  }

  const since =
    values.since === undefined ? undefined : resolveTimeArg(values.since, now);
  const until =
    values.until === undefined ? undefined : resolveTimeArg(values.until, now);
  // The index checks these too; repeated here so an empty store still rejects them.
  for (const [flag, value] of [
    ["--since", since],
    ["--until", until],
  ] as const) {
    if (
      value !== undefined &&
      (!/^\d{4}-\d{2}-\d{2}/u.test(value) || Number.isNaN(Date.parse(value)))
    )
      return invalid(
        `${flag} must be an ISO timestamp or 24h, 7d, 2w, today, yesterday`,
      );
  }

  const store = resolveStorePath();
  if (!(await exists(store))) {
    err(
      `[memoir] STORE_UNAVAILABLE: no store at ${store}. Run memoir setup first.\n`,
    );
    return 1;
  }

  let project = values.project;
  if (values.here) {
    const found = await detectProject(store, [
      {
        folder: io.cwd ?? process.cwd(),
        explicit: false,
        source: "current folder",
      },
    ]);
    if (!found.ok)
      return invalid("no project found for this folder; pass --project");
    project = found.project;
  }

  const options: TimelineOptions = {
    ...(project !== undefined ? { project } : {}),
    ...(values.branch !== undefined
      ? { branch: branchStamp(values.branch) }
      : {}),
    ...(values.writer !== undefined ? { writer: values.writer } : {}),
    ...(since !== undefined ? { since } : {}),
    ...(until !== undefined ? { until } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(values.cursor !== undefined ? { cursor: values.cursor } : {}),
    includeSuperseded: values["include-superseded"] === true,
  };

  let result: TimelineResult;
  if (!(await exists(indexFilePath(store)))) {
    const hasNotes = await fs.readdir(projectsDir(store)).then(
      (names) => names.length > 0,
      () => false,
    );
    if (hasNotes) {
      err(
        "[memoir] INDEX_UNAVAILABLE: the index is not built yet. Run memoir reindex.\n",
      );
      return 1;
    }
    result = emptyResult(options);
  } else {
    let index;
    try {
      index = await openIndex(store, { mode: "readonly" });
    } catch {
      err(
        "[memoir] INDEX_UNAVAILABLE: the index needs a rebuild. Run memoir reindex.\n",
      );
      return 1;
    }
    try {
      result = readTimeline(index, options);
    } catch (error) {
      if (
        isIndexError(error) &&
        (error.code === "INVALID_FILTER" || error.code === "INVALID_CURSOR")
      ) {
        err(`[memoir] ${error.code}: ${error.message}\n${TIMELINE_USAGE}\n`);
        return 1;
      }
      throw error;
    } finally {
      index.close();
    }
  }

  out(
    values.json
      ? `${JSON.stringify(result, null, 2)}\n`
      : formatTimelineText(result, { full: values.full === true }),
  );
  return 0;
}
