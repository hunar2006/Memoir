import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  indexDir,
  sha256Bytes,
  sha256Text,
  type IndexedMemory,
} from "../../index/index.js";
import { installed, MODEL_ID } from "./bundle.js";

const DIMENSIONS = 384;
const HASH_BYTES = 32;
const RECORD_BYTES = HASH_BYTES + DIMENSIONS * Float32Array.BYTES_PER_ELEMENT;
type Vectors = Map<string, Float32Array>;

// No query, passage, note text, name or plaintext id is stored in the cache.
export function vectorKey(note: IndexedMemory): string {
  return sha256Text(
    JSON.stringify([MODEL_ID, note.project, note.id, note.content]),
  );
}

export function checked(vector: Float32Array): Float32Array {
  if (vector.length !== DIMENSIONS || !vector.every(Number.isFinite))
    throw new Error("Invalid embedding");
  return vector;
}

function cachePath(store: string) {
  const root = indexDir(store);
  const dir = path.join(root, "related");
  const file = path.join(dir, "vectors.bin");
  const folder = lstatSync(dir, { throwIfNoEntry: false });
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (
    !lstatSync(root).isDirectory() ||
    (folder && !folder.isDirectory()) ||
    (entry && !entry.isFile())
  )
    throw new Error("Unsafe cache path");
  return { dir, file, size: entry?.size };
}

// One checksum over all fixed-size records. A partial, damaged or obsolete
// cache can only cause a rebuild. The live index always supplies candidates.
export function readVectors(store: string): Vectors {
  const { file, size } = cachePath(store);
  const vectors: Vectors = new Map();
  if (!size || (size - HASH_BYTES) % RECORD_BYTES !== 0) return vectors;
  const data = readFileSync(file);
  const records = data.subarray(HASH_BYTES);
  if (
    data.length !== size ||
    sha256Bytes(records) !== data.toString("hex", 0, HASH_BYTES)
  )
    return vectors;
  for (let i = 0; i < records.length; i += RECORD_BYTES) {
    const key = records.toString("hex", i, i + HASH_BYTES);
    const vector = new Float32Array(
      records.buffer,
      records.byteOffset + i + HASH_BYTES,
      DIMENSIONS,
    );
    if (!vector.every(Number.isFinite)) return new Map();
    vectors.set(key, vector);
  }
  return vectors;
}

// Writers in different UI processes never share a staging file. A lost
// update costs a cache miss, never a match against another version of a note.
export function writeVectors(store: string, vectors: Vectors): void {
  const data = Buffer.alloc(HASH_BYTES + RECORD_BYTES * vectors.size);
  let offset = HASH_BYTES;
  for (const [key, vector] of vectors) {
    data.write(key, offset, HASH_BYTES, "hex");
    Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength).copy(
      data,
      offset + HASH_BYTES,
    );
    offset += RECORD_BYTES;
  }
  data.write(sha256Bytes(data.subarray(HASH_BYTES)), 0, HASH_BYTES, "hex");
  const { dir, file } = cachePath(store);
  if (!installed(store)) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = path.join(dir, randomUUID() + ".tmp");
  try {
    writeFileSync(temp, data, { flag: "wx", mode: 0o600 });
    if (installed(store)) renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}
