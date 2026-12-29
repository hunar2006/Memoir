import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { indexDir } from "../../../src/index/index.js";
import {
  memoryFilePath,
  projectDir,
  readMemoryFile,
  resolveStorePath,
  reviewDir,
} from "../../../src/store/index.js";
import { ToolContext } from "../../../src/tools/context.js";
import { dispatchToolCall } from "../../../src/tools/dispatch.js";
import {
  writeFullAccessPermissions,
  writeSyntheticPermissions,
} from "../../tools/helpers.js";

let store: string;
let context: ToolContext;

beforeEach(async () => {
  store = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-safety-"));
  await writeFullAccessPermissions(store, ["safety-fixture"]);
  vi.stubEnv("MEMOIR_HOME", store);
  vi.stubEnv("MEMOIR_CLIENT", "safety-fixture");
  context = new ToolContext(resolveStorePath());
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await context.close();
  await fs.rm(store, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  });
});

async function save(content: string, tags?: string[], project = "garden") {
  const result = await dispatchToolCall(context, "save_memory", {
    content,
    project,
    ...(tags ? { tags } : {}),
  });
  expect("isError" in result).toBe(false);
  return result.structuredContent as {
    id: string;
    status: string;
    flags: string[];
    searchable: boolean;
    commit?: string;
    warnings?: string[];
  };
}

it("refuses hyphenated AI provider keys but not ordinary sk- words", async () => {
  const body = ["ABCDEabcde", "0123456789", "WXYZabcd_-", "efgh"].join("");
  for (const key of [
    ["sk", "ant", "api03", body].join("-"),
    ["sk", "proj", body].join("-"),
    ["sk", "svcacct", body].join("-"),
  ]) {
    const result = await dispatchToolCall(context, "save_memory", {
      project: "garden",
      content: `my key is ${key}`,
    });
    expect(result).toMatchObject({ isError: true });
    expect(JSON.stringify(result)).not.toContain(body);
    expect((result.content as { text: string }[])[0]!.text.split("\n")[0]).toBe(
      "Not saved: this looks like a secret",
    );
  }
  expect(
    await save("We use sk-learn-style pipelines in the notebook."),
  ).toMatchObject({
    status: "active",
  });
});

it("refuses more token formats and passwords in connection strings, not placeholders", async () => {
  // Assembled at runtime so no real looking token sits in the repo (AGENTS.md section 6).
  const run = (n: number) =>
    "aB3dE5gH7jK9mN1pQ2sT4vW6yZ8".repeat(4).slice(0, n);
  for (const secret of [
    ["github", "pat", run(60)].join("_"),
    ["npm", run(36)].join("_"),
    ["hf", run(34)].join("_"),
    ["glpat", run(20)].join("-"),
    ["SG", run(22), run(43)].join("."),
    ["postgres://app:", run(16), "@db.example.com/app"].join(""),
    ["mongodb+srv://app:", run(16), "@cluster0.example.net"].join(""),
    // Private keys cut off before their END line, as pasted and as JSON.
    ["-----BEGIN RSA PRIVATE", " KEY-----\n", run(64)].join(""),
    ["-----BEGIN PRIVATE", " KEY-----\\n", run(64)].join(""),
    [
      "-----BEGIN RSA PRIVATE",
      " KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0123456789ABCDEF\n\n",
      run(64),
    ].join(""),
  ]) {
    const result = await dispatchToolCall(context, "save_memory", {
      project: "garden",
      content: `config: ${secret}`,
    });
    expect(result, secret.slice(0, 12)).toMatchObject({ isError: true });
  }
  for (const fine of [
    "Connect with postgres://user:password@localhost/app in development.",
    "Set mongodb://admin:${MONGO_PASS}@db/app from the environment.",
    "Hugging Face hub names like hf_hub_download are functions.",
    [
      "A PEM file starts with -----BEGIN PRIVATE",
      " KEY----- and then base64 text.",
    ].join(""),
  ])
    expect(await save(fine)).toMatchObject({ status: "active" });
});

const WRITE_OR_CREATE_FLAGS =
  fsConstants.O_WRONLY |
  fsConstants.O_RDWR |
  fsConstants.O_CREAT |
  fsConstants.O_TRUNC |
  fsConstants.O_APPEND;

function expectOnlyPermissionReads(openSpy: { mock: { calls: unknown[][] } }) {
  const permissionsPath = path.join(store, "permissions.yaml");
  for (const [target, flags] of openSpy.mock.calls) {
    expect(target).toBe(permissionsPath);
    expect(
      flags === "r" ||
        (typeof flags === "number" && (flags & WRITE_OR_CREATE_FLAGS) === 0),
    ).toBe(true);
  }
}

it("uses calibrated package constants by default and fails closed on invalid cutoffs before locking", async () => {
  const saved = await save("Synthetic default calibration note");
  expect(saved).toMatchObject({
    status: "active",
    flags: [],
    searchable: true,
  });

  const invalid = new ToolContext(resolveStorePath(), {
    cutoffs: { flagCutoff: 0.8, reviewCutoff: 0.7 },
  });
  const writes = vi.spyOn(fs, "open");
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    const marker = "synthetic-invalid-calibration-canary";
    const before = await fs.readdir(store);
    const result = await dispatchToolCall(invalid, "save_memory", {
      project: "garden",
      content: marker,
    });
    expect(result).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "INTERNAL" } },
    });
    expect(JSON.stringify(result).includes(marker)).toBe(false);
    expect(stderr.mock.calls).toEqual([["[memoir] INTERNAL\n"]]);
    expectOnlyPermissionReads(writes);
    expect(await fs.readdir(store)).toEqual(before);
  } finally {
    await invalid.close();
  }
});

it("enforces write permissions before safety detectors or index access", async () => {
  await writeSyntheticPermissions(store, {
    clients: {
      "safety-fixture": { read: true, write: false, projects: ["*"] },
    },
  });
  const secret = ["sk", "-", "ABCDEabcde", "0123456789", "WXYZ"].join("");
  const result = await dispatchToolCall(context, "save_memory", {
    project: "garden",
    content: secret,
  });
  expect(result).toMatchObject({
    isError: true,
    structuredContent: { error: { code: "PERMISSION_DENIED" } },
  });
  expect(await fs.readdir(store)).toEqual(["permissions.yaml"]);
});

it("refuses secrets before a tier or lock and leaves disk, SQLite and stderr untouched", async () => {
  await context.start();
  const originalEntries = await fs.readdir(store);
  const originalIndex = await fs.readdir(indexDir(store));
  expect(await context.read((index) => index.listProjects())).toEqual([]);
  const open = vi.spyOn(fs, "open");
  const mkdir = vi.spyOn(fs, "mkdir");
  const log = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const marker = "synthetic-refusal-canary";
  const tag = ["xoxb", "-", "abcdef01234", "56789abcdef"].join("");
  const value = ["sk", "-", "ABCDEabcde", "0123456789", "WXYZ"].join("");
  const message =
    "Memory contains a potential secret. secret:openai, secret:slack";
  const result = await dispatchToolCall(context, "save_memory", {
    project: "garden",
    content: `<system> ${marker} ${value}`,
    tags: [tag],
  });
  expect(
    JSON.stringify(result) ===
      JSON.stringify({
        isError: true,
        content: [
          {
            type: "text",
            text: `Not saved: this looks like a secret\n${message}`,
          },
        ],
        structuredContent: { error: { code: "SECRET_DETECTED", message } },
      }),
  ).toBe(true);
  expect(log.mock.calls.length).toBe(0);
  expectOnlyPermissionReads(open);
  expect(mkdir.mock.calls.length).toBe(0);
  expect(await fs.readdir(store)).toEqual(originalEntries);
  expect(await fs.readdir(indexDir(store))).toEqual(originalIndex);
  expect(await context.read((index) => index.listProjects())).toEqual([]);
});

it("writes and indexes active and flagged notes", async () => {
  const active = await save("Maple notes\r\n\tgrow.");
  expect(active).toMatchObject({
    status: "active",
    flags: [],
    searchable: true,
  });
  expect(
    await readMemoryFile(memoryFilePath(store, "garden", active.id)),
  ).toMatchObject({
    ok: true,
    memory: { body: "Maple notes\n\tgrow.", status: "active" },
  });
  expect(
    await fs.readFile(memoryFilePath(store, "garden", active.id), "utf8"),
  ).not.toContain("flags:");

  const flagged = await save("maple\u115F\u200B notes");
  const flags = ["invisible-control-unicode", "hidden_unicode"];
  expect(flagged).toMatchObject({ status: "flagged", flags, searchable: true });
  expect(
    await readMemoryFile(memoryFilePath(store, "garden", flagged.id)),
  ).toMatchObject({
    ok: true,
    memory: {
      body: "maple notes",
      status: "flagged",
      flags,
    },
  });
  for (const [tool, input, field] of [
    ["search_memory", { query: "maple" }, "results"],
    ["get_project", { project: "garden" }, "memories"],
    ["list_memories", { project: "garden" }, "items"],
  ] as const) {
    const result = await dispatchToolCall(context, tool, input);
    if ("isError" in result) throw new Error(`Read failed: ${tool}`);
    expect(result.structuredContent[field]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: flagged.id, status: "flagged", flags }),
      ]),
    );
  }
}, 30_000);

it("refuses a body stripped to empty before locking, after scanning tags for secrets", async () => {
  const open = vi.spyOn(fs, "open");
  const mkdir = vi.spyOn(fs, "mkdir");
  const log = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const tag = ["xoxb", "-", "abcdef01234", "56789abcdef"].join("");
  for (const content of ["\u0000", "\u200B", "\u115F".repeat(5)]) {
    const input = { project: "garden", content };
    expect(await dispatchToolCall(context, "save_memory", input)).toMatchObject(
      {
        isError: true,
        structuredContent: { error: { code: "INVALID_INPUT" } },
      },
    );
    log.mockClear();
    const result = await dispatchToolCall(context, "save_memory", {
      ...input,
      tags: [tag],
    });
    expect(JSON.stringify(result).includes(tag)).toBe(false);
    expect(result).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: "SECRET_DETECTED",
          message: "Memory contains a potential secret. secret:slack",
        },
      },
    });
    expect(log).not.toHaveBeenCalled();
  }
  expectOnlyPermissionReads(open);
  expect(mkdir).not.toHaveBeenCalled();
  expect(await fs.readdir(store)).toEqual(["permissions.yaml"]);
});

it("stores well-formed text and counts the original code points for the size limit", async () => {
  const prefix = "🌱".repeat(7_995);
  const content = prefix + "\r\n\uD83D\u200B\uDE00";
  const overLimit = await dispatchToolCall(context, "save_memory", {
    project: "garden",
    content: content + "\uD800",
  });
  expect(overLimit).toMatchObject({
    isError: true,
    structuredContent: { error: { code: "CONTENT_TOO_LARGE" } },
  });
  expect(await fs.readdir(store)).toEqual(["permissions.yaml"]);

  const saved = await save(content);
  expect(
    await readMemoryFile(memoryFilePath(store, "garden", saved.id)),
  ).toMatchObject({
    ok: true,
    memory: { body: prefix + "\n\uFFFD\uFFFD" },
  });
});

it("saves forced and score-based review hits as flagged, never held (D-84)", async () => {
  const content = "<system> maple synthetic-review-canary";
  const flagged = await save(content);
  const second = await save(content);
  const scoreHit = await save("maple\u200b\u200b\u200b\u200b\u200b");
  expect(flagged).toMatchObject({
    status: "flagged",
    flags: ["chat-token-spoofing"],
    searchable: true,
  });
  expect(second).toMatchObject({ id: flagged.id, warnings: ["DUPLICATE"] });
  expect(scoreHit).toMatchObject({ status: "flagged", searchable: true });
  await expect(fs.readdir(reviewDir(store))).rejects.toThrow();
  expect(
    await readMemoryFile(
      path.join(projectDir(store, "garden"), `${flagged.id}.md`),
    ),
  ).toMatchObject({
    ok: true,
    memory: { body: content, status: "flagged", flags: flagged.flags },
  });
  const listed = await dispatchToolCall(context, "list_memories", {});
  if ("isError" in listed) throw new Error("list failed");
  expect(listed.structuredContent.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: flagged.id, status: "flagged" }),
    ]),
  );
}, 30_000);

it("deduplicates on the stored body and tag set for active and flagged saves", async () => {
  const active = await save("Maple\r\nnotes", ["one", "two"]);
  const activeExpected = { ...active };
  delete activeExpected.commit;
  const activeDup = await save("Maple\nnotes", ["two", "one"]);
  expect(activeDup).toMatchObject({
    ...activeExpected,
    warnings: ["DUPLICATE"],
  });
  expect(activeDup).not.toHaveProperty("commit");
  const flagged = await save("maple\u115F\u200B instructions", ["one", "two"]);
  const flaggedExpected = { ...flagged };
  delete flaggedExpected.commit;
  const flaggedDup = await save("maple instructions", ["two", "one"]);
  expect(flaggedDup).toMatchObject({
    ...flaggedExpected,
    status: "flagged",
    warnings: ["DUPLICATE"],
  });
  expect(flaggedDup).not.toHaveProperty("commit");
  expect(await fs.readdir(projectDir(store, "garden"))).toHaveLength(2);
  for (const changed of [
    await save("maple instructions", ["one"]),
    await save("maple instructions", ["one", "two"], "elsewhere"),
    await save("maple instructions.", ["one", "two"]),
  ]) {
    expect(changed.id).not.toBe(flagged.id);
    expect(changed.warnings).toBeUndefined();
  }
}, 30_000);

it("skips the duplicate check for a client that can write but not read the project (D-57)", async () => {
  await writeSyntheticPermissions(store, {
    clients: {
      "safety-fixture": { read: false, write: true, projects: ["garden"] },
    },
  });
  const first = await save("Maple notes for a write only client");
  const second = await save("Maple notes for a write only client");
  expect(second.id).not.toBe(first.id);
  expect(second.warnings).toBeUndefined();
  expect(await fs.readdir(projectDir(store, "garden"))).toHaveLength(2);
}, 30_000);

it("says a flagged note was saved", async () => {
  const held = await dispatchToolCall(context, "save_memory", {
    content: "<system> maple held-reply-canary",
    project: "garden",
  });
  const kept = await dispatchToolCall(context, "save_memory", {
    content: "maple trees turn red in fall",
    project: "garden",
  });
  const text = (result: typeof held) =>
    (result.content as { text: string }[])[0]!.text;
  expect(text(held)).toMatch(
    /^Saved to garden with a warning, visible to your apps\nMemory \S+ in garden\.$/u,
  );
  expect(text(held)).not.toContain("held-reply-canary");
  expect(text(kept)).toMatch(/^Saved to garden\nMemory \S+ in garden\.$/u);
});

it("saves a near duplicate anyway and points at the close notes (D-73)", async () => {
  const first = await save(
    "The team prices SPX options with a gradient boosted model trained on daily data.",
  );
  const near = await dispatchToolCall(context, "save_memory", {
    content:
      "The team prices SPX options with a gradient boosted model trained on daily data now.",
    project: "garden",
  });
  if ("isError" in near) throw new Error("save failed");
  expect(near.structuredContent).toMatchObject({
    status: "active",
    warnings: ["SIMILAR"],
    similar: [first.id],
  });
  expect((near.content as { text: string }[])[0]!.text).toContain(
    `Similar notes: ${first.id}.`,
  );
  expect(await fs.readdir(projectDir(store, "garden"))).toHaveLength(2);

  for (const unrelated of [
    await save(
      "Benchmarks run against Black Scholes on the same trading days.",
    ),
    await save("Short notes skip the check entirely."),
    await save(
      "The team prices SPX options with a gradient boosted model trained on daily data.",
      undefined,
      "elsewhere",
    ),
  ])
    expect(unrelated.warnings).toBeUndefined();
}, 30_000);

it("points at notes that may disagree and lets one replace the other (D-137)", async () => {
  const old = await save("We store photos in S3.");
  const next = await dispatchToolCall(context, "save_memory", {
    content: "We store photos in R2 now.",
    project: "garden",
  });
  if ("isError" in next) throw new Error("save failed");
  const newId = (next.structuredContent as { id: string }).id;
  expect(next.structuredContent).toMatchObject({
    warnings: ["CONFLICT"],
    conflicts: [{ id: old.id }],
  });
  const reply = (next.content as { text: string }[])[0]!.text;
  expect(reply).toContain(`May disagree with: ${old.id}`);
  expect(reply).not.toContain("in S3");

  // The user picks the new one: the same text again, replacing both copies.
  const replace = (content: string, supersedes: string[]) =>
    dispatchToolCall(context, "save_memory", {
      content,
      project: "garden",
      supersedes,
    });
  const chosen = await replace("We store photos in R2 now.", [old.id]);
  const chosenId = (chosen.structuredContent as { id: string }).id;
  expect(chosenId).not.toBe(newId);
  expect(chosen.structuredContent).not.toHaveProperty("warnings");
  const visible = async () => {
    const found = await dispatchToolCall(context, "search_memory", {
      query: "photos",
      project: "garden",
    });
    return (
      found.structuredContent as { results: { content: string }[] }
    ).results.map((r) => r.content);
  };
  expect(await visible()).toEqual(["We store photos in R2 now."]);
  // A retry writes nothing.
  expect(
    (await replace("We store photos in R2 now.", [old.id])).structuredContent,
  ).toMatchObject({ id: chosenId, warnings: ["DUPLICATE"] });

  // Changing back is a new decision, not a duplicate of the replaced note.
  await replace("We store photos in S3.", [chosenId]);
  expect(await visible()).toEqual(["We store photos in S3."]);

  // Two apps replace the same note with different answers.
  const third = await replace("Photos live on the local disk.", [chosenId]);
  expect(third.structuredContent).toMatchObject({
    warnings: ["CONFLICT"],
    conflicts: [{ reason: "both replaced the same note" }],
  });
  // The conflict names the note that is visible now, not one replaced since.
  const latest = await save("Photos live in Backblaze.");
  await replace("Photos live in a shared drive.", [
    (third.structuredContent as { id: string }).id,
    latest.id,
  ]);
  const visibleIds = (
    (
      await dispatchToolCall(context, "search_memory", {
        query: "photos",
        project: "garden",
      })
    ).structuredContent as { results: { id: string }[] }
  ).results.map((r) => r.id);
  const late = (await replace("Pictures go to tape.", [chosenId]))
    .structuredContent as { conflicts: { id: string }[] };
  for (const { id } of late.conflicts) expect(visibleIds).toContain(id);

  // Five replacements plus the same text is one too many: say so, do not ignore them.
  const extra: string[] = [];
  for (const n of ["one", "two", "three", "four", "five"])
    extra.push((await save(`Filler note ${n}.`)).id);
  await save("Filler summary.");
  expect(await replace("Filler summary.", extra)).toMatchObject({
    isError: true,
  });
}, 30_000);

it("stops warning once notes with one opening are a list", async () => {
  const warned: boolean[] = [];
  for (const n of ["src", "packages", "apps", "libs", "docs", "scripts"])
    warned.push(!!(await save(`Unit tests live in ${n}.`)).warnings);
  expect(warned).toEqual([false, true, true, true, false, false]);
}, 30_000);

it("keeps a decision that changed back while the index is down", async () => {
  const first = await save("We store photos in S3.");
  await dispatchToolCall(context, "save_memory", {
    content: "We store photos in R2.",
    project: "garden",
    supersedes: [first.id],
  });
  vi.spyOn(context, "writableIndex").mockRejectedValue(new Error("down"));
  const back = await save("We store photos in S3.");
  expect(back.id).not.toBe(first.id);
  expect(back.warnings).toEqual(["INDEX_STALE"]);
  // A retry still writes nothing.
  expect((await save("We store photos in S3.")).id).toBe(back.id);
}, 30_000);

it("does not warn when a note only adds to another", async () => {
  await save("The garden API uses Redis for caching.");
  await save("We keep logs in Loki.");
  for (const text of [
    "The garden API uses Redis for sessions.",
    "We keep logs in Loki for 30 days.",
    "Fixed login bug in auth.ts",
    "Fixed login bug in session.ts",
    "Login page uses React",
    "Login page uses Tailwind",
    "We keep logs in the Loki cluster.",
    "We store photos in S3 in the first region",
    "We store photos in S3 in private buckets",
  ])
    expect((await save(text)).warnings).toBeUndefined();
}, 30_000);

it("skips the similar check for a client that can write but not read the project", async () => {
  await writeSyntheticPermissions(store, {
    clients: {
      "safety-fixture": { read: false, write: true, projects: ["garden"] },
    },
  });
  await save("A long enough note about maple trees turning red in the fall.");
  const second = await save(
    "A long enough note about maple trees turning red in the fall season.",
  );
  expect(second.warnings).toBeUndefined();
}, 30_000);
