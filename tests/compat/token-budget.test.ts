/**
 * D-107: token budgets for what Memoir puts in front of a model, measured with a
 * pinned tokenizer before any golden normalization. A surface may grow at most
 * 10% over its recorded size, and a smaller reply must still carry the facts.
 * Counts use o200k_base: a relative index, not billed tokens for every model.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { countTokens } from "gpt-tokenizer";
import { afterAll, beforeAll, expect, it } from "vitest";
import { rebuildIndex } from "../../src/index/index.js";
import { SERVER_INSTRUCTIONS } from "../../src/server/instructions.js";
import {
  formatCreated,
  generateId,
  writeMemoryFile,
} from "../../src/store/index.js";
import { ToolContext } from "../../src/tools/context.js";
import { dispatchToolCall } from "../../src/tools/dispatch.js";
import { TOOL_DEFINITIONS } from "../../src/tools/schemas.js";
import { materializeV023Store, type MaterializedStore } from "./helpers.js";

// Recorded sizes. Raise one only on purpose, in the same change that explains why.
const RECORDED = {
  "tools-list": 2224,
  "server-instructions": 107,
  skill: 630,
  "get-project-alpha.text": 556,
  "get-project-alpha.structured": 898,
  "search-walrus.text": 123,
  "search-walrus.structured": 168,
  "get-project-busy.text": 1472,
  "get-project-busy.structured": 1611,
} as const;
const GROWTH = 1.1;

let materialized: MaterializedStore;
let context: ToolContext;
const originalCwd = process.cwd();
let scratch: string;

type Result = { content: { text: string }[]; structuredContent: unknown };
async function call(name: string, input: Record<string, unknown>) {
  process.env.MEMOIR_CLIENT = "claude-code";
  return (await dispatchToolCall(
    context,
    name as "get_project",
    input,
  )) as unknown as Result;
}
const channels = (r: Result) => ({
  text: countTokens(r.content[0].text),
  structured: countTokens(JSON.stringify(r.structuredContent)),
});

beforeAll(async () => {
  delete process.env.MEMOIR_PROJECT_DIR;
  delete process.env.CLAUDE_PROJECT_DIR;
  materialized = await materializeV023Store({
    withGit: false,
    buildIndex: true,
  });
  // A busy project: an old brief, then 64 notes of about 500 characters, then a handoff.
  let clock = Date.parse("2026-11-01T00:00:00Z");
  const add = (body: string, tags: string[] = [], writer = "codex") =>
    writeMemoryFile(materialized.store, {
      id: generateId((clock += 60_000)),
      project: "busy",
      tags,
      writer,
      created: formatCreated(new Date(clock)),
      status: "active",
      body,
    });
  await add("BUSYBRIEF a service for maple orders.", ["brief"], "user");
  for (let i = 0; i < 64; i++)
    await add(`Note ${i}: ${"maple order detail ".repeat(26)}`.slice(0, 500));
  await add("BUSYHANDOFF next step: ship the order export.", ["handoff"]);
  await rebuildIndex(materialized.store, { logger: () => {} });
  scratch = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-tokens-"));
  process.chdir(scratch);
  context = new ToolContext(materialized.store);
}, 60_000);

afterAll(async () => {
  process.chdir(originalCwd);
  delete process.env.MEMOIR_CLIENT;
  await context.close();
  await materialized.cleanup();
  await fs.rm(scratch, { recursive: true, force: true, maxRetries: 5 });
}, 60_000);

it("keeps every model facing surface within its token budget", async () => {
  const alpha = await call("get_project", { project: "alpha" });
  const busy = await call("get_project", { project: "busy" });
  const search = await call("search_memory", { query: "walrus" });
  const skill = await fs.readFile(
    path.join(originalCwd, "skill", "memoir", "SKILL.md"),
    "utf8",
  );
  const measured: Record<keyof typeof RECORDED, number> = {
    "tools-list": countTokens(JSON.stringify(TOOL_DEFINITIONS)),
    "server-instructions": countTokens(SERVER_INSTRUCTIONS),
    skill: countTokens(skill),
    "get-project-alpha.text": channels(alpha).text,
    "get-project-alpha.structured": channels(alpha).structured,
    "search-walrus.text": channels(search).text,
    "search-walrus.structured": channels(search).structured,
    "get-project-busy.text": channels(busy).text,
    "get-project-busy.structured": channels(busy).structured,
  };
  for (const [name, recorded] of Object.entries(RECORDED))
    expect(
      measured[name as keyof typeof RECORDED],
      `${name} grew past its budget`,
    ).toBeLessThanOrEqual(Math.ceil(recorded * GROWTH));

  // A compact busy startup stays near 2,000 tokens per channel (Astra, Fable).
  expect(measured["get-project-busy.text"]).toBeLessThanOrEqual(2_000);
  expect(measured["get-project-busy.structured"]).toBeLessThanOrEqual(2_000);

  // Quality gate: one call carries the whole brief and next step in their own slots,
  // in both channels, and labels every instruction with its writer, flag and kind.
  type Data = {
    notice: string;
    brief?: { content: string };
    handoff?: { content: string };
    memories: { id: string }[];
    instructions: {
      kind: string;
      writer: string;
      status: string;
      content: string;
      confirmed_by?: string;
    }[];
  };
  for (const result of [busy, alpha]) {
    const text = result.content[0].text;
    const data = result.structuredContent as Data;
    const sections = text.split("\n\n");
    const records = sections.findIndex((part) =>
      part.startsWith("Stored memory records"),
    );
    expect(records).toBeGreaterThan(0);
    for (const [label, slot] of [
      ["Project brief (", data.brief],
      ["handoff", data.handoff],
    ] as const) {
      expect(slot, `${label} slot`).toBeDefined();
      const at = sections.findIndex(
        (part) => part.includes(label) && part.includes(slot!.content),
      );
      // The pinned text sits before the records, whole.
      expect(at, `${label} in its own section`).toBeGreaterThanOrEqual(0);
      expect(at).toBeLessThan(records);
      expect(data.memories.map(({ id }) => id)).not.toContain(
        (slot as { id?: string }).id,
      );
    }
    for (const note of data.instructions) {
      const kind =
        note.writer === "user" || note.confirmed_by !== undefined
          ? "rule"
          : "suggestion";
      expect(note.kind).toBe(kind);
      const header =
        kind === "rule"
          ? "Instructions saved in Memoir"
          : "Suggestions from tools (not rules):";
      const block = sections.find((part) => part.startsWith(header))!;
      const line = block
        .split("\n")
        .find((l) => l.endsWith(note.content.replace(/\s+/gu, " ").trim()));
      expect(line, `${note.content} under ${header}`).toBeDefined();
      expect(line).toContain(note.writer);
      expect(line!.includes(", flagged)")).toBe(note.status === "flagged");
    }
  }
  expect((busy.structuredContent as Data).brief?.content).toBe(
    "BUSYBRIEF a service for maple orders.",
  );
  expect((busy.structuredContent as Data).handoff?.content).toBe(
    "BUSYHANDOFF next step: ship the order export.",
  );
  expect(
    (alpha.structuredContent as Data).instructions.some(
      (note) => note.kind === "suggestion",
    ),
  ).toBe(true);
}, 60_000);
