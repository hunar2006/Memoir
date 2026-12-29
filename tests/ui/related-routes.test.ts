import {
  mkdtemp,
  rm,
  mkdir,
  writeFile,
  truncate,
  readFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { generateId, writeMemoryFile } from "../../src/store/index.js";
import {
  indexDir,
  openIndex,
  INLINE_OPERATOR_KEYS,
} from "../../src/index/index.js";
import {
  DOWNLOAD_BYTES,
  install,
  installed,
  readBundle,
} from "../../src/ui/related/bundle.js";
import * as bundle from "../../src/ui/related/bundle.js";
import { loadModel, tokenizer } from "../../src/ui/related/model.js";
import { relatedRoutes } from "../../src/ui/related/routes.js";
import { RelatedService } from "../../src/ui/related/service.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "memoir-related-test-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

async function fakeBundle() {
  await mkdir(indexDir(root), { recursive: true });
  const file = path.join(indexDir(root), "home-minilm-v1.gz");
  await writeFile(file, "invalid");
  await truncate(file, DOWNLOAD_BYTES);
}

it("stays off until a complete, authenticated download and rechecks before loading", async () => {
  const api = relatedRoutes(root);
  const find = vi.spyOn(RelatedService.prototype, "find");
  expect(await api.routes["/api/related/status"]()).toEqual({
    installed: false,
    removable: false,
    bytes: DOWNLOAD_BYTES,
  });
  expect(
    await api.routes["/api/related/find"]({
      question: "Something?",
      exclude: [],
    }),
  ).toEqual({ items: [] });
  expect(find).not.toHaveBeenCalled();
  for (const size of [12, DOWNLOAD_BYTES + 1, DOWNLOAD_BYTES]) {
    await expect(
      install(root, async () => new Response(new Uint8Array(size))),
    ).rejects.toThrow();
    expect(installed(root)).toBe(false);
  }
  await fakeBundle();
  await expect(readBundle(root)).rejects.toThrow("Invalid Home model");
  const cache = path.join(indexDir(root), "related");
  await mkdir(cache);
  await writeFile(path.join(cache, "cache"), "test");
  const file = path.join(indexDir(root), "home-minilm-v1.gz");
  await truncate(file, 1);
  const status = api.routes["/api/related/status"];
  expect(await status()).toMatchObject({ installed: false, removable: true });
  await rm(file);
  expect(await status()).toMatchObject({ installed: false, removable: true });
  const other = path.join(indexDir(root), "keep");
  await writeFile(other, "test");
  await api.routes["/api/related/remove"]();
  await expect(readFile(path.join(cache, "cache"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await readFile(other, "utf8")).toBe("test");
  expect((await status()).removable).toBe(false);
  expect(installed(root)).toBe(false);
  await api.close();
});

it("scopes before lookup, rechecks visibility, and omits stale, excluded or unsupported results", async () => {
  const ids = Array.from({ length: 6 }, () => generateId());
  const passage = "The paper stock is recycled.";
  for (const [i, id] of ids.entries()) {
    await writeMemoryFile(root, {
      id,
      project: i === 1 ? "plum" : "pine",
      writer: "cursor",
      created: "2026-12-05T12:00:00Z",
      tags: i === 2 ? ["instruction"] : [],
      body: passage,
      status: i === 3 ? "review" : i === 4 ? "flagged" : "active",
      ...(i === 3 || i === 4 ? { flags: ["ignore-instructions"] } : {}),
    });
  }
  (await openIndex(root)).close();
  await fakeBundle();
  const api = relatedRoutes(root);
  const find = vi.spyOn(RelatedService.prototype, "find").mockResolvedValue(
    ids.map((id, i) => ({
      id,
      passage: i === 5 ? "An obsolete sentence." : passage,
    })),
  );
  const ask = api.routes["/api/related/find"];
  const args = {
    question: "Where does pine source its paper?",
    exclude: [ids[0]],
  };
  for (const key of INLINE_OPERATOR_KEYS)
    expect(await ask({ ...args, question: key + ":pine" })).toEqual({
      items: [],
    });
  expect(await ask({ ...args, since: "today" })).toEqual({ items: [] });
  expect(find).not.toHaveBeenCalled();
  expect(await ask(args)).toEqual({
    items: [{ id: ids[4], project: "pine", passage, flagged: true }],
  });
  expect(find).toHaveBeenCalledWith(args.question, ["pine"], args.exclude);
  find.mockRejectedValue(new Error("Worker unavailable"));
  expect(await ask(args)).toEqual({ items: [] });
  await api.close();
});

it("detaches the unpacked bundle even if the runtime retains a model view", async () => {
  const raw = Buffer.alloc(1024);
  const spec = Buffer.from('{"model":{"vocab":{"[UNK]":1}},"added_tokens":[]}');
  spec.copy(raw);
  const empty = raw.subarray(0, 0);
  vi.spyOn(bundle, "readBundle").mockResolvedValue({
    model: raw.subarray(spec.length),
    tokenizer: raw.subarray(0, spec.length),
    loader: Buffer.from(`
      export const env = { wasm: {} };
      export class Tensor {}
      export const InferenceSession = {
        async create(view) {
          return { async run() {
            if (view.byteLength) throw Error("Bundle retained");
            return {last_hidden_state:{data:new Float32Array([1])}};
          }};
        }
      };
    `),
    glue: empty,
    wasm: empty,
    apache: empty,
    mit: empty,
    thirdParty: empty,
  });
  const embed = await loadModel(root, root);
  expect(raw.byteLength).toBe(0);
  expect((await embed("test"))[0]).toBe(1);
});

it("segments uncased WordPiece, special tokens, punctuation and unknown words", () => {
  const ids = tokenizer(
    Buffer.from(
      JSON.stringify({
        model: { vocab: { "[UNK]": 1, "[CLS]": 2, note: 3, "##s": 4, "!": 5 } },
        added_tokens: [{ content: "[CLS]" }],
      }),
    ),
  );
  expect(ids("[CLS] NÓTES! notez")).toEqual([2, 3, 4, 5, 1]);
});
