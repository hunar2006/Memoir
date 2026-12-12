import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AskError,
  createAsk,
  defaultAskConfigPath,
  PROVIDER_DEFAULTS,
} from "../../src/ui/ask/index.js";

function syntheticKey(label: string): string {
  return ["test", "key", label, "value", "123456"].join("-");
}

async function expectAskError(
  promise: Promise<unknown>,
  code: AskError["code"],
): Promise<AskError> {
  try {
    await promise;
    expect.unreachable(`expected AskError(${code})`);
  } catch (error) {
    expect(error).toBeInstanceOf(AskError);
    expect((error as AskError).code).toBe(code);
    return error as AskError;
  }
}

let tempRoot: string;
let storeDir: string;
let configDir: string;
let configPath: string;

beforeEach(async () => {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-ask-settings-"));
  storeDir = path.join(tempRoot, "store");
  configDir = path.join(tempRoot, "cfg");
  configPath = path.join(configDir, "ask.json");
  await fs.mkdir(path.join(storeDir, "projects"), { recursive: true });
});

afterEach(async () => {
  await fs.rm(tempRoot, { recursive: true, force: true });
});

describe("ask provider settings and validation", () => {
  it("returns default Ollama settings before any configuration exists", async () => {
    const ask = createAsk({
      store: storeDir,
      configPath,
      libraryPrompt: "Components: Stack, TextContent",
    });

    const first = await ask.settings();
    const second = await ask.settings();

    expect(first).toEqual({
      provider: "ollama",
      model: "qwen3:8b",
      baseUrl: "http://127.0.0.1:11434/v1",
      hasKey: false,
      revision: first.revision,
    });
    expect(Object.keys(first).sort()).toEqual([
      "baseUrl",
      "hasKey",
      "model",
      "provider",
      "revision",
    ]);
    expect(first.revision).toBe(second.revision);
    expect(first.revision.length).toBeGreaterThanOrEqual(32);
  });

  it("supports OpenUI Cloud, OpenRouter, OpenAI, Ollama, and Custom presets", async () => {
    const ask = createAsk({
      store: storeDir,
      configPath,
      libraryPrompt: "Components: Stack",
    });

    const openui = await ask.configure({ provider: "openui" });
    expect(openui).toMatchObject({
      provider: "openui",
      baseUrl: "https://api.thesys.dev/v1",
      model: "google/gemini-3.5-flash-free",
      hasKey: false,
    });

    const openrouter = await ask.configure({ provider: "openrouter" });
    expect(openrouter).toMatchObject({
      provider: "openrouter",
      baseUrl: PROVIDER_DEFAULTS.openrouter.baseUrl,
      model: PROVIDER_DEFAULTS.openrouter.model,
      hasKey: false,
    });

    const openai = await ask.configure({ provider: "openai" });
    expect(openai).toMatchObject({
      provider: "openai",
      baseUrl: PROVIDER_DEFAULTS.openai.baseUrl,
      model: PROVIDER_DEFAULTS.openai.model,
      hasKey: false,
    });

    const custom = await ask.configure({
      provider: "custom",
      baseUrl: "https://llm.example.test/v1/",
      model: "local-custom-7b",
    });
    expect(custom).toMatchObject({
      provider: "custom",
      baseUrl: "https://llm.example.test/v1",
      model: "local-custom-7b",
      hasKey: false,
    });

    const localCustom = await ask.configure({
      provider: "custom",
      baseUrl: "http://127.0.0.1:8080/v1",
      model: "local-gguf",
    });
    expect(localCustom.baseUrl).toBe("http://127.0.0.1:8080/v1");

    const ipv6Loopback = await ask.configure({
      provider: "custom",
      baseUrl: "http://[::1]:8080/v1",
      model: "local-gguf",
    });
    expect(ipv6Loopback.baseUrl).toBe("http://[::1]:8080/v1");

    const localhostLoopback = await ask.configure({
      provider: "custom",
      baseUrl: "http://localhost:8080/v1",
      model: "local-gguf",
    });
    expect(localhostLoopback.baseUrl).toBe("http://localhost:8080/v1");
  });

  it("never returns or leaks apiKey, keeps key on same endpoint, and clears key on endpoint change", async () => {
    const ask = createAsk({
      store: storeDir,
      configPath,
      libraryPrompt: "Components: Stack",
    });
    const secretA = syntheticKey("alpha");
    const secretB = syntheticKey("beta");

    const withKey = await ask.configure({
      provider: "openai",
      apiKey: secretA,
    });
    expect(withKey.hasKey).toBe(true);
    expect(JSON.stringify(withKey)).not.toContain(secretA);
    expect("apiKey" in withKey).toBe(false);

    // Changing only model on the same endpoint retains key and bumps revision.
    const sameEndpoint = await ask.configure({
      provider: "openai",
      model: "gpt-4.1",
    });
    expect(sameEndpoint.hasKey).toBe(true);
    expect(sameEndpoint.model).toBe("gpt-4.1");
    expect(sameEndpoint.revision).not.toBe(withKey.revision);

    // Explicit empty apiKey clears the stored key.
    const cleared = await ask.configure({
      provider: "openai",
      model: "gpt-4.1",
      apiKey: "",
    });
    expect(cleared.hasKey).toBe(false);
    expect(cleared.revision).not.toBe(sameEndpoint.revision);
    const rawCleared = await fs.readFile(configPath, "utf8");
    expect(rawCleared).not.toContain(secretA);

    // Switching provider clears old key unless a new key is explicitly provided.
    await ask.configure({
      provider: "custom",
      baseUrl: "https://one.example.test/v1",
      model: "model-a",
      apiKey: secretA,
    });
    const switchedUrl = await ask.configure({
      provider: "custom",
      baseUrl: "https://two.example.test/v1",
      model: "model-a",
    });
    expect(switchedUrl.hasKey).toBe(false);
    expect(await fs.readFile(configPath, "utf8")).not.toContain(secretA);

    // Endpoint change with explicit new apiKey saves only the new key.
    const switchedWithKey = await ask.configure({
      provider: "openrouter",
      apiKey: secretB,
    });
    expect(switchedWithKey.hasKey).toBe(true);
    expect(JSON.stringify(switchedWithKey)).not.toContain(secretB);

    // Switching to Ollama clears the cloud key automatically.
    const backToOllama = await ask.configure({ provider: "ollama" });
    expect(backToOllama.hasKey).toBe(false);
    expect(await fs.readFile(configPath, "utf8")).not.toContain(secretB);
  });

  it("blocks Ollama cloud URLs and Ollama cloud model tags", async () => {
    const ask = createAsk({
      store: storeDir,
      configPath,
      libraryPrompt: "Components: Stack",
    });

    for (const bad of [
      { provider: "ollama", baseUrl: "https://ollama.com/v1" },
      { provider: "ollama", baseUrl: "https://api.ollama.com/v1" },
      { provider: "ollama", baseUrl: "https://remote.example.test/v1" },
      { provider: "ollama", baseUrl: "http://0.0.0.0:11434/v1" },
      { provider: "ollama", model: "qwen3-coder:480b-cloud" },
      { provider: "ollama", model: "glm-4.6:cloud" },
      { provider: "ollama", model: "deepseek:cloud-preview" },
      { provider: "ollama", model: "gpt-oss-cloud" },
      { provider: "ollama", model: "ollama.com/library/qwen3:8b" },
      {
        provider: "custom",
        baseUrl: "https://ollama.com/v1",
        model: "qwen3:8b",
      },
      {
        provider: "custom",
        baseUrl: "https://api.ollama.com/v1",
        model: "qwen3:8b",
      },
    ]) {
      await expectAskError(ask.configure(bad), "INVALID_INPUT");
    }

    // Local loopback Ollama with local models succeeds.
    const local = await ask.configure({
      provider: "ollama",
      baseUrl: "http://127.0.0.1:11435/v1",
      model: "my-cloud-helper:8b",
    });
    expect(local.baseUrl).toBe("http://127.0.0.1:11435/v1");
    expect(local.model).toBe("my-cloud-helper:8b");
  });

  it("rejects insecure URLs, credentials, queries, fragments, and mismatched preset URLs", async () => {
    const ask = createAsk({
      store: storeDir,
      configPath,
      libraryPrompt: "Components: Stack",
    });

    for (const bad of [
      { provider: "unknown" },
      { provider: "custom" },
      { provider: "custom", baseUrl: "https://example.test/v1" },
      { provider: "custom", model: "m" },
      {
        provider: "custom",
        baseUrl: "http://example.test/v1",
        model: "m",
      },
      {
        provider: "custom",
        baseUrl: "http://0.0.0.0:8080/v1",
        model: "m",
      },
      {
        provider: "custom",
        baseUrl: "https://user:pass@example.test/v1",
        model: "m",
      },
      {
        provider: "custom",
        baseUrl: "https://token@example.test/v1",
        model: "m",
      },
      {
        provider: "custom",
        baseUrl: "https://example.test/v1?key=1",
        model: "m",
      },
      {
        provider: "custom",
        baseUrl: "https://example.test/v1?",
        model: "m",
      },
      {
        provider: "custom",
        baseUrl: "https://example.test/v1#frag",
        model: "m",
      },
      {
        provider: "custom",
        baseUrl: "file:///etc/passwd",
        model: "m",
      },
      {
        provider: "openai",
        baseUrl: "https://evil.example.test/v1",
      },
      {
        provider: "openui",
        baseUrl: "https://evil.example.test/v1",
      },
      {
        provider: "ollama",
        model: "qwen3:8b\nInjected",
      },
      {
        provider: "openai",
        apiKey: "line1\r\nAuthorization: evil",
      },
      {
        provider: "ollama",
        extraField: true,
      },
    ]) {
      await expectAskError(ask.configure(bad), "INVALID_INPUT");
    }
  });

  it("computes platform user config paths outside ~/Memoir", () => {
    const win = defaultAskConfigPath(
      { LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local" },
      "C:\\Users\\demo",
      "win32",
    );
    expect(win.toLowerCase()).toContain("appdata");
    expect(win.toLowerCase()).not.toContain("\\memoir\\projects");
    expect(win.toLowerCase().endsWith("ask.json")).toBe(true);

    const mac = defaultAskConfigPath({}, "/Users/demo", "darwin");
    expect(mac).toBe(
      path.join(
        "/Users/demo",
        "Library",
        "Application Support",
        "Memoir",
        "ask.json",
      ),
    );

    const linux = defaultAskConfigPath(
      { XDG_CONFIG_HOME: "/home/demo/.xdg" },
      "/home/demo",
      "linux",
    );
    expect(linux).toBe(path.join("/home/demo/.xdg", "memoir", "ask.json"));
  });

  it("rejects config paths overlapping store or ~/Memoir", async () => {
    const insideStore = createAsk({
      store: storeDir,
      configPath: path.join(storeDir, "ask.json"),
      libraryPrompt: "x",
    });
    await expectAskError(insideStore.settings(), "INVALID_INPUT");
    await expectAskError(
      insideStore.configure({ provider: "ollama" }),
      "INVALID_INPUT",
    );

    const nestedInStore = createAsk({
      store: storeDir,
      configPath: path.join(storeDir, "projects", "ask.json"),
      libraryPrompt: "x",
    });
    await expectAskError(
      nestedInStore.configure({ provider: "ollama" }),
      "INVALID_INPUT",
    );

    const insideDefaultMemoir = createAsk({
      store: storeDir,
      configPath: path.join(os.homedir(), "Memoir", "ask.json"),
      libraryPrompt: "x",
    });
    await expectAskError(insideDefaultMemoir.settings(), "INVALID_INPUT");
    await expectAskError(
      insideDefaultMemoir.configure({ provider: "ollama" }),
      "INVALID_INPUT",
    );
  });

  it("rejects linked config directories (junction/symlink) and hard-linked config files", async () => {
    // Directory link (NTFS junction on Windows, symlink on POSIX) — works unprivileged.
    const realTarget = path.join(tempRoot, "real-target");
    const linkedDir = path.join(tempRoot, "linked-cfg");
    await fs.mkdir(realTarget, { recursive: true });
    await fs.symlink(
      realTarget,
      linkedDir,
      process.platform === "win32" ? "junction" : "dir",
    );

    const viaLinkedDir = createAsk({
      store: storeDir,
      configPath: path.join(linkedDir, "ask.json"),
      libraryPrompt: "x",
    });
    await expectAskError(viaLinkedDir.settings(), "INVALID_INPUT");
    await expectAskError(
      viaLinkedDir.configure({ provider: "ollama" }),
      "INVALID_INPUT",
    );

    // Nested path under a linked directory is also rejected.
    const subInsideTarget = path.join(realTarget, "nested");
    await fs.mkdir(subInsideTarget, { recursive: true });
    const viaNestedLinked = createAsk({
      store: storeDir,
      configPath: path.join(linkedDir, "nested", "ask.json"),
      libraryPrompt: "x",
    });
    await expectAskError(viaNestedLinked.settings(), "INVALID_INPUT");

    // Hard-linked config file is rejected on both read and write.
    const ask = createAsk({
      store: storeDir,
      configPath,
      libraryPrompt: "x",
    });
    await ask.configure({ provider: "ollama" });
    const hardLinkAlias = path.join(configDir, "alias.json");
    await fs.link(configPath, hardLinkAlias);
    await expectAskError(ask.settings(), "INVALID_INPUT");
    await expectAskError(
      ask.configure({ provider: "openui" }),
      "INVALID_INPUT",
    );
  });

  it("writes config atomically without temp leftovers, sets private mode on POSIX, and logs nothing", async () => {
    const lines: string[] = [];
    const spies = [
      vi
        .spyOn(console, "log")
        .mockImplementation((...a) => void lines.push(a.join(" "))),
      vi
        .spyOn(console, "error")
        .mockImplementation((...a) => void lines.push(a.join(" "))),
      vi
        .spyOn(console, "warn")
        .mockImplementation((...a) => void lines.push(a.join(" "))),
    ];
    const secret = syntheticKey("atomic");
    try {
      const ask = createAsk({
        store: storeDir,
        configPath,
        libraryPrompt: "x",
      });
      await ask.configure({ provider: "openai", apiKey: secret });
      await ask.settings();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }

    const entries = await fs.readdir(configDir);
    expect(entries).toEqual(["ask.json"]);
    expect(lines.join("\n")).toBe("");

    if (process.platform !== "win32") {
      const fileStat = await fs.stat(configPath);
      const dirStat = await fs.stat(configDir);
      expect(fileStat.mode & 0o777).toBe(0o600);
      expect(dirStat.mode & 0o777).toBe(0o700);
    }
  });

  it("fails closed on malformed config on read, while allowing configure to recover", async () => {
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(configPath, "{not valid json", "utf8");
    const ask = createAsk({
      store: storeDir,
      configPath,
      libraryPrompt: "x",
    });

    await expectAskError(ask.settings(), "INVALID_INPUT");
    const recovered = await ask.configure({ provider: "openui" });
    expect(recovered.provider).toBe("openui");
    expect((await ask.settings()).provider).toBe("openui");
  });
});
