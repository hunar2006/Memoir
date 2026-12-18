import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { checkForUpdate, isNewer, setUpdateCheck } from "../src/update.js";
import { packageVersion } from "../src/version.js";

let home: string;
let calls: number;
const env = () => ({
  LOCALAPPDATA: path.join(home, "local"),
  XDG_CONFIG_HOME: path.join(home, "cfg"),
});
const reply = (tag: unknown, ok = true) =>
  (async () => {
    calls++;
    return {
      ok,
      status: ok ? 200 : 500,
      json: async () => ({ tag_name: tag }),
    };
  }) as unknown as typeof fetch;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-update-"));
  calls = 0;
});
afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true });
});

it("compares plain x.y.z versions only", () => {
  expect(isNewer("0.4.10", "0.4.9")).toBe(true);
  expect(isNewer("v1.0.0", "0.9.9")).toBe(true);
  expect(isNewer("0.4.3", "0.4.3")).toBe(false);
  expect(isNewer("0.4.2", "0.4.3")).toBe(false);
  expect(isNewer("0.5.0-rc.1", "0.4.3")).toBe(false);
  expect(isNewer("not a version", "0.4.3")).toBe(false);
});

it("asks GitHub at most once a day and remembers the answer", async () => {
  const now = new Date("2026-12-18T00:00:00Z");
  const options = {
    env: env(),
    homeDir: home,
    now,
    fetchImpl: reply("v99.0.0"),
  };
  const first = await checkForUpdate(options);
  expect(first).toEqual({
    current: packageVersion(),
    latest: "99.0.0",
    available: true,
    enabled: true,
  });
  await checkForUpdate({ ...options, now: new Date("2026-12-18T20:00:00Z") });
  expect(calls).toBe(1);
  await checkForUpdate({ ...options, now: new Date("2026-12-19T01:00:00Z") });
  expect(calls).toBe(2);
});

it("stays quiet when offline, and never calls out when turned off", async () => {
  const offline = (async () => {
    calls++;
    throw new Error("offline");
  }) as unknown as typeof fetch;
  const status = await checkForUpdate({
    env: env(),
    homeDir: home,
    fetchImpl: offline,
  });
  expect(status).toMatchObject({ latest: null, available: false });

  await setUpdateCheck(false, {
    env: env(),
    homeDir: home,
    fetchImpl: offline,
  });
  calls = 0;
  const off = await checkForUpdate({
    env: env(),
    homeDir: home,
    force: true,
    fetchImpl: reply("v99.0.0"),
  });
  expect(off.enabled).toBe(false);
  expect(calls).toBe(0);

  const byEnv = await checkForUpdate({
    env: { ...env(), MEMOIR_NO_UPDATE_CHECK: "1" },
    homeDir: path.join(home, "other"),
    fetchImpl: reply("v99.0.0"),
  });
  expect(byEnv.enabled).toBe(false);
  expect(calls).toBe(0);
});

it("ignores a tag that is not a version", async () => {
  const status = await checkForUpdate({
    env: env(),
    homeDir: home,
    fetchImpl: reply("<b>v9</b>"),
  });
  expect(status).toMatchObject({ latest: null, available: false });
});

it("checks when the user asks, even with the daily check turned off", async () => {
  await setUpdateCheck(false, {
    env: env(),
    homeDir: home,
    fetchImpl: reply("v99.0.0"),
  });
  calls = 0;
  const asked = await checkForUpdate({
    env: env(),
    homeDir: home,
    force: true,
    explicit: true,
    fetchImpl: reply("v99.0.0"),
  });
  expect(calls).toBe(1);
  expect(asked).toMatchObject({ available: true, enabled: false });
});
