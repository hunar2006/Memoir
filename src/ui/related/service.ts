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
  private serial = 0;
  private readonly pending = new Map<number, (matches: Match[]) => void>();
  private readonly storeRoot: string;

  constructor(storeRoot: string) {
    this.storeRoot = storeRoot;
  }

  private clear(worker: Worker) {
    if (this.worker !== worker) return;
    this.worker = undefined;
    for (const finish of this.pending.values()) finish([]);
    this.pending.clear();
  }

  private start() {
    const worker = new Worker(new URL("./worker.js", import.meta.url), {
      workerData: this.storeRoot,
      stdout: true,
      stderr: true,
      execArgv: [],
    });
    worker.stdout.resume();
    worker.stderr.resume();
    worker.on("error", () => this.clear(worker));
    worker.on("exit", () => this.clear(worker));
    worker.on(
      "message",
      ({ token, matches }: { token: number; matches: Match[] }) => {
        if (this.worker !== worker) return;
        this.pending.get(token)?.(matches);
        this.pending.delete(token);
        if (!this.pending.size) worker.unref();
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
      if (
        this.stopping ||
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
      worker.ref();
      return new Promise((resolve) => this.pending.set(token, resolve));
    } catch {
      return [];
    }
  }

  async stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    const worker = this.worker;
    if (!worker) return;
    this.clear(worker);
    this.stopping = worker
      .terminate()
      .then(() => {})
      .finally(() => {
        this.stopping = undefined;
      });
    return this.stopping;
  }
}
