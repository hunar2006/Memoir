/**
 * Golden snapshots for the memoir ui HTTP API against a materialized v0.2.3
 * store. Regenerate goldens with COMPAT_UPDATE_GOLDEN=1.
 */
import "./fixed-clock.mjs";
import http from "node:http";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { startUiServer, type UiServer } from "../../src/ui/server.js";
import {
  FIXTURE_IDS,
  Golden,
  materializeV023Store,
  normalizeDynamic,
  pathReplacements,
  type MaterializedStore,
  type Replacement,
} from "./helpers.js";

interface Reply {
  readonly status: number;
  readonly body: string;
}

let materialized: MaterializedStore;
let server: UiServer;
let session = "";
let replacements: Replacement[];
const savedEnv: Record<string, string | undefined> = {};

function isolateHome(home: string): void {
  for (const key of [
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "XDG_CONFIG_HOME",
    "CODEX_HOME",
  ]) {
    savedEnv[key] = process.env[key];
  }
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.APPDATA = path.join(home, "AppData", "Roaming");
  process.env.LOCALAPPDATA = path.join(home, "AppData", "Local");
  process.env.XDG_CONFIG_HOME = path.join(home, ".config");
  process.env.CODEX_HOME = path.join(home, ".codex");
}

function send(
  apiPath: string,
  body: unknown,
  headers: Record<string, string | undefined> = {},
): Promise<Reply> {
  const allHeaders: Record<string, string> = {};
  for (const [name, value] of Object.entries({
    host: `127.0.0.1:${server.port}`,
    origin: `http://127.0.0.1:${server.port}`,
    "sec-fetch-site": "same-origin",
    "content-type": "application/json",
    "x-memoir-session": session,
    ...headers,
  })) {
    if (value !== undefined) allHeaders[name] = value;
  }
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: server.port,
        method: "POST",
        path: apiPath,
        headers: allHeaders,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(typeof body === "string" ? body : JSON.stringify(body));
  });
}

function parsed(reply: Reply): unknown {
  try {
    return JSON.parse(reply.body);
  } catch {
    return reply.body;
  }
}

afterAll(async () => {
  server?.close();
  await materialized?.cleanup();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}, 60_000);

it("matches the v0.2.3 golden snapshots", async () => {
  materialized = await materializeV023Store({ withGit: true, buildIndex: true });
  replacements = pathReplacements(materialized);
  isolateHome(materialized.home);
  server = await startUiServer({ store: materialized.store });
  const golden = new Golden("ui-api.golden.json");

  async function capture(
    caseName: string,
    apiPath: string,
    body: unknown = {},
    headers: Record<string, string | undefined> = {},
  ): Promise<void> {
    const reply = await send(apiPath, body, headers);
    golden.capture(caseName, {
      status: reply.status,
      body: normalizeDynamic(parsed(reply), replacements),
    });
  }

  // Exchange the one-time token (in the server URL) for a session.
  const token = new URL(server.url).hash.slice("#t=".length);
  const sessionReply = await send("/api/session", { token }, {
    "x-memoir-session": undefined,
  });
  golden.capture("session-exchange", {
    status: sessionReply.status,
    body: normalizeDynamic(parsed(sessionReply), replacements),
  });
  session = (JSON.parse(sessionReply.body) as { session: string }).session;

  await capture("overview", "/api/overview");
  await capture("held-list", "/api/held");
  await capture("held-get", "/api/held/get", { id: FIXTURE_IDS.heldNote });
  await capture("memories-unfiltered", "/api/memories");
  await capture("memories-project-alpha", "/api/memories", {
    project: "alpha",
  });
  await capture("memories-status-flagged", "/api/memories", {
    status: "flagged",
  });
  await capture("memories-tag-handoff", "/api/memories", { tag: "handoff" });
  await capture("memories-query-sqlite", "/api/memories", { query: "sqlite" });
  await capture("memories-get", "/api/memories/get", {
    id: FIXTURE_IDS.alphaActive,
  });
  await capture("projects", "/api/projects");
  await capture("projects-context", "/api/projects/context", {
    project: "alpha",
  });
  await capture("tools", "/api/tools");
  await capture("activity", "/api/activity");

  // Auth failures.
  await capture(
    "auth-missing-session",
    "/api/overview",
    {},
    { "x-memoir-session": undefined },
  );
  await capture(
    "auth-bad-origin",
    "/api/overview",
    {},
    { origin: "http://evil.example" },
  );
  await capture("invalid-id", "/api/held/get", { id: "not-an-id" });

  golden.verify();
  expect(true).toBe(true);
}, 120_000);
