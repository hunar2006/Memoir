import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rebuildIndex } from "../../src/index/index.js";
import { generateId, writeMemoryFile } from "../../src/store/index.js";
import { startUiServer, type UiServer } from "../../src/ui/server.js";

// POST /api/quality and POST /api/timeline: read only, authenticated, validated.

let store: string;
let server: UiServer;
let session: string;

function post(
  apiPath: string,
  body: unknown = {},
  headers: Record<string, string | undefined> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const all: Record<string, string> = {};
  for (const [k, v] of Object.entries({
    host: `127.0.0.1:${server.port}`,
    origin: `http://127.0.0.1:${server.port}`,
    "sec-fetch-site": "same-origin",
    "content-type": "application/json",
    "x-memoir-session": session,
    ...headers,
  }))
    if (v !== undefined) all[k] = v;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: server.port,
        method: "POST",
        path: apiPath,
        headers: all,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
              string,
              unknown
            >,
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

async function note(
  project: string,
  body: string,
  created: string,
  extra: { writer?: string; git_branch?: string; tags?: string[] } = {},
): Promise<string> {
  const id = generateId();
  await writeMemoryFile(store, {
    id,
    project,
    tags: extra.tags ?? [],
    writer: extra.writer ?? "cursor",
    created,
    status: "active",
    body,
    ...(extra.git_branch ? { git_branch: extra.git_branch } : {}),
  });
  return id;
}

/** Every file under the store with its bytes, to prove a call changed nothing.
 * SQLite's own -wal/-shm sidecars are left out: a read-only open may create them. */
async function snapshot(): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (!/-(?:wal|shm)$/u.test(entry.name))
        out.set(full, (await fs.readFile(full)).toString("base64"));
    }
  };
  await walk(store);
  return out;
}

const DUP =
  "Run the greenhouse vents at twenty four degrees every single morning in summer";

beforeEach(async () => {
  store = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-ui-qt-"));
  await fs.mkdir(path.join(store, "projects"));
  await fs.mkdir(path.join(store, "review"));
  await note("garden", DUP, "2026-12-01T10:00:00Z");
  await note("garden", `${DUP} please`, "2026-12-02T10:00:00Z", {
    writer: "codex",
    git_branch: "feat/vents",
  });
  await note(
    "kitchen",
    "Oven runs hot by ten degrees.",
    "2026-12-03T10:00:00Z",
    {
      git_branch: "main",
    },
  );
  await note("kitchen", "Handoff: knives sharpened.", "2026-11-01T10:00:00Z", {
    tags: ["handoff"],
  });
  server = await startUiServer({ store });
  const token = new URL(server.url).hash.slice("#t=".length);
  session = "";
  session = (await post("/api/session", { token })).body.session as string;
});

afterEach(async () => {
  server.close();
  await server.closed;
  await fs.rm(store, { recursive: true, force: true });
});

describe("POST /api/quality", () => {
  it("reports a missing index without creating one", async () => {
    const before = await snapshot();
    const r = await post("/api/quality");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ index: "missing", projects: [], reports: [] });
    expect(await snapshot()).toEqual(before);
  });

  it("analyzes every project, or one, and changes no byte", async () => {
    await rebuildIndex(store, { logger: () => {} });
    const before = await snapshot();
    const all = await post("/api/quality");
    expect(all.status).toBe(200);
    expect(all.body.index).toBe("ready");
    expect(all.body.projects).toEqual(["garden", "kitchen"]);
    const reports = all.body.reports as {
      project: string;
      duplicates: unknown[];
    }[];
    expect(reports.map((r) => r.project)).toEqual(["garden", "kitchen"]);
    expect(reports[0]!.duplicates).toHaveLength(1);

    const one = await post("/api/quality", { project: "kitchen" });
    expect(one.status).toBe(200);
    const only = one.body.reports as { project: string; stale: unknown[] }[];
    expect(only.map((r) => r.project)).toEqual(["kitchen"]);
    expect(only[0]!.stale).toHaveLength(1);
    expect(await snapshot()).toEqual(before);
  });

  it("includes each actionable duplicate note once, using safe text and matching hashes", async () => {
    const hidden = "\u200b";
    const newest = await note(
      "garden",
      `${DUP} <b>today</b>${hidden}`,
      "2026-12-03T10:00:00Z",
    );
    await rebuildIndex(store, { logger: () => {} });
    const options = { project: "garden", includeDuplicateNotes: true };
    const standard = (await post("/api/quality", { project: "garden" })).body;
    expect(standard).not.toHaveProperty("duplicateNotes");
    const batch = (await post("/api/quality", options)).body as unknown as {
      reports: {
        duplicates: { suggestedKeepId: string; suggestedSupersedeIds: string[] }[];
      }[];
      duplicateNotes: Record<string, { body: unknown; bodySha256: string }>;
    };
    const [cluster] = batch.reports[0]!.duplicates;
    const keep = cluster!.suggestedKeepId;
    const [first, second] = cluster!.suggestedSupersedeIds;
    expect(cluster!.suggestedSupersedeIds).toHaveLength(2);
    expect(Object.keys(batch.duplicateNotes).sort()).toEqual(
      [keep, first, second].sort(),
    );
    const shown = (await post("/api/memories/get", { id: newest })).body;
    expect(batch.duplicateNotes[newest]).toEqual({
      id: newest,
      writer: shown.writer,
      created: shown.created,
      body: shown.body,
      bodySha256: shown.bodySha256,
    });
    expect(batch.duplicateNotes[newest]!.body).toContainEqual({
      text: "\\u{200B}",
      hidden: true,
    });
    const kept = await post("/api/keep-both", {
      id: keep,
      bodySha256: batch.duplicateNotes[keep]!.bodySha256,
      otherId: first,
      otherSha256: batch.duplicateNotes[first!]!.bodySha256,
    });
    expect(kept.status).toBe(200);
    const remaining = (await post("/api/quality", options)).body;
    expect(Object.keys(remaining.duplicateNotes as object).sort()).toEqual(
      [keep, second].sort(),
    );
    expect((await post("/api/quality", { includeDuplicateNotes: "true" })).status)
      .toBe(400);
  });

  it("drops a pair that may disagree once the user keeps both", async () => {
    await note("photos", "We store photos in S3.", "2026-12-01T10:00:00Z");
    await note("photos", "We store photos in R2.", "2026-12-02T10:00:00Z");
    await rebuildIndex(store, { logger: () => {} });
    const read = async () =>
      (
        await post("/api/quality", {
          project: "photos",
          includeDuplicateNotes: true,
        })
      ).body as unknown as {
        reports: { contradictions: { idA: string; idB: string }[] }[];
        duplicateNotes: Record<string, { bodySha256: string }>;
      };
    const before = await read();
    const [{ idA, idB }] = before.reports[0]!.contradictions as [
      { idA: string; idB: string },
    ];
    await post("/api/keep-both", {
      id: idA,
      bodySha256: before.duplicateNotes[idA]!.bodySha256,
      otherId: idB,
      otherSha256: before.duplicateNotes[idB]!.bodySha256,
    });
    expect((await read()).reports[0]!.contradictions).toEqual([]);
  });

  it("refuses an invalid project with 400", async () => {
    for (const project of ["../etc", "Has Space", 7]) {
      const r = await post("/api/quality", { project });
      expect(r.status).toBe(400);
      expect(r.body).toEqual({ error: { code: "INVALID_INPUT" } });
    }
  });

  it("needs the session and the Origin", async () => {
    expect(
      (await post("/api/quality", {}, { "x-memoir-session": undefined }))
        .status,
    ).toBe(401);
    expect(
      (await post("/api/quality", {}, { origin: "http://evil.example" }))
        .status,
    ).toBe(403);
    expect(
      (await post("/api/quality", {}, { "sec-fetch-site": "cross-site" }))
        .status,
    ).toBe(403);
  });
});

type Entry = {
  project: string;
  writer: string;
  git_branch?: string;
  kind: string;
};

describe("POST /api/timeline", () => {
  it("returns an empty page when the index is missing", async () => {
    const r = await post("/api/timeline");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      index: "missing",
      writers: [],
      entries: [],
      nextCursor: null,
      projects: [],
      filters: {},
    });
  });

  it("lists newest first and filters by project, branch, writer and since", async () => {
    await rebuildIndex(store, { logger: () => {} });
    const before = await snapshot();
    const all = await post("/api/timeline");
    expect(all.status).toBe(200);
    const entries = all.body.entries as Entry[];
    expect(entries.map((e) => e.project)).toEqual([
      "kitchen",
      "garden",
      "garden",
      "kitchen",
    ]);
    expect(entries[3]!.kind).toBe("handoff");
    expect(all.body.nextCursor).toBeNull();

    const garden = (await post("/api/timeline", { project: "garden" })).body;
    expect(
      (garden.entries as Entry[]).every((e) => e.project === "garden"),
    ).toBe(true);
    expect(garden.filters).toEqual({ project: "garden" });

    const branch = (await post("/api/timeline", { branch: "feat/vents" })).body;
    expect((branch.entries as Entry[]).map((e) => e.git_branch)).toEqual([
      "feat/vents",
    ]);

    const writer = (await post("/api/timeline", { writer: "codex" })).body;
    expect((writer.entries as Entry[]).map((e) => e.writer)).toEqual(["codex"]);

    const since = (
      await post("/api/timeline", { since: "2026-12-02T00:00:00Z" })
    ).body;
    expect(since.entries as Entry[]).toHaveLength(2);
    const relative = await post("/api/timeline", { since: "30d" });
    expect(relative.status).toBe(200);
    expect(await snapshot()).toEqual(before);
  });

  it("pages with limit and cursor", async () => {
    await rebuildIndex(store, { logger: () => {} });
    const first = (await post("/api/timeline", { limit: 3 })).body;
    expect(first.entries as Entry[]).toHaveLength(3);
    expect(typeof first.nextCursor).toBe("string");
    const second = (
      await post("/api/timeline", { limit: 3, cursor: first.nextCursor })
    ).body;
    expect((second.entries as Entry[]).map((e) => e.project)).toEqual([
      "kitchen",
    ]);
    expect(second.nextCursor).toBeNull();
  });

  it("refuses invalid parameters with 400", async () => {
    await rebuildIndex(store, { logger: () => {} });
    for (const body of [
      { project: "../x" },
      { writer: "Not A Writer!" },
      { branch: "b".repeat(201) },
      { since: "yesterday-ish" },
      { since: "x".repeat(65) },
      { limit: 0 },
      { limit: 201 },
      { limit: 1.5 },
      { cursor: "c".repeat(2001) },
      { cursor: "not-a-real-cursor" },
    ]) {
      const r = await post("/api/timeline", body);
      expect(r.status, JSON.stringify(body).slice(0, 40)).toBe(400);
      expect(r.body).toEqual({ error: { code: "INVALID_INPUT" } });
    }
  });

  it("needs the session and the Origin", async () => {
    expect(
      (await post("/api/timeline", {}, { "x-memoir-session": "wrong" })).status,
    ).toBe(401);
    expect(
      (await post("/api/timeline", {}, { origin: undefined })).status,
    ).toBe(403);
  });
});
