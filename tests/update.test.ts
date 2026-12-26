import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runStatus } from "../src/cli/status.js";
import {
  checkForUpdate,
  downloadVerifiedPackage,
  isNewer,
  setUpdateCheck,
} from "../src/update.js";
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
    canCheck: true,
    checkedAt: now.toISOString(),
  });
  const cached = await checkForUpdate({
    ...options,
    now: new Date("2026-12-18T20:00:00Z"),
  });
  expect(cached.checkedAt).toBe(now.toISOString());
  expect(calls).toBe(1);
  await checkForUpdate({ ...options, now: new Date("2026-12-19T01:00:00Z") });
  expect(calls).toBe(2);
});

it.each(["darwin", "win32", "linux"] as const)(
  "stays quiet when offline, and never calls out when turned off on %s",
  async (platform) => {
    const profile = { env: env(), homeDir: home, platform };
    const offline = (async () => {
      calls++;
      throw new Error("offline");
    }) as unknown as typeof fetch;
    const status = await checkForUpdate({
      ...profile,
      fetchImpl: offline,
      now: new Date("2026-12-18T00:00:00Z"),
    });
    expect(status).toMatchObject({
      latest: null,
      available: false,
      checkedAt: "2026-12-18T00:00:00.000Z",
      checkFailed: true,
    });
    await checkForUpdate({
      ...profile,
      fetchImpl: offline,
      now: new Date("2026-12-18T01:00:00Z"),
    });
    expect(calls).toBe(1);

    await setUpdateCheck(false, {
      ...profile,
      fetchImpl: offline,
    });
    calls = 0;
    const off = await checkForUpdate({
      ...profile,
      force: true,
      fetchImpl: reply("v99.0.0"),
    });
    expect(off.enabled).toBe(false);
    expect(calls).toBe(0);

    const byEnv = await checkForUpdate({
      ...profile,
      env: { ...profile.env, MEMOIR_NO_UPDATE_CHECK: "1" },
      fetchImpl: reply("v99.0.0"),
      force: true,
      explicit: true,
    });
    expect(byEnv).toMatchObject({
      enabled: false,
      canCheck: false,
      checkedAt: "2026-12-18T00:00:00.000Z",
    });
    expect(calls).toBe(0);
  },
);

it("memoir status names a newer release, unless update checks are off", async () => {
  const store = path.join(home, "store");
  await fs.mkdir(store);
  const vars = { ...env(), HOME: home, MEMOIR_HOME: store };
  for (const [name, value] of Object.entries(vars)) vi.stubEnv(name, value);
  vi.stubEnv("MEMOIR_NO_UPDATE_CHECK", undefined);
  vi.stubGlobal("fetch", reply("v99.0.0"));
  const status = async () => {
    let text = "";
    expect(await runStatus([], (part) => (text += part))).toBe(0);
    return text;
  };
  try {
    expect(await status()).toMatch(
      /Session start rules: .*\nMemoir 99\.0\.0 is available \(you have .+\)\. Run memoir update\.\n$/u,
    );
    await status();
    expect(calls).toBe(1);
    await setUpdateCheck(false);
    expect(await status()).not.toContain("available");
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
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
    now: new Date("2026-12-18T02:00:00Z"),
  });
  expect(calls).toBe(1);
  expect(asked).toMatchObject({
    available: true,
    enabled: false,
    canCheck: true,
    checkedAt: "2026-12-18T02:00:00.000Z",
  });
});

describe("downloadVerifiedPackage", () => {
  const tgz = Buffer.from("pretend package bytes");
  const hash = createHash("sha256").update(tgz).digest("hex");
  const serve = (sums: string, status = 200) => {
    const urls: string[] = [];
    const impl = (async (url: string) => {
      urls.push(url);
      const body = url.endsWith("/SHA256SUMS") ? Buffer.from(sums) : tgz;
      return {
        ok: status === 200,
        status,
        arrayBuffer: async () =>
          body.buffer.slice(body.byteOffset, body.byteOffset + body.length),
      };
    }) as unknown as typeof fetch;
    return { impl, urls };
  };

  it("writes the package when it matches the release checksum", async () => {
    const { impl, urls } = serve(
      `${"0".repeat(64)}  install.sh\n${hash}  memoir.tgz\n`,
    );
    const file = await downloadVerifiedPackage("0.4.5", home, impl);
    expect(await fs.readFile(file)).toEqual(tgz);
    expect(urls).toEqual([
      "https://github.com/hunar2006/Memoir/releases/download/v0.4.5/SHA256SUMS",
      "https://github.com/hunar2006/Memoir/releases/download/v0.4.5/memoir.tgz",
    ]);
  });

  it.each([
    ["a wrong hash", `${"a".repeat(64)}  memoir.tgz\n`],
    ["no entry", `${hash}  memoir-0.4.5.tgz\n`],
    ["two entries", `${hash}  memoir.tgz\n${hash}  memoir.tgz\n`],
    ["an uppercase hash", `${hash.toUpperCase()}  memoir.tgz\n`],
  ])("writes nothing for %s", async (_name, sums) => {
    await expect(
      downloadVerifiedPackage("0.4.5", home, serve(sums).impl),
    ).rejects.toThrow();
    expect(await fs.readdir(home)).toEqual([]);
  });

  it("fails closed when a download fails or the version is not plain", async () => {
    await expect(
      downloadVerifiedPackage(
        "0.4.5",
        home,
        serve(`${hash}  memoir.tgz\n`, 404).impl,
      ),
    ).rejects.toThrow(/HTTP 404/u);
    await expect(
      downloadVerifiedPackage(
        "0.4.5/../x",
        home,
        serve(`${hash}  memoir.tgz\n`).impl,
      ),
    ).rejects.toThrow();
    expect(await fs.readdir(home)).toEqual([]);
  });
});
