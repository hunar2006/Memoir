import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import fsSync, { constants } from "node:fs";
import fs from "node:fs/promises";
import type { BackgroundGitCommitter } from "../git/background.js";
import type { StoreGit } from "../git/client.js";
import {
  openIndex,
  startIndex,
  type MemoryIndex,
} from "../index/memory-index.js";
import { indexDir, indexFilePath } from "../index/paths.js";
import { PermissionsLoader } from "../permissions/loader.js";
import { resolveClientPermission } from "../permissions/policy.js";
import type { ClientPermission, ReadScope } from "../permissions/types.js";
import {
  PACKAGE_SAFETY_CONFIG,
  type SaveSafetyConfig,
} from "../safety/config.js";
import { drainWriteLock, withWriteLock, type WriteLock } from "../store/lock.js";
import { errorCode, storeUnavailable, ToolError } from "./errors.js";

const LIST_CURSOR_MAC_VERSION = 1;
const LIST_CURSOR_NONCE_BYTES = 16;
const LIST_CURSOR_MAC_BYTES = 32;
const MAX_LIST_CURSOR_PAYLOAD_LENGTH = 256;
const MAX_LIST_CURSOR_LENGTH = 512;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

export interface ListCursorBinding {
  readonly client: string;
  readonly scope: ReadScope;
  readonly project: string | null;
  readonly tags: readonly string[] | null;
  readonly writer: string | null;
  readonly status: "active" | "flagged" | null;
}

function serializeListCursorBinding(
  binding: ListCursorBinding,
  nonce: string,
  payload: string,
): string {
  const scope =
    binding.scope.kind === "projects"
      ? { kind: "projects", projects: [...binding.scope.projects].sort() }
      : { kind: binding.scope.kind };
  const tags =
    binding.tags && binding.tags.length > 0
      ? [...new Set(binding.tags)].sort()
      : null;
  return JSON.stringify({
    v: LIST_CURSOR_MAC_VERSION,
    nonce,
    client: binding.client,
    scope,
    filters: {
      project: binding.project,
      tags,
      writer: binding.writer,
      status: binding.status,
    },
    payload,
  });
}

function decodeCanonicalBase64Url(
  value: string,
  expectedBytes: number,
): Buffer | null {
  if (!BASE64URL_PATTERN.test(value)) return null;
  const decoded = Buffer.from(value, "base64url");
  if (
    decoded.byteLength !== expectedBytes ||
    decoded.toString("base64url") !== value
  ) {
    return null;
  }
  return decoded;
}

export async function assertStoreAvailable(storePath: string): Promise<void> {
  try {
    if (!fsSync.statSync(storePath).isDirectory())
      throw new ToolError("STORE_UNAVAILABLE");
  } catch {
    throw new ToolError("STORE_UNAVAILABLE");
  }
}

async function classifyIndexFailure(
  storePath: string,
  error: unknown,
): Promise<never> {
  if (errorCode(error) !== "INDEX_FAILED") throw error;

  // The index wraps filesystem errors. Recheck access without creating anything.
  await assertStoreAvailable(storePath);
  const database = indexFilePath(storePath);
  for (const target of [storePath, indexDir(storePath), database]) {
    try {
      if (process.platform === "win32") {
        // W_OK ignores Windows ACLs. An existing-path open checks them.
        const handle = await fs.open(target, "r+");
        await handle.close();
      } else {
        const mode = target === database ? constants.R_OK : constants.X_OK;
        await fs.access(target, constants.W_OK | mode);
      }
    } catch (accessError) {
      const code = errorCode(accessError);
      if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
        throw new ToolError("STORE_UNAVAILABLE");
      }
    }
  }
  throw error;
}

function indexIdentity(storePath: string): string | null {
  try {
    const { dev, ino } = fsSync.lstatSync(indexFilePath(storePath), {
      bigint: true,
    });
    return `${dev}:${ino}`;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw new ToolError("INDEX_FAILED");
  }
}

export interface ToolContextOptions {
  /** Override `MEMOIR_BACKGROUND_GIT` for this context (D-93). */
  readonly backgroundGit?: boolean;
}

export class ToolContext {
  private index: MemoryIndex | null = null;
  private identity: string | null = null;
  private pending: Promise<unknown> = Promise.resolve();
  private stopped = false;
  private readonly cursorKey: Buffer = randomBytes(32);
  private readonly backgroundGitOverride: boolean | undefined;
  private gitInstance: StoreGit | undefined;
  private gitJournalInstance: BackgroundGitCommitter | undefined;
  readonly ensuredDirs = new Set<string>();
  readonly storePath: string;
  readonly safety: SaveSafetyConfig;
  readonly permissions: PermissionsLoader;

  constructor(
    storePath: string,
    safety: SaveSafetyConfig = PACKAGE_SAFETY_CONFIG,
    git?: StoreGit,
    options?: ToolContextOptions,
  ) {
    this.storePath = storePath;
    this.safety = safety;
    this.gitInstance = git;
    this.backgroundGitOverride = options?.backgroundGit;
    this.permissions = new PermissionsLoader(storePath);
  }

  get backgroundGitEnabled(): boolean {
    if (this.backgroundGitOverride !== undefined) {
      return this.backgroundGitOverride;
    }
    return process.env.MEMOIR_BACKGROUND_GIT === "1";
  }

  async getGit(): Promise<StoreGit> {
    if (!this.gitInstance) {
      const { createStoreGit } = await import("../git/client.js");
      this.gitInstance = createStoreGit();
    }
    return this.gitInstance;
  }

  async getGitJournal(): Promise<BackgroundGitCommitter> {
    if (!this.gitJournalInstance) {
      const { BackgroundGitCommitter } = await import("../git/background.js");
      this.gitJournalInstance = new BackgroundGitCommitter(this.storePath);
    }
    return this.gitJournalInstance;
  }

  async loadClientPermission(
    client: string,
    onDiagnostic?: (line: string) => void,
  ): Promise<ClientPermission> {
    const loaded = await this.permissions.load(
      onDiagnostic ? { logger: onDiagnostic } : undefined,
    );
    if (!loaded.ok) throw new ToolError("PERMISSION_DENIED");
    return resolveClientPermission(loaded.policy, client);
  }

  wrapListCursor(binding: ListCursorBinding, payload: string): string {
    const nonce = randomBytes(LIST_CURSOR_NONCE_BYTES).toString("base64url");
    const mac = createHmac("sha256", this.cursorKey)
      .update(serializeListCursorBinding(binding, nonce, payload), "utf8")
      .digest()
      .toString("base64url");
    return `${payload}.${nonce}.${mac}`;
  }

  unwrapListCursor(binding: ListCursorBinding, cursor: string): string {
    if (cursor.length === 0 || cursor.length > MAX_LIST_CURSOR_LENGTH) {
      throw new ToolError("INVALID_INPUT");
    }
    const parts = cursor.split(".");
    if (parts.length !== 3) {
      throw new ToolError("INVALID_INPUT");
    }
    const [payload, nonce, mac] = parts as [string, string, string];
    if (
      payload.length === 0 ||
      payload.length > MAX_LIST_CURSOR_PAYLOAD_LENGTH ||
      !BASE64URL_PATTERN.test(payload)
    ) {
      throw new ToolError("INVALID_INPUT");
    }
    if (decodeCanonicalBase64Url(nonce, LIST_CURSOR_NONCE_BYTES) === null) {
      throw new ToolError("INVALID_INPUT");
    }
    const actualMac = decodeCanonicalBase64Url(mac, LIST_CURSOR_MAC_BYTES);
    if (actualMac === null) {
      throw new ToolError("INVALID_INPUT");
    }
    const expectedMac = createHmac("sha256", this.cursorKey)
      .update(serializeListCursorBinding(binding, nonce, payload), "utf8")
      .digest();
    if (
      actualMac.byteLength !== expectedMac.byteLength ||
      !timingSafeEqual(actualMac, expectedMac)
    ) {
      throw new ToolError("INVALID_INPUT");
    }
    return payload;
  }

  async start(): Promise<void> {
    try {
      await assertStoreAvailable(this.storePath);
      const git = await this.getGit();
      await git.probe().catch(() => {});
      await withWriteLock(this.storePath, (lock) =>
        this.writableIndex(lock, true),
      );
    } catch (error) {
      this.invalidateIndex();
      const unavailable =
        errorCode(error) === "STORE_UNAVAILABLE" || storeUnavailable(error);
      process.stderr.write(
        `[memoir] ${unavailable ? "STORE_UNAVAILABLE" : "INDEX_FAILED"}\n`,
      );
    }
  }

  run<T>(operation: () => Promise<T>): Promise<T> {
    // Serialize operations sharing the same SQLite handle, including across awaits.
    const result = this.pending.then(() => {
      if (this.stopped) throw new ToolError("INTERNAL");
      return operation();
    });
    this.pending = result.catch(() => {});
    return result;
  }

  async close(): Promise<void> {
    this.stopped = true;
    await this.pending;
    if (this.gitJournalInstance) {
      await this.gitJournalInstance.close();
      this.gitJournalInstance = undefined;
    }
    this.invalidateIndex();
    await drainWriteLock(this.storePath).catch(() => {});
  }

  invalidateIndex(): void {
    this.index?.close();
    this.index = null;
    this.identity = null;
  }

  private currentIndex(current: string | null): MemoryIndex | null {
    if (
      current !== null &&
      current === this.identity &&
      this.index &&
      !this.index.isClosed
    ) {
      return this.index;
    }
    this.invalidateIndex();
    return null;
  }

  private async openForWrite(
    lock: WriteLock,
    forceSync = false,
  ): Promise<MemoryIndex> {
    this.invalidateIndex();
    await lock.assertHeld();
    if (!forceSync) {
      const fast = await openIndex(this.storePath, {
        mode: "readwrite",
        verify: process.env.MEMOIR_VERIFY_FULL === "1" ? "full" : "deferred",
        safety: this.safety,
      }).catch(() => null);
      if (fast !== null) {
        this.index = fast;
        this.identity = indexIdentity(this.storePath);
        return fast;
      }
    }
    const git = await this.getGit();
    const { index, stats } = await startIndex(this.storePath, {
      safety: this.safety,
      assertWriteLock: () => lock.assertHeld(),
      git,
    });
    this.index = index;
    this.identity = indexIdentity(this.storePath);
    process.stderr.write(
      `[memoir] indexed=${stats.indexed} skipped=${stats.skipped}\n`,
    );
    return index;
  }

  async writableIndex(
    lock: WriteLock,
    forceSync = false,
  ): Promise<MemoryIndex> {
    try {
      if (!forceSync && this.index && !this.index.isReadOnly) {
        const index = this.currentIndex(indexIdentity(this.storePath));
        if (index) return index;
      }
      return await this.openForWrite(lock, forceSync);
    } catch (error) {
      return classifyIndexFailure(this.storePath, error);
    }
  }

  private async readIndex(): Promise<MemoryIndex> {
    try {
      const before = indexIdentity(this.storePath);
      const current = this.currentIndex(before);
      if (current) return current;
      if (before === null) throw new ToolError("INDEX_FAILED");
      const index = await openIndex(this.storePath, {
        mode: "readonly",
        verify: process.env.MEMOIR_VERIFY_FULL === "1" ? "full" : "deferred",
        safety: this.safety,
      });
      this.index = index;
      this.identity = indexIdentity(this.storePath);
      if (this.identity === null || this.identity !== before) {
        this.invalidateIndex();
        throw new ToolError("INDEX_FAILED");
      }
      return index;
    } catch (error) {
      return classifyIndexFailure(this.storePath, error);
    }
  }

  async read<T>(read: (index: MemoryIndex) => T): Promise<T> {
    try {
      return read(await this.readIndex());
    } catch (error) {
      this.invalidateIndexOnFailure(error);
      if (errorCode(error) !== "INDEX_CLOSED") throw error;
      try {
        return read(await this.readIndex());
      } catch (retryError) {
        this.invalidateIndexOnFailure(retryError);
        if (errorCode(retryError) === "STORE_UNAVAILABLE") throw retryError;
        throw new ToolError("INTERNAL");
      }
    }
  }

  private invalidateIndexOnFailure(error: unknown): void {
    const code = errorCode(error);
    if (
      code === "INDEX_CLOSED" ||
      code === "INDEX_FAILED" ||
      code === "STORE_UNAVAILABLE"
    )
      this.invalidateIndex();
  }
}
