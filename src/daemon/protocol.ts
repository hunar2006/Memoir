import crypto from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isValidClientIdentity } from "../tools/identity.js";

export const DAEMON_DIR_NAME = ".daemon";
export const DAEMON_ENDPOINT_FILE = "endpoint.json";
export const DAEMON_LOCK_DB_NAME = "daemon.sqlite";

export const MAX_ENDPOINT_BYTES = 4096;
export const MAX_PREAUTH_FRAME_BYTES = 4096;
export const MAX_RPC_FRAME_BYTES = 16 * 1024 * 1024;
export const PREAUTH_TIMEOUT_MS = 2_000;
export const MAX_DAEMON_CONNECTIONS = 64;

const TOKEN_HEX_PATTERN = /^[0-9a-f]{64}$/;
const NONCE_HEX_PATTERN = /^[0-9a-f]{32,64}$/;
const MAC_HEX_PATTERN = /^[0-9a-f]{64}$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

export interface DaemonEndpoint {
  readonly endpoint: string;
  readonly token: string;
  readonly version: string;
  readonly safetyRulesVersion: string;
  readonly startedAt: string;
}

export interface ClientHelloMessage {
  readonly type: "hello";
  readonly clientNonce: string;
  readonly version: string;
  readonly safetyRulesVersion: string;
  readonly client: string;
  readonly projectDirs: readonly string[];
}

export interface ServerChallengeMessage {
  readonly type: "challenge";
  readonly serverNonce: string;
  readonly serverMac: string;
}

export interface ClientAuthMessage {
  readonly type: "auth";
  readonly clientMac: string;
}

export interface ServerReadyMessage {
  readonly type: "ready";
}

export interface DaemonRpcRequest {
  readonly id: number | string;
  readonly method: "tool.call" | "daemon.ping" | "daemon.status" | "daemon.shutdown";
  readonly params?: Record<string, unknown>;
}

export interface DaemonRpcResponse {
  readonly id: number | string;
  readonly result?: unknown;
  readonly stderr?: readonly string[];
  readonly error?: { readonly code: string; readonly message: string };
}

export function storeHash16(realStorePath: string): string {
  return crypto
    .createHash("sha256")
    .update(realStorePath, "utf8")
    .digest("hex")
    .slice(0, 16);
}

export function daemonDirPath(realStorePath: string): string {
  return path.join(realStorePath, DAEMON_DIR_NAME);
}

export function endpointFilePath(realStorePath: string): string {
  return path.join(realStorePath, DAEMON_DIR_NAME, DAEMON_ENDPOINT_FILE);
}

/**
 * Generates an unpredictable per-instance IPC endpoint path.
 * Windows: `\\.\pipe\memoir-<storeHash16>-<128-bit random hex>` (blocks pipe squatting).
 * POSIX: `<store>/.daemon/sock-<random>` inside a 0700 dir, falling back to
 * `os.tmpdir()/memoir-d-<uid>/<storeHash16>/s-<random>` if sun_path > 96 bytes.
 */
export function buildRandomEndpoint(
  realStorePath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const hash = storeHash16(realStorePath);
  const rand = crypto.randomBytes(16).toString("hex");
  if (platform === "win32") {
    return `\\\\.\\pipe\\memoir-${hash}-${rand}`;
  }
  const preferred = path.join(daemonDirPath(realStorePath), `sock-${rand.slice(0, 16)}`);
  if (Buffer.byteLength(preferred, "utf8") <= 96) {
    return preferred;
  }
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "u";
  return path.join(os.tmpdir(), `memoir-d-${uid}`, hash, `s-${rand.slice(0, 12)}`);
}

/**
 * Strictly validates an endpoint string read from `endpoint.json` BEFORE dialing.
 * Blocks UNC paths (`\\host\pipe\...` NTLM leaks) and cross-store redirection.
 */
export function isValidEndpointForStore(
  endpoint: string,
  realStorePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const hash = storeHash16(realStorePath);
  if (platform === "win32") {
    const pattern = new RegExp(
      `^\\\\\\\\\\.\\\\pipe\\\\memoir-${hash}-[0-9a-f]{32}$`,
    );
    return pattern.test(endpoint);
  }
  if (endpoint.includes("\0") || Buffer.byteLength(endpoint, "utf8") > 104) {
    return false;
  }
  const preferredDir = daemonDirPath(realStorePath);
  const resolved = path.resolve(endpoint);
  if (
    path.dirname(resolved) === preferredDir &&
    /^sock-[0-9a-f]{16}$/.test(path.basename(resolved))
  ) {
    return true;
  }
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "u";
  const fallbackDir = path.resolve(os.tmpdir(), `memoir-d-${uid}`, hash);
  return (
    path.dirname(resolved) === fallbackDir &&
    /^s-[0-9a-f]{12}$/.test(path.basename(resolved))
  );
}

export function computeServerMac(
  tokenHex: string,
  clientNonce: string,
  serverNonce: string,
  version: string,
  safetyRulesVersion: string,
): string {
  return crypto
    .createHmac("sha256", Buffer.from(tokenHex, "hex"))
    .update(
      `server:${clientNonce}:${serverNonce}:${version}:${safetyRulesVersion}`,
      "utf8",
    )
    .digest("hex");
}

export function computeClientMac(
  tokenHex: string,
  serverNonce: string,
  clientNonce: string,
  client: string,
  projectDirs: readonly string[] = [],
): string {
  return crypto
    .createHmac("sha256", Buffer.from(tokenHex, "hex"))
    .update(
      `client:${serverNonce}:${clientNonce}:${client}:${JSON.stringify(projectDirs)}`,
      "utf8",
    )
    .digest("hex");
}

export function timingSafeHexEqual(a: string, b: string): boolean {
  if (!MAC_HEX_PATTERN.test(a) || !MAC_HEX_PATTERN.test(b)) return false;
  const bufA = Buffer.from(a, "hex");
  const bufB = Buffer.from(b, "hex");
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

export function isValidNonce(value: unknown): value is string {
  return typeof value === "string" && NONCE_HEX_PATTERN.test(value);
}

export function isValidDaemonClientId(value: unknown): value is string {
  return isValidClientIdentity(value);
}

/**
 * Reads and strictly validates `<store>/.daemon/endpoint.json` using the
 * hardened loader pattern: `lstat`, `O_NOFOLLOW`, regular file, direct child
 * of `.daemon/`, 4 KiB cap, POSIX ownership/mode/nlink checks, and strict schema.
 */
export async function readHardenedEndpoint(
  storePath: string,
  platform: NodeJS.Platform = process.platform,
): Promise<DaemonEndpoint | null> {
  let realStore: string;
  try {
    realStore = await fs.realpath(storePath);
  } catch {
    return null;
  }
  const dir = daemonDirPath(realStore);
  const file = endpointFilePath(realStore);

  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    const dirStat = await fs.lstat(dir, { bigint: true });
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
    const realDir = await fs.realpath(dir);
    if (path.dirname(realDir) !== realStore) return null;

    const before = await fs.lstat(file, { bigint: true });
    if (before.isSymbolicLink() || !before.isFile()) return null;
    if (before.size > BigInt(MAX_ENDPOINT_BYTES)) return null;

    const openFlags =
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    handle = await fs.open(file, openFlags);
    const opened = await handle.stat({ bigint: true });
    if (
      !opened.isFile() ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      opened.size > BigInt(MAX_ENDPOINT_BYTES)
    ) {
      return null;
    }

    if (platform !== "win32") {
      if (
        typeof process.getuid === "function" &&
        Number(opened.uid) !== process.getuid()
      ) {
        return null;
      }
      if ((Number(opened.mode) & 0o077) !== 0) return null;
      if (opened.nlink !== 1n) return null;
    }

    const raw = await handle.readFile("utf8");
    if (Buffer.byteLength(raw, "utf8") > MAX_ENDPOINT_BYTES) return null;

    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (
      typeof obj.endpoint !== "string" ||
      typeof obj.token !== "string" ||
      typeof obj.version !== "string" ||
      typeof obj.safetyRulesVersion !== "string" ||
      typeof obj.startedAt !== "string"
    ) {
      return null;
    }
    if (
      !TOKEN_HEX_PATTERN.test(obj.token) ||
      !SHA256_HEX_PATTERN.test(obj.safetyRulesVersion) ||
      !isValidEndpointForStore(obj.endpoint, realStore, platform)
    ) {
      return null;
    }
    return {
      endpoint: obj.endpoint,
      token: obj.token,
      version: obj.version,
      safetyRulesVersion: obj.safetyRulesVersion,
      startedAt: obj.startedAt,
    };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export async function writeHardenedEndpoint(
  realStorePath: string,
  endpoint: DaemonEndpoint,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  const canonicalStore = await fs.realpath(realStorePath);
  const dir = daemonDirPath(canonicalStore);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const dirStat = await fs.lstat(dir, { bigint: true });
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error("Refusing to write daemon endpoint into non-directory or symlink");
  }
  const realDir = await fs.realpath(dir);
  if (path.dirname(realDir) !== canonicalStore) {
    throw new Error("Refusing to write daemon endpoint outside store directory");
  }
  if (platform !== "win32") {
    await fs.chmod(realDir, 0o700).catch(() => {});
  }
  const target = endpointFilePath(canonicalStore);
  const tmp = path.join(realDir, `.endpoint.${process.pid}.${crypto.randomUUID()}.tmp`);
  const content = `${JSON.stringify(endpoint, null, 2)}\n`;
  await fs.writeFile(tmp, content, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  try {
    await fs.rename(tmp, target);
  } catch (error) {
    await fs.unlink(tmp).catch(() => {});
    throw error;
  }
}
