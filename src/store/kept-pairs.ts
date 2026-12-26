import fs from "node:fs";
import path from "node:path";
import { parse, stringify } from "yaml";
import { writeFileAtomic } from "./files.js";

// "Keep both" on a duplicate or conflicting pair in Review. Tools never read this file. A pair is
// stored by the hashes of both note texts, so editing either note brings it back.
const KEPT_PAIRS_FILE_NAME = "kept-pairs.yaml";
const HASH_PATTERN = /^[0-9a-f]{64}$/u;

export function keptPairsFilePath(storePath: string): string {
  return path.join(storePath, KEPT_PAIRS_FILE_NAME);
}

/** Order-free key for two note texts. */
export function pairKey(hashA: string, hashB: string): string {
  return hashA < hashB ? `${hashA}:${hashB}` : `${hashB}:${hashA}`;
}

function parseKept(text: string): string[] {
  const list = (parse(text) as { kept?: unknown } | null)?.kept;
  if (!Array.isArray(list)) return [];
  return list.filter(
    (k): k is string =>
      typeof k === "string" &&
      k.split(":").length === 2 &&
      k.split(":").every((h) => HASH_PATTERN.test(h)),
  );
}

export async function readKeptPairs(storePath: string): Promise<Set<string>> {
  try {
    return new Set(
      parseKept(
        await fs.promises.readFile(keptPairsFilePath(storePath), "utf8"),
      ),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set();
    throw error;
  }
}

export async function recordKeptPair(
  storePath: string,
  hashA: string,
  hashB: string,
): Promise<void> {
  const kept = await readKeptPairs(storePath);
  kept.add(pairKey(hashA, hashB));
  const text =
    "# Note pairs you chose to keep in Review. Tools never read this file.\n" +
    stringify({ version: 1, kept: [...kept].sort() }, { lineWidth: 0 });
  await writeFileAtomic(keptPairsFilePath(storePath), text);
}
