import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Ajv, type ValidateFunction } from "ajv";
import {
  JSONRPCMessageSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { expect } from "vitest";
import type { IndexedMemory } from "../../src/index/index.js";
import { TEST_SAVE_SAFETY } from "../safety/pipeline/test-config.js";

const sourceProgram = new URL("../../src/cli/main.ts", import.meta.url);
const program = fileURLToPath(sourceProgram);
const loader = new URL("./source-loader.mjs", import.meta.url);
const registerLoader =
  "data:text/javascript," +
  encodeURIComponent(
    `import { register } from "node:module"; register(${JSON.stringify(loader.href)});`,
  );
const reindexLoader = new URL("../index/reindex-loader.mjs", import.meta.url);
const registerReindexLoader =
  "data:text/javascript," +
  encodeURIComponent(
    `import { register } from "node:module"; register(${JSON.stringify(reindexLoader.href)}, { data: ${JSON.stringify(TEST_SAVE_SAFETY)} });`,
  );
const deadlineMs = 20_000;

export function launchNode(
  store: string,
  client: string | undefined,
  args: string[],
) {
  const env = { ...process.env, MEMOIR_HOME: store, MEMOIR_CLIENT: client };
  return spawn(process.execPath, args, { env, windowsHide: true });
}

export function launchCli(
  store: string,
  client: string | undefined,
  args: string[],
  calibrated = false,
) {
  const safetyArgs =
    args[0] === "reindex"
      ? ["--import", registerReindexLoader]
      : testSafetyArgs(sourceProgram);
  return launchNode(store, client, [
    "--experimental-strip-types",
    "--import",
    registerLoader,
    ...(calibrated ? safetyArgs : []),
    program,
    ...args,
  ]);
}

export function testSafetyArgs(entry: URL): string[] {
  const extension = entry.pathname.endsWith(".ts") ? ".ts" : ".js";
  const data = {
    stdio: new URL(`../server/stdio${extension}`, entry).href,
    context: new URL(`../tools/context${extension}`, entry).href,
    safety: TEST_SAVE_SAFETY,
  };
  const hook = new URL(
    "../safety/pipeline/stdio-context-loader.mjs",
    import.meta.url,
  );
  const preload = `import { register } from "node:module";
    register(${JSON.stringify(hook.href)}, { data: ${JSON.stringify(data)} });`;
  return ["--import", "data:text/javascript," + encodeURIComponent(preload)];
}

export function withDeadline<T>(
  promise: Promise<T>,
  timeout = deadlineMs,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Timed out waiting for child process.")),
      timeout,
    );
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

export class Child {
  readonly closed: Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>;
  stderr = "";

  constructor(readonly process: ChildProcessWithoutNullStreams) {
    this.closed = new Promise((resolve) => {
      process.once("close", (code, signal) => resolve({ code, signal }));
    });
    process.on("error", (error) => {
      this.stderr += error.message;
    });
    process.stderr.setEncoding("utf8").on("data", (part: string) => {
      this.stderr += part;
    });
  }

  async close() {
    if (!this.process.stdin.destroyed) this.process.stdin.end();
    try {
      return await withDeadline(this.closed, 10_000);
    } catch (error) {
      this.process.kill();
      await withDeadline(this.closed);
      throw error;
    }
  }

  async output() {
    this.process.stdout.setEncoding("utf8");
    let stdout = "";
    this.process.stdout.on("data", (part: string) => {
      stdout += part;
    });
    const status = await this.close();
    return { ...status, stdout, stderr: this.stderr };
  }
}

interface ToolOutputs {
  save_memory: {
    id: string;
    project: string;
    status: IndexedMemory["status"];
    flags: string[];
    searchable: boolean;
    warnings?: string[];
  };
  search_memory: {
    notice: string;
    results: IndexedMemory[];
    truncated: boolean;
  };
  get_project: {
    notice: string;
    project: string;
    counts: { active: number; flagged: number };
    tags: string[];
    writers: string[];
    memories: IndexedMemory[];
    next_cursor: string | null;
  };
  list_memories: {
    notice: string;
    projects: string[];
    items: (Omit<IndexedMemory, "content"> & { preview: string })[];
    next_cursor: string | null;
  };
}

interface CallResult<T> {
  content: [{ type: "text"; text: string }];
  structuredContent: T;
  isError?: true;
}

interface Response {
  id?: string | number;
  result?: unknown;
  error?: { code: number; message: string };
}

export class Rpc extends Child {
  private nextId = 0;
  private readonly pending = new Map<number, (response: Response) => void>();
  private readonly validators = new Map<string, ValidateFunction>();
  private badLine: Error | undefined;
  tools: Tool[] = [];

  constructor(store: string, client?: string, args: string[] = []) {
    const process = launchCli(store, client, args, true);
    super(process);
    process.stdin.on("error", () => {});
    const lines = createInterface({ input: process.stdout });
    lines.on("line", (line) => {
      try {
        const message = JSON.parse(line);
        JSONRPCMessageSchema.parse(message);
        if (typeof message.id === "number")
          this.pending.get(message.id)?.(message);
      } catch {
        this.badLine = new Error(
          "Server stdout contained a non-JSON-RPC line.",
        );
        this.process.kill();
      }
    });
  }

  async request<T>(method: string, params?: object): Promise<T> {
    const id = ++this.nextId;
    const reply = new Promise<Response>((resolve, reject) => {
      this.pending.set(id, resolve);
      this.process.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
        (err) => {
          if (err) reject(err);
        },
      );
    });
    try {
      const response = await withDeadline(
        Promise.race([
          reply,
          this.closed.then(({ code, signal }) => {
            throw (
              this.badLine ??
              new Error(`Server exited (${code ?? signal}). ${this.stderr}`)
            );
          }),
        ]),
      );
      if (response.error) throw new Error(JSON.stringify(response.error));
      return response.result as T;
    } finally {
      this.pending.delete(id);
    }
  }

  async initialize() {
    const result = await this.request<{ serverInfo: { name: string } }>(
      "initialize",
      {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "memoir-wire-test", version: "1" },
      },
    );
    expect(result.serverInfo.name).toBe("memoir");
    this.process.stdin.write(
      '{"jsonrpc":"2.0","method":"notifications/initialized"}\n',
    );
    const { tools } = await this.request<{ tools: Tool[] }>("tools/list");
    this.tools = tools;
    const ajv = new Ajv({ strict: true });
    for (const tool of tools) {
      expect(tool.outputSchema).toBeDefined();
      this.validators.set(tool.name, ajv.compile(tool.outputSchema!));
    }
    return this;
  }

  async call<K extends keyof ToolOutputs>(
    name: K,
    args?: Record<string, unknown>,
  ) {
    const result = await this.request<CallResult<ToolOutputs[K]>>(
      "tools/call",
      { name, arguments: args },
    );
    if (!result.isError) {
      const validate = this.validators.get(name)!;
      expect(
        validate(result.structuredContent),
        JSON.stringify(validate.errors),
      ).toBe(true);
      expect(result.content).toEqual([
        { type: "text", text: expect.any(String) },
      ]);
    }
    return result;
  }

  override async close() {
    const status = await super.close();
    if (this.badLine) throw this.badLine;
    expect(status).toEqual({ code: 0, signal: null });
    return status;
  }
}

export function success<T>(response: CallResult<T>): T {
  expect(
    response.isError,
    JSON.stringify(response.structuredContent),
  ).toBeUndefined();
  return response.structuredContent;
}

export function expectError(
  response: CallResult<unknown>,
  code: string,
): string {
  const message = response.content[0].text;
  expect(response).toEqual({
    isError: true,
    content: [{ type: "text", text: expect.any(String) }],
    structuredContent: { error: { code, message } },
  });
  return message;
}
