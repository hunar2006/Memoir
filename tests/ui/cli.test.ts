import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runUi } from "../../src/cli/ui.js";
import type { LaunchDeps } from "../../src/ui/launch.js";

let store: string;
let previousHome: string | undefined;

beforeEach(async () => {
  store = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-ui-cli-"));
  await fs.mkdir(path.join(store, "projects"));
  previousHome = process.env.MEMOIR_HOME;
  process.env.MEMOIR_HOME = store;
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env.MEMOIR_HOME;
  else process.env.MEMOIR_HOME = previousHome;
  await fs.rm(store, { recursive: true, force: true });
});

const nowhere: LaunchDeps = {
  platform: "linux",
  env: {},
  tmpdir: os.tmpdir(),
  exists: () => false,
  start: async () => false,
};

describe("memoir ui", () => {
  it("refuses unknown arguments", async () => {
    const err: string[] = [];
    expect(
      await runUi(
        ["--yes"],
        () => {},
        (t) => err.push(t),
        nowhere,
      ),
    ).toBe(1);
    expect(err.join("")).toBe(
      "[memoir] INVALID_INPUT: usage: memoir ui [--demo] [--no-open]\n",
    );
  });

  it("always prints the link, says when no browser opened, and stops on SIGINT", async () => {
    const out: string[] = [];
    const running = runUi(
      [],
      (t) => out.push(t),
      () => {},
      nowhere,
    );
    const url = await new Promise<string>((resolve) => {
      const timer = setInterval(() => {
        const match = /http:\/\/127\.0\.0\.1:\d+\/#t=[\w-]+/u.exec(
          out.join(""),
        );
        if (match && out.join("").includes("Could not open a browser")) {
          clearInterval(timer);
          resolve(match[0]);
        }
      }, 10);
    });
    const page = await new Promise<number>((resolve, reject) => {
      const { port } = new URL(url);
      http
        .get(
          {
            host: "127.0.0.1",
            port,
            path: "/",
            headers: { host: `127.0.0.1:${port}` },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        )
        .on("error", reject);
    });
    expect(page).toBe(200);
    process.emit("SIGINT");
    expect(await running).toBe(0);
    expect(out.join("")).toContain("Memoir ui stopped.");
    // A fresh store gets its index built on start, so the page never shows it missing.
    await expect(
      fs.stat(path.join(store, ".index", "index.sqlite")),
    ).resolves.toBeDefined();
  });
});
