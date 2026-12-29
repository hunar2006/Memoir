import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { parseSearchQuery } from "../../index/query.js";
import { installed } from "./bundle.js";

export type Match = { id: string; passage: string };
export type Request = {
  token: number;
  question: string;
  projects: string[];
  exclude: string[];
};

// Constructing the service does no I/O. Only an eligible Home request starts
// a worker, and no model code is imported on the UI event loop.
export class RelatedService {
  private worker?: Worker;
  private stopping?: Promise<void>;
  private cleanup?: Promise<void>;
  private idle?: NodeJS.Timeout;
  private generation = 0;
  private serial = 0;
  private readonly pending = new Map<number, (matches: Match[]) => void>();
  private readonly storeRoot: string;

  constructor(storeRoot: string) {
    this.storeRoot = storeRoot;
  }

  private clear(worker: Worker) {
    if (this.worker !== worker) return;
    clearTimeout(this.idle);
    this.worker = undefined;
    for (const finish of this.pending.values()) finish([]);
    this.pending.clear();
  }

  private start() {
    // Termination can skip a worker's finally block during WASM startup.
    const staging = mkdtempSync(path.join(os.tmpdir(), "memoir-ort-"));
    const cleanup = () =>
      rm(staging, { recursive: true, force: true, maxRetries: 3 }).catch(
        () => {},
      );
    let worker: Worker;
    try {
      worker = new Worker(new URL("./worker.js", import.meta.url), {
        workerData: { store: this.storeRoot, staging },
        stdout: true,
        stderr: true,
        execArgv: [],
      });
    } catch (error) {
      void cleanup();
      throw error;
    }
    worker.stdout.resume();
    worker.stderr.resume();
    worker.on("error", () => this.clear(worker));
    this.cleanup = new Promise<void>((resolve) =>
      worker.once("exit", () => {
        this.clear(worker);
        void cleanup().then(resolve);
      }),
    );
    worker.on(
      "message",
      ({ token, matches }: { token: number; matches: Match[] }) => {
        if (this.worker !== worker) return;
        this.pending.get(token)?.(matches);
        this.pending.delete(token);
        if (!this.pending.size) {
          worker.unref();
          this.idle = setTimeout(() => {
            void this.retire().catch(() => {});
          }, 120_000).unref();
        }
      },
    );
    worker.unref();
    this.worker = worker;
    return worker;
  }

  async find(
    question: string,
    projects: string[],
    exclude: string[],
  ): Promise<Match[]> {
    try {
      // A lookup arriving during idle teardown waits for cleanup. An
      // explicit stop (removal or UI close) cancels any such waiters.
      const generation = this.generation;
      if (this.stopping) await this.stopping;
      if (
        generation !== this.generation ||
        !question.trim() ||
        !installed(this.storeRoot) ||
        parseSearchQuery(question).operators.length ||
        this.pending.size >= 8
      )
        return [];
      const worker = this.worker ?? this.start();
      const token = ++this.serial;
      worker.postMessage({
        token,
        question,
        projects,
        exclude,
      } satisfies Request);
      clearTimeout(this.idle);
      worker.ref();
      return new Promise((resolve) => this.pending.set(token, resolve));
    } catch {
      return [];
    }
  }

  stop(): Promise<void> {
    this.generation++;
    return this.retire();
  }

  private async retire(): Promise<void> {
    if (this.stopping) return this.stopping;
    const worker = this.worker;
    if (!worker) return this.cleanup;
    const cleanup = this.cleanup;
    this.clear(worker);
    this.stopping = worker
      .terminate()
      .then(() => cleanup)
      .finally(() => {
        this.stopping = undefined;
      });
    return this.stopping;
  }
}
