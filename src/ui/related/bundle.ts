import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { indexDir } from "../../index/paths.js";

export const MODEL_ID =
  "f5e27c0b3fab9386e570d170106ebe0a4d6bff7f1f49dabfec0ad6432dbd5ecf";
export const DOWNLOAD_BYTES = 20_260_679;
const URL =
  "https://github.com/hunar2006/Memoir/releases/download/home-minilm-v1/home-minilm-v1.gz";
const bundle = (store: string) =>
  path.join(indexDir(store), "home-minilm-v1.gz");

export function installed(store: string): boolean {
  try {
    const entry = lstatSync(bundle(store));
    return (
      entry.isFile() &&
      entry.size === DOWNLOAD_BYTES &&
      lstatSync(indexDir(store)).isDirectory()
    );
  } catch {
    return false;
  }
}

// Fixed layout. There are no paths, executable installer or metadata supplied
// by the archive. Authenticate the complete download before decompressing.
async function unpack(data: Buffer) {
  if (
    data.length !== DOWNLOAD_BYTES ||
    createHash("sha256").update(data).digest("hex") !== MODEL_ID
  )
    throw new Error("Invalid Home model");
  const lengths = [
    23046789, 466247, 48259, 20856, 11210254, 11358, 1073, 326866,
  ];
  const total = lengths.reduce((a, b) => a + b);
  const raw = await promisify(gunzip)(data, { maxOutputLength: total });
  if (raw.length !== total) throw new Error("Incomplete Home model");
  let offset = 0;
  const [model, tokenizer, loader, glue, wasm, apache, mit, thirdParty] =
    lengths.map((size) => {
      const part = raw.subarray(offset, offset + size);
      offset += size;
      return part;
    });
  return { model, tokenizer, loader, glue, wasm, apache, mit, thirdParty };
}

// Recheck the very bytes used for inference, including the runtime modules.
export async function readBundle(store: string) {
  if (!installed(store)) throw new Error("Missing Home model");
  return unpack(await readFile(bundle(store)));
}

const notices = (store: string) =>
  path.join(indexDir(store), "home-minilm-notices.txt");

// Allow cleanup after truncation or a partial uninstall, even when inference is off.
export function hasRelatedFiles(store: string) {
  return [
    bundle(store),
    notices(store),
    path.join(indexDir(store), "related"),
  ].some((file) => existsSync(file));
}

export async function install(store: string, request: typeof fetch = fetch) {
  const response = await request(URL, {
    signal: AbortSignal.timeout(120_000),
    credentials: "omit",
  });
  if (!response.ok || !response.body) throw new Error("Download unavailable");
  const bytes = Buffer.alloc(DOWNLOAD_BYTES);
  let pos = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (pos + value.length > bytes.length)
        throw new Error("Oversized download");
      bytes.set(value, pos);
      pos += value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (pos !== bytes.length) throw new Error("Incomplete download");
  const { apache, mit, thirdParty } = await unpack(bytes);
  await mkdir(indexDir(store), { recursive: true });
  if (!lstatSync(indexDir(store)).isDirectory())
    throw new Error("Invalid index directory");
  const temp = bundle(store) + "." + randomUUID();
  try {
    await writeFile(
      temp,
      Buffer.concat([
        Buffer.from("all-MiniLM-L6-v2\n"),
        apache,
        Buffer.from("\nONNX Runtime Web 1.22.0\n"),
        mit,
        thirdParty,
      ]),
      { flag: "wx", mode: 0o600 },
    );
    await rename(temp, notices(store));
    await writeFile(temp, bytes, { flag: "wx", mode: 0o600 });
    await rename(temp, bundle(store));
  } finally {
    await rm(temp, { force: true });
  }
}

export async function remove(store: string) {
  const dir = lstatSync(indexDir(store), { throwIfNoEntry: false });
  if (!dir) return;
  if (!dir.isDirectory()) throw new Error("Invalid index directory");
  await rm(bundle(store), { force: true });
  await rm(notices(store), { force: true });
  await rm(path.join(indexDir(store), "related"), {
    recursive: true,
    force: true,
    maxRetries: 3,
  });
}
