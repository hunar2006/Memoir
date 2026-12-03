import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const TRANSIENT_FS_ERROR_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

async function retryTransient(operation, maxAttempts = 5, delayMs = 15) {
  let attempt = 0;
  while (true) {
    try {
      return await operation();
    } catch (err) {
      const code =
        typeof err === "object" && err !== null && "code" in err
          ? err.code
          : undefined;
      if (
        typeof code !== "string" ||
        !TRANSIENT_FS_ERROR_CODES.has(code) ||
        attempt >= maxAttempts
      ) {
        throw err;
      }
      attempt += 1;
      await delay(delayMs);
    }
  }
}

export async function writeFileAtomically(filePath, content) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmpPath = path.join(dir, `${base}.tmp`);
  const normalized = content.replace(/\r\n/g, "\n");

  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(tmpPath, normalized, "utf8");
  await retryTransient(() => fs.rename(tmpPath, filePath));
}
