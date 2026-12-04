import fs from "node:fs";
import path from "node:path";
import { parse, stringify } from "yaml";
import { writeFileAtomic } from "./files.js";
import { isValidId } from "./id.js";

// D-42: memories the user released from review with `memoir approve`. Tools never read this file.
export const APPROVALS_FILE_NAME = "approvals.yaml";
const MAX_APPROVALS_FILE_BYTES = 1024 * 1024;
const HASH_PATTERN = /^[0-9a-f]{64}$/u;

interface ApprovalEntry {
  readonly id: string;
  readonly body_sha256: string;
  readonly approved: string;
}

export function approvalsFilePath(storePath: string): string {
  return path.join(storePath, APPROVALS_FILE_NAME);
}

function parseApprovals(text: string): ApprovalEntry[] {
  const doc: unknown = parse(text);
  const list = (doc as { approved?: unknown } | null)?.approved;
  if (!Array.isArray(list)) return [];
  return list.filter(
    (e): e is ApprovalEntry =>
      typeof e?.id === "string" &&
      isValidId(e.id) &&
      typeof e.body_sha256 === "string" &&
      HASH_PATTERN.test(e.body_sha256) &&
      typeof e.approved === "string",
  );
}

/** Missing, oversized or broken files approve nothing, so held memories stay held. */
export function createApprovalChecker(
  storePath: string,
): (id: string, bodyHash: string) => boolean {
  const filePath = approvalsFilePath(storePath);
  let cacheKey = "";
  let approved = new Map<string, string>();
  return (id, bodyHash) => {
    let key: string;
    try {
      const stat = fs.lstatSync(filePath);
      if (!stat.isFile() || stat.size > MAX_APPROVALS_FILE_BYTES) return false;
      key = `${stat.mtimeMs}:${stat.size}`;
      if (key !== cacheKey) {
        approved = new Map(
          parseApprovals(fs.readFileSync(filePath, "utf8")).map((e) => [
            e.id,
            e.body_sha256,
          ]),
        );
        cacheKey = key;
      }
    } catch {
      return false;
    }
    return approved.get(id) === bodyHash;
  };
}

export async function recordApproval(
  storePath: string,
  id: string,
  bodyHash: string,
  approvedAt: string,
): Promise<void> {
  const filePath = approvalsFilePath(storePath);
  let entries: ApprovalEntry[] = [];
  try {
    entries = parseApprovals(await fs.promises.readFile(filePath, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  entries = entries.filter((e) => e.id !== id);
  entries.push({ id, body_sha256: bodyHash, approved: approvedAt });
  const text =
    "# Memories released from review by `memoir approve` (SPEC 9.6). Tools never read this file.\n" +
    stringify({ version: 1, approved: entries }, { lineWidth: 0 });
  await writeFileAtomic(filePath, text);
}
