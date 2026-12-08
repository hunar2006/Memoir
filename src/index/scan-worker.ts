import { parentPort, workerData } from "node:worker_threads";
import type { ScanSafety } from "./safety.js";
import {
  processCompactWorkItemsSync,
  setFallbackMemoryParser,
  type CompactProjectRef,
  type CompactScanItem,
} from "./scan-core.js";

interface ScanWorkerData {
  readonly projectsPath: string;
  readonly projectRefs: readonly CompactProjectRef[];
  readonly items: readonly CompactScanItem[];
  readonly safety: ScanSafety;
  readonly hasExistingByPath: boolean;
  readonly hasGitScan: boolean;
  readonly hasAssertWriteLock: boolean;
}

if (!parentPort) {
  throw new Error("scan-worker must run inside a worker thread");
}

try {
  const data = workerData as ScanWorkerData;
  let results;
  try {
    results = processCompactWorkItemsSync(
      data.projectsPath,
      data.projectRefs,
      data.items,
      data.safety,
      data.hasExistingByPath,
      data.hasGitScan,
      data.hasAssertWriteLock,
    );
  } catch (err) {
    if (err instanceof Error && err.message === "FALLBACK_PARSER_REQUIRED") {
      // Load full `yaml` parser lazily only when a note uses non-canonical YAML.
      const { parseMemory } = await import("../store/format.js");
      setFallbackMemoryParser(parseMemory);
      results = processCompactWorkItemsSync(
        data.projectsPath,
        data.projectRefs,
        data.items,
        data.safety,
        data.hasExistingByPath,
        data.hasGitScan,
        data.hasAssertWriteLock,
      );
    } else {
      throw err;
    }
  }
  const encoded = Buffer.from(JSON.stringify(results), "utf8");
  const transfer = new Uint8Array(
    encoded.buffer,
    encoded.byteOffset,
    encoded.byteLength,
  );
  // Copy into a tight ArrayBuffer only if Buffer pooled a larger slab.
  const payload =
    transfer.byteOffset === 0 && transfer.byteLength === transfer.buffer.byteLength
      ? transfer
      : new Uint8Array(transfer);
  parentPort.postMessage(payload, [payload.buffer]);
} catch (error: unknown) {
  const message =
    error instanceof Error ? error.message : "Worker scan failed";
  parentPort.postMessage({ workerError: message });
  process.exitCode = 1;
}
