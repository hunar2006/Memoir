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
  "tools-list": 2311,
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

  // Quality gate: one call still carries the brief, the next step and the trust labels.
  for (const [result, brief, next] of [
    [busy, "BUSYBRIEF", "BUSYHANDOFF next step"],
    [alpha, "Alpha is a small notes service", "next step is the migration"],
  ] as const) {
    const text = result.content[0].text;
    const data = JSON.stringify(result.structuredContent);
    for (const fact of [brief, next]) {
      expect(text).toContain(fact);
      expect(data).toContain(fact);
    }
    expect(text).toContain("Stored memory records");
    expect(data).toContain("Stored memory records");
  }
  const alphaText = alpha.content[0].text;
  expect(alphaText).toContain("Suggestions from tools (not rules):");
  expect(JSON.stringify(alpha.structuredContent)).toContain(
    '"kind":"suggestion"',
  );
}, 60_000);
