import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Ajv } from "ajv";
import { expect, it } from "vitest";
import { SERVER_INSTRUCTIONS } from "../../src/server/instructions.js";
import { writeFullAccessPermissions } from "./helpers.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(import.meta.url);
const run = promisify(execFile);

function transport(entry: string, store: string, identity?: string) {
  return new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    // The SDK's inherited environment allowlist excludes MEMOIR_CLIENT.
    env: {
      MEMOIR_HOME: store,
      ...(identity === undefined ? {} : { MEMOIR_CLIENT: identity }),
    },
    stderr: "ignore",
  });
}

function expectError(
  result: Awaited<ReturnType<Client["callTool"]>>,
  code: string,
) {
  expect(result).toMatchObject({
    isError: true,
    structuredContent: { error: { code, message: expect.any(String) } },
  });
  const { error } = result.structuredContent as { error: { message: string } };
  const [{ text }] = result.content as [{ type: "text"; text: string }];
  // D-128: a failed save leads with a "Not saved: ..." receipt line.
  expect(text.replace(/^Not saved: [^\n]*\n/u, "")).toBe(error.message);
}

it("checks built CLI results over SDK stdio", async (test) => {
  const dist = path.join(root, "dist");
  await fs.mkdir(dist, { recursive: true });
  // Keep the emit inside the package so Node can resolve its ESM dependencies.
  const out = await fs.mkdtemp(path.join(dist, "sdk-smoke-"));
  test.onTestFinished(() => fs.rm(out, { recursive: true, force: true }));
  const store = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-sdk-"));
  await writeFullAccessPermissions(store, ["workbench"]);
  test.onTestFinished(() =>
    fs.rm(store, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    }),
  );
  await run(
    process.execPath,
    [
      require.resolve("typescript/bin/tsc"),
      "-p",
      "tsconfig.build.json",
      "--outDir",
      out,
    ],
    { cwd: root, timeout: 60_000, windowsHide: true },
  );

  const entry = path.join(out, "cli", "main.js");
  const client = new Client({ name: "memoir-sdk-test", version: "1" });
  const project = "garden";
  const query = "maple";
  try {
    await client.connect(transport(entry, store), { timeout: 20_000 });
    await client.listTools();
    expectError(
      await client.callTool({ name: "search_memory", arguments: { query } }),
      "CLIENT_UNIDENTIFIED",
    );
  } finally {
    await client.close();
  }

  const identified = new Client({ name: "memoir-sdk-test", version: "1" });
  const call = (name: string, args: Record<string, unknown>) =>
    identified.callTool({ name, arguments: args });
  try {
    await identified.connect(transport(entry, store, "workbench"), {
      timeout: 20_000,
    });
    expect(identified.getServerVersion()?.name).toBe("memoir");
    const { tools } = await identified.listTools();
    expect(tools.map(({ name }) => name)).toEqual([
      "save_memory",
      "search_memory",
      "get_project",
      "list_memories",
    ]);
    expect(identified.getServerVersion()?.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(identified.getInstructions()).toBe(SERVER_INSTRUCTIONS);
    expect(
      tools
        .filter((tool) => tool.annotations?.readOnlyHint)
        .map(({ name }) => name),
    ).toEqual(["search_memory", "get_project", "list_memories"]);
    expectError(
      await call("list_memories", { unknown: true }),
      "INVALID_INPUT",
    );
    expectError(await call("get_project", { project }), "NOT_FOUND");
    expectError(
      await call("save_memory", { project, content: "x".repeat(8_001) }),
      "CONTENT_TOO_LARGE",
    );
    const syntheticSecret = [
      "sk",
      "-",
      "ABCDEabcde",
      "0123456789",
      "WXYZ",
    ].join("");
    const refusal = await call("save_memory", {
      project,
      content: syntheticSecret,
    }).catch(() => {
      throw new Error("SDK did not return a structured secret refusal.");
    });
    const message = "Memory contains a potential secret. secret:openai";
    expect(
      JSON.stringify(refusal) ===
        JSON.stringify({
          content: [
            {
              type: "text",
              text: `Not saved: this looks like a secret\n${message}`,
            },
          ],
          structuredContent: { error: { code: "SECRET_DETECTED", message } },
          isError: true,
        }),
    ).toBe(true);

    const content = "Synthetic maple note";
    const saved = await call("save_memory", { project, content });
    const searched = await call("search_memory", { query });
    const foundProject = await call("get_project", { project });
    const listed = await call("list_memories", { project });
    const results = [saved, searched, foundProject, listed];
    const ajv = new Ajv();
    const error = { code: "INTERNAL", message: "Synthetic tool error" };
    for (const [index, tool] of tools.entries()) {
      const result = results[index];
      expect(result.isError).toBeUndefined();
      expect(result.content).toEqual([
        { type: "text", text: expect.any(String) },
      ]);
      const [successSchema, errorSchema] = tool.outputSchema?.anyOf as object[];
      const validateSuccess = ajv.compile(successSchema);
      const validateError = ajv.compile(errorSchema);
      expect(validateSuccess(result.structuredContent)).toBe(true);
      expect(validateSuccess({ error })).toBe(false);
      expect(validateError({ error })).toBe(true);
      expect(validateError(result.structuredContent)).toBe(false);
      const validateOutput = ajv.compile(tool.outputSchema!);
      expect(validateOutput({ error: { code: error.code } })).toBe(false);
      const hybrid = Object.assign({}, result.structuredContent, { error });
      expect(validateOutput(hybrid)).toBe(false);
    }
    const { id } = saved.structuredContent as { id: string };
    expect(searched.structuredContent).toMatchObject({
      results: [{ id, content }],
    });
    expect(foundProject.structuredContent).toMatchObject({
      memories: [{ id }],
    });
    expect(listed.structuredContent).toMatchObject({
      items: [{ id, preview: content }],
    });
  } finally {
    await identified.close();
  }
}, 120_000);
