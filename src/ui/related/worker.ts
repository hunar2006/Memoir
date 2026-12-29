import path from "node:path";
import { statSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import {
  indexDir,
  indexFilePath,
  openIndex,
  shareReadonlyIndex,
} from "../../index/index.js";
import { installed } from "./bundle.js";
import { checked, readVectors, vectorKey, writeVectors } from "./cache.js";
import { loadModel } from "./model.js";
import { bestPassage, dot, type Embed } from "./passages.js";
import type { Match, Request } from "./service.js";

const { store, staging }: { store: string; staging: string } = workerData;
const port = parentPort!;
let model: Embed | undefined;

// Never hold a SQLite read transaction or the store write lock across inference.
async function snapshot(projects: string[]) {
  const index = await openIndex(store, { mode: "readonly", logger: () => {} });
  try {
    // list applies NOT_INSTRUCTION and NOT_SUPERSEDED as well as scope in SQL.
    const stamp = revision();
    const notes = index
      .list({
        projects: projects.length ? projects : undefined,
        limit: Number.MAX_SAFE_INTEGER - 1,
      })
      .items.map((note) => ({
        id: note.id,
        content: note.content,
        key: vectorKey(note),
      }));
    return { stamp, notes };
  } finally {
    index.close();
  }
}

function revision(includeCache = false) {
  const file = indexFilePath(store);
  const files = [file, file + "-wal"];
  if (includeCache)
    files.push(path.join(indexDir(store), "related", "vectors.bin"));
  return files
    .map((name) => {
      const s = statSync(name, { bigint: true, throwIfNoEntry: false });
      return s && [s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
    })
    .join("/");
}

let cleaned: string | undefined;

// Revalidate the whole cache, including other projects, before publishing
// work from an interrupted build. Skip the write if this snapshot races too.
async function retainLive(
  vectors: ReturnType<typeof readVectors>,
  changed: boolean,
) {
  const { stamp, notes } = await snapshot([]);
  const live = new Set(notes.map((note) => note.key));
  const before = vectors.size;
  for (const key of vectors.keys()) if (!live.has(key)) vectors.delete(key);
  if (
    (changed || vectors.size !== before) &&
    installed(store) &&
    stamp === revision()
  )
    writeVectors(store, vectors);
}

// Also run while idle so that a deletion after the last question retires
// its vector. A scoped search must not evict other projects' live entries.
async function prune() {
  // A second UI can replace the cache even when the database is unchanged.
  const stamp = revision(true);
  if (stamp === cleaned) return;
  const vectors = readVectors(store);
  if (vectors.size) await retainLive(vectors, false);
  cleaned = stamp;
}

async function find({
  question,
  projects,
  exclude,
}: Request): Promise<Match[]> {
  await prune();
  const omitted = new Set(exclude);
  const { stamp, notes: scoped } = await snapshot(projects);
  const notes = scoped.filter((note) => !omitted.has(note.id));
  if (!notes.length || stamp !== revision()) return [];
  const encode = (model ??= await loadModel(store, staging));
  const embed: Embed = async (text) => {
    if (!installed(store)) throw new Error("Model removed");
    return checked(await encode(text));
  };
  const query = await embed(question);
  const vectors = readVectors(store);
  const before = vectors.size;
  for (const note of notes) {
    if (vectors.has(note.key)) continue;
    if ((vectors.size - before) % 32 === 0 && stamp !== revision()) break;
    vectors.set(note.key, await embed(note.content));
  }
  if (!installed(store)) return [];
  if (stamp !== revision()) {
    if (vectors.size !== before) await retainLive(vectors, true);
    return [];
  }
  if (vectors.size !== before) writeVectors(store, vectors);
  const ranked = notes
    .map((note) => ({ ...note, score: dot(query, vectors.get(note.key)!) }))
    .sort((a, b) => b.score - a.score);
  const matches: Match[] = [];
  for (const { id, content } of ranked.slice(0, 3)) {
    matches.push({ id, passage: await bestPassage(content, query, embed) });
  }
  return installed(store) && stamp === revision() ? matches : [];
}

// One owner for the session and cache, even with multiple Home tabs.
let queue = shareReadonlyIndex(store).then(() => {});
port.on("message", (request: Request) => {
  queue = queue
    .then(async () => {
      const matches = installed(store) ? await find(request) : [];
      port.postMessage({ token: request.token, matches });
    })
    .catch(() => {
      port.postMessage({ token: request.token, matches: [] });
    });
});
setInterval(() => {
  queue = queue
    .then(async () => {
      if (!installed(store)) return port.close();
      await prune();
    })
    .catch(() => {});
}, 5000).unref();
