import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getOsCode, sameFileIdentity } from "../../index/scan.js";
import {
  ASK_PROVIDERS,
  AskError,
  type AskProvider,
  type PublicSettings,
} from "./types.js";

export interface ProviderPreset {
  readonly baseUrl: string;
  readonly model: string;
}

export const PROVIDER_DEFAULTS: Readonly<
  Record<Exclude<AskProvider, "custom">, ProviderPreset>
> = {
  ollama: {
    baseUrl: "http://127.0.0.1:11434/v1",
    model: "qwen3:8b",
  },
  openui: {
    baseUrl: "https://api.thesys.dev/v1",
    model: "google/gemini-3.5-flash-free",
  },
  openrouter: {
    baseUrl: "https://openrouter.ai/api/v1",
    model: "google/gemini-2.5-flash",
  },
  openai: {
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4.1-mini",
  },
};

export interface EffectiveAskConfig {
  readonly provider: AskProvider;
  readonly model: string;
  readonly baseUrl: string;
  readonly apiKey: string | null;
  readonly nonce: string;
  readonly revision: string;
}

interface StoredAskFile {
  readonly version: 1;
  readonly provider: AskProvider;
  readonly model: string;
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly nonce: string;
}

const MAX_CONFIG_BYTES = 32 * 1024;
const MAX_URL_LENGTH = 2048;
const MAX_MODEL_LENGTH = 200;
const MAX_API_KEY_LENGTH = 4096;
const IPV4_LOOPBACK = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u;
const OLLAMA_CLOUD_HOST = /(?:^|\.)ollama\.(?:com|ai)$/iu;
const ALLOWED_CONFIGURE_KEYS = new Set([
  "provider",
  "model",
  "baseUrl",
  "apiKey",
]);
const DARWIN_SYSTEM_LINKS = new Set(["/tmp", "/var", "/etc"]);
const OPEN_READ_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
const OPEN_WRITE_TMP_FLAGS =
  fsConstants.O_WRONLY |
  fsConstants.O_CREAT |
  fsConstants.O_EXCL |
  (fsConstants.O_NOFOLLOW ?? 0);

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isOllamaCloudModel(model: string): boolean {
  const lower = model.toLowerCase();
  if (/(?:^|\/)ollama\.(?:com|ai)(?:\/|$)/u.test(lower)) return true;
  const colon = lower.lastIndexOf(":");
  if (colon !== -1) {
    const tag = lower.slice(colon + 1);
    if (tag === "cloud" || tag.endsWith("-cloud") || tag.startsWith("cloud-")) {
      return true;
    }
  }
  const namePart = colon === -1 ? lower : lower.slice(0, colon);
  return namePart === "cloud" || namePart.endsWith("-cloud");
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isAskProvider(value: unknown): value is AskProvider {
  return (
    typeof value === "string" &&
    (ASK_PROVIDERS as readonly string[]).includes(value)
  );
}

export function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === "localhost" ||
    lower === "[::1]" ||
    lower === "::1" ||
    IPV4_LOOPBACK.test(lower)
  );
}

function isOllamaCloudHost(hostname: string): boolean {
  const bare = hostname.toLowerCase().replace(/\.$/u, "");
  return OLLAMA_CLOUD_HOST.test(bare);
}

export function validateBaseUrl(provider: AskProvider, raw: string): string {
  if (typeof raw !== "string") {
    throw new AskError("INVALID_INPUT", "baseUrl must be a string.");
  }
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_URL_LENGTH ||
    hasControlChar(trimmed) ||
    /\s/u.test(trimmed)
  ) {
    throw new AskError("INVALID_INPUT", "Invalid provider baseUrl.");
  }
  if (trimmed.includes("?") || trimmed.includes("#")) {
    throw new AskError(
      "INVALID_INPUT",
      "Provider baseUrl must not include a query string or fragment.",
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AskError("INVALID_INPUT", "Invalid provider baseUrl.");
  }

  if (parsed.username !== "" || parsed.password !== "") {
    throw new AskError(
      "INVALID_INPUT",
      "Provider baseUrl must not include credentials.",
    );
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new AskError(
      "INVALID_INPUT",
      "Provider baseUrl must not include a query string or fragment.",
    );
  }

  const loopback = isLoopbackHost(parsed.hostname);
  if (parsed.protocol === "http:") {
    if (!loopback) {
      throw new AskError(
        "INVALID_INPUT",
        "HTTP endpoints are only allowed on loopback addresses.",
      );
    }
  } else if (parsed.protocol !== "https:") {
    throw new AskError(
      "INVALID_INPUT",
      "Provider baseUrl must use HTTPS (or HTTP on loopback).",
    );
  }

  if (isOllamaCloudHost(parsed.hostname)) {
    throw new AskError(
      "INVALID_INPUT",
      "Forwarding to Ollama cloud is not allowed.",
    );
  }

  const cleanPath = parsed.pathname.replace(/\/+$/u, "");
  const normalized = `${parsed.origin}${cleanPath}`;

  if (provider === "ollama") {
    if (!loopback) {
      throw new AskError(
        "INVALID_INPUT",
        "Ollama baseUrl must point to a local loopback address.",
      );
    }
    return normalized;
  }

  if (provider !== "custom") {
    const preset = PROVIDER_DEFAULTS[provider].baseUrl;
    if (normalized !== preset) {
      throw new AskError(
        "INVALID_INPUT",
        `Use the custom provider to set a non-default baseUrl.`,
      );
    }
    return preset;
  }

  return normalized;
}

export function validateModel(provider: AskProvider, raw: string): string {
  if (typeof raw !== "string") {
    throw new AskError("INVALID_INPUT", "model must be a string.");
  }
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_MODEL_LENGTH ||
    hasControlChar(trimmed) ||
    /\s/u.test(trimmed)
  ) {
    throw new AskError("INVALID_INPUT", "Invalid model name.");
  }
  if (provider === "ollama" && isOllamaCloudModel(trimmed)) {
    throw new AskError(
      "INVALID_INPUT",
      "Ollama cloud models are not allowed; choose a local model.",
    );
  }
  return trimmed;
}

function validateApiKey(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new AskError("INVALID_INPUT", "apiKey must be a string.");
  }
  if (raw.length > MAX_API_KEY_LENGTH || hasControlChar(raw)) {
    throw new AskError("INVALID_INPUT", "Invalid apiKey.");
  }
  const trimmed = raw.trim();
  return trimmed.length === 0 ? null : trimmed;
}

export function computeRevision(config: {
  readonly provider: AskProvider;
  readonly model: string;
  readonly baseUrl: string;
  readonly apiKey: string | null;
  readonly nonce: string;
}): string {
  const keyDigest =
    config.apiKey !== null
      ? sha256Hex(`${config.nonce}\0${config.apiKey}`)
      : "";
  return sha256Hex(
    `memoir-ask-rev-v1\0${JSON.stringify([
      config.provider,
      config.baseUrl,
      config.model,
      config.apiKey !== null,
      config.nonce,
      keyDigest,
    ])}`,
  );
}

export function sameRevision(given: string, expected: string): boolean {
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function toPublicSettings(config: EffectiveAskConfig): PublicSettings {
  return {
    provider: config.provider,
    model: config.model,
    baseUrl: config.baseUrl,
    hasKey: config.apiKey !== null,
    revision: config.revision,
  };
}

export function defaultAskConfig(nonce = "default"): EffectiveAskConfig {
  const base = {
    provider: "ollama" as const,
    model: PROVIDER_DEFAULTS.ollama.model,
    baseUrl: PROVIDER_DEFAULTS.ollama.baseUrl,
    apiKey: null,
    nonce,
  };
  return { ...base, revision: computeRevision(base) };
}

export function defaultAskConfigPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
  homeDir: string = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    const base =
      env.LOCALAPPDATA?.trim() ||
      env.APPDATA?.trim() ||
      path.join(homeDir, "AppData", "Local");
    return path.join(base, "Memoir", "ask.json");
  }
  if (platform === "darwin") {
    return path.join(
      homeDir,
      "Library",
      "Application Support",
      "Memoir",
      "ask.json",
    );
  }
  const base = env.XDG_CONFIG_HOME?.trim() || path.join(homeDir, ".config");
  return path.join(base, "memoir", "ask.json");
}

function normalizeForCompare(
  target: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const resolved = path.resolve(target);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isSameOrInside(
  candidate: string,
  root: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const c = normalizeForCompare(candidate, platform);
  const r = normalizeForCompare(root, platform);
  if (c === r) return true;
  const rel = path.relative(r, c);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function pathsOverlap(
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return isSameOrInside(a, b, platform) || isSameOrInside(b, a, platform);
}

async function forbiddenRoots(
  store: string,
  homeDir: string,
): Promise<string[]> {
  const rawRoots = [path.resolve(store), path.resolve(homeDir, "Memoir")];
  const roots = new Set<string>(rawRoots);
  for (const root of rawRoots) {
    const real = await fs.realpath(root).catch(() => null);
    if (real !== null) roots.add(real);
  }
  return [...roots];
}

function isStopAncestor(
  candidate: string,
  stops: readonly string[],
  platform: NodeJS.Platform,
): boolean {
  const norm = normalizeForCompare(candidate, platform);
  return stops.some((stop) => stop === norm);
}

async function assertNoAncestorSymlinks(
  startDir: string,
  homeDir: string,
  platform: NodeJS.Platform,
): Promise<{ nearestExistingDir: string; realNearestDir: string }> {
  const rawStops = [os.tmpdir(), homeDir];
  const stopSet = new Set<string>(
    rawStops.map((p) => normalizeForCompare(p, platform)),
  );
  for (const stop of rawStops) {
    const real = await fs.realpath(stop).catch(() => null);
    if (real !== null) stopSet.add(normalizeForCompare(real, platform));
  }
  const stopRoots = [...stopSet];
  let nearestExistingDir: string | null = null;
  let current = path.resolve(startDir);

  for (;;) {
    let stat: Awaited<ReturnType<typeof fs.lstat>> | null = null;
    try {
      stat = await fs.lstat(current);
    } catch (error) {
      if (getOsCode(error) !== "ENOENT") {
        throw new AskError(
          "INVALID_INPUT",
          "Config directory is not accessible.",
        );
      }
    }

    if (stat !== null) {
      if (nearestExistingDir === null) {
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          throw new AskError(
            "INVALID_INPUT",
            "Config directory must be a regular directory, not a link.",
          );
        }
        nearestExistingDir = current;
      } else if (
        stat.isSymbolicLink() &&
        !(platform === "darwin" && DARWIN_SYSTEM_LINKS.has(current))
      ) {
        throw new AskError(
          "INVALID_INPUT",
          "Config path must not traverse symbolic links or junctions.",
        );
      }
    }

    if (isStopAncestor(current, stopRoots, platform)) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  if (nearestExistingDir === null) {
    throw new AskError(
      "INVALID_INPUT",
      "Config directory root does not exist.",
    );
  }

  const before = await fs.lstat(nearestExistingDir, { bigint: true });
  const realNearestDir = await fs.realpath(nearestExistingDir);
  const after = await fs.lstat(realNearestDir, { bigint: true });
  if (
    before.isSymbolicLink() ||
    !before.isDirectory() ||
    !after.isDirectory() ||
    !sameFileIdentity(before, after)
  ) {
    throw new AskError(
      "INVALID_INPUT",
      "Config directory must not be a symbolic link or junction.",
    );
  }

  return { nearestExistingDir, realNearestDir };
}

export async function assertSafeConfigPath(
  configPath: string,
  store: string,
  homeDir: string = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  if (
    typeof configPath !== "string" ||
    configPath.trim() === "" ||
    configPath.includes("\0")
  ) {
    throw new AskError("INVALID_INPUT", "Invalid config path.");
  }

  const resolved = path.resolve(configPath);
  const dir = path.dirname(resolved);
  const forbidden = await forbiddenRoots(store, homeDir);

  for (const root of forbidden) {
    if (
      pathsOverlap(resolved, root, platform) ||
      pathsOverlap(dir, root, platform)
    ) {
      throw new AskError(
        "INVALID_INPUT",
        "Ask config path must stay outside the memory store and ~/Memoir.",
      );
    }
  }

  const { nearestExistingDir, realNearestDir } = await assertNoAncestorSymlinks(
    dir,
    homeDir,
    platform,
  );

  const relFromNearest = path.relative(nearestExistingDir, resolved);
  const realCandidate = path.resolve(realNearestDir, relFromNearest);
  const realCandidateDir = path.dirname(realCandidate);

  for (const root of forbidden) {
    if (
      pathsOverlap(realCandidate, root, platform) ||
      pathsOverlap(realCandidateDir, root, platform)
    ) {
      throw new AskError(
        "INVALID_INPUT",
        "Ask config path must stay outside the memory store and ~/Memoir.",
      );
    }
  }

  try {
    const fileStat = await fs.lstat(resolved, { bigint: true });
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      throw new AskError(
        "INVALID_INPUT",
        "Ask config file must be a regular file, not a link.",
      );
    }
    if (fileStat.nlink > 1n) {
      throw new AskError(
        "INVALID_INPUT",
        "Ask config file must not be a hard link.",
      );
    }
    const realFile = await fs.realpath(resolved);
    const realStat = await fs.lstat(realFile, { bigint: true });
    if (!realStat.isFile() || !sameFileIdentity(fileStat, realStat)) {
      throw new AskError(
        "INVALID_INPUT",
        "Ask config file must not be a link.",
      );
    }
    for (const root of forbidden) {
      if (pathsOverlap(realFile, root, platform)) {
        throw new AskError(
          "INVALID_INPUT",
          "Ask config file must stay outside the memory store and ~/Memoir.",
        );
      }
    }
  } catch (error) {
    if (error instanceof AskError) throw error;
    if (getOsCode(error) !== "ENOENT") {
      throw new AskError("INVALID_INPUT", "Ask config file is not accessible.");
    }
  }

  return resolved;
}

function parseStoredConfig(raw: string): EffectiveAskConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AskError("INVALID_INPUT", "Ask config file is malformed JSON.");
  }
  if (!isPlainObject(parsed) || parsed.version !== 1) {
    throw new AskError(
      "INVALID_INPUT",
      "Ask config file has an invalid format.",
    );
  }
  if (!isAskProvider(parsed.provider)) {
    throw new AskError(
      "INVALID_INPUT",
      "Ask config file has an unknown provider.",
    );
  }
  const provider = parsed.provider;
  const baseUrl = validateBaseUrl(provider, parsed.baseUrl as string);
  const model = validateModel(provider, parsed.model as string);
  const apiKey =
    parsed.apiKey === undefined
      ? null
      : (validateApiKey(parsed.apiKey) ?? null);
  const nonce =
    typeof parsed.nonce === "string" &&
    parsed.nonce.length > 0 &&
    parsed.nonce.length <= 128 &&
    !hasControlChar(parsed.nonce)
      ? parsed.nonce
      : "stored";

  const base = { provider, model, baseUrl, apiKey, nonce };
  return { ...base, revision: computeRevision(base) };
}

async function readSafeConfigText(
  configPath: string,
  store: string,
): Promise<string | null> {
  const safePath = await assertSafeConfigPath(configPath, store);
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(safePath, OPEN_READ_FLAGS);
  } catch (error) {
    if (getOsCode(error) === "ENOENT") {
      return null;
    }
    throw new AskError("INVALID_INPUT", "Failed to open Ask config file.");
  }
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || stat.nlink > 1n) {
      throw new AskError(
        "INVALID_INPUT",
        "Ask config file must be a private regular file.",
      );
    }
    if (stat.size > BigInt(MAX_CONFIG_BYTES)) {
      throw new AskError("INVALID_INPUT", "Ask config file is too large.");
    }
    return await handle.readFile("utf8");
  } finally {
    await handle.close().catch(() => {});
  }
}

export async function loadAskConfig(
  configPath: string,
  store: string,
): Promise<EffectiveAskConfig> {
  const raw = await readSafeConfigText(configPath, store);
  return raw === null ? defaultAskConfig() : parseStoredConfig(raw);
}

async function writeAskConfigAtomic(
  configPath: string,
  store: string,
  stored: StoredAskFile,
): Promise<void> {
  const safePath = await assertSafeConfigPath(configPath, store);
  const dir = path.dirname(safePath);

  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    await fs.chmod(dir, 0o700).catch(() => {});
  }

  await assertSafeConfigPath(safePath, store);

  const tmpPath = path.join(
    dir,
    `.${path.basename(safePath)}.${randomUUID()}.tmp`,
  );
  const payload = `${JSON.stringify(stored, null, 2)}\n`;
  let tmpCreated = false;
  try {
    const handle = await fs.open(tmpPath, OPEN_WRITE_TMP_FLAGS, 0o600);
    tmpCreated = true;
    try {
      if (process.platform !== "win32") {
        await handle.chmod(0o600).catch(() => {});
      }
      await handle.writeFile(payload, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }

    await assertSafeConfigPath(safePath, store);
    await fs.rename(tmpPath, safePath);
    tmpCreated = false;
  } catch (error) {
    if (tmpCreated) {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
    }
    if (error instanceof AskError) throw error;
    throw new AskError("INVALID_INPUT", "Failed to save Ask config file.");
  }
}

export async function updateAskConfig(
  configPath: string,
  store: string,
  body: Record<string, unknown>,
): Promise<EffectiveAskConfig> {
  if (!isPlainObject(body)) {
    throw new AskError("INVALID_INPUT", "Request body must be a JSON object.");
  }
  for (const key of Object.keys(body)) {
    if (!ALLOWED_CONFIGURE_KEYS.has(key) && body[key] !== undefined) {
      throw new AskError("INVALID_INPUT", `Unknown setting field "${key}".`);
    }
  }
  if (!isAskProvider(body.provider)) {
    throw new AskError("INVALID_INPUT", "Unsupported provider.");
  }

  const rawPrevious = await readSafeConfigText(configPath, store);
  let previous: EffectiveAskConfig;
  if (rawPrevious === null) {
    previous = defaultAskConfig();
  } else {
    try {
      previous = parseStoredConfig(rawPrevious);
    } catch {
      previous = defaultAskConfig();
    }
  }

  const provider = body.provider;
  const rawBaseUrl = body.baseUrl;
  const rawModel = body.model;
  const nextApiKeyInput = validateApiKey(body.apiKey);

  let baseUrl: string;
  if (rawBaseUrl !== undefined) {
    if (typeof rawBaseUrl !== "string") {
      throw new AskError("INVALID_INPUT", "baseUrl must be a string.");
    }
    if (rawBaseUrl.trim() === "" && provider !== "custom") {
      baseUrl = PROVIDER_DEFAULTS[provider].baseUrl;
    } else {
      baseUrl = validateBaseUrl(provider, rawBaseUrl);
    }
  } else if (provider === "custom") {
    if (previous.provider !== "custom") {
      throw new AskError(
        "INVALID_INPUT",
        "Custom provider requires a baseUrl.",
      );
    }
    baseUrl = validateBaseUrl("custom", previous.baseUrl);
  } else {
    baseUrl = PROVIDER_DEFAULTS[provider].baseUrl;
  }

  let model: string;
  if (rawModel !== undefined) {
    if (typeof rawModel !== "string") {
      throw new AskError("INVALID_INPUT", "model must be a string.");
    }
    if (rawModel.trim() === "" && provider !== "custom") {
      model = PROVIDER_DEFAULTS[provider].model;
    } else {
      model = validateModel(provider, rawModel);
    }
  } else if (provider === "custom") {
    if (previous.provider !== "custom") {
      throw new AskError("INVALID_INPUT", "Custom provider requires a model.");
    }
    model = validateModel("custom", previous.model);
  } else {
    model = PROVIDER_DEFAULTS[provider].model;
  }

  const endpointChanged =
    previous.provider !== provider || previous.baseUrl !== baseUrl;

  let apiKey: string | null;
  if (nextApiKeyInput !== undefined) {
    apiKey = nextApiKeyInput;
  } else if (endpointChanged) {
    apiKey = null;
  } else {
    apiKey = previous.apiKey;
  }

  const nonce = randomBytes(16).toString("hex");
  const stored: StoredAskFile = {
    version: 1,
    provider,
    model,
    baseUrl,
    ...(apiKey !== null ? { apiKey } : {}),
    nonce,
  };

  await writeAskConfigAtomic(configPath, store, stored);

  const effectiveBase = { provider, model, baseUrl, apiKey, nonce };
  return { ...effectiveBase, revision: computeRevision(effectiveBase) };
}
