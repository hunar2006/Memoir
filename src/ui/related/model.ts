import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readBundle } from "./bundle.js";

type Tensor = { data: Float32Array };
type Runtime = {
  env: {
    wasm: { numThreads: number; wasmPaths: { mjs: string; wasm: string } };
  };
  Tensor: new (type: "int64", data: BigInt64Array, shape: number[]) => unknown;
  InferenceSession: {
    create(
      model: Uint8Array,
      options: { executionProviders: string[] },
    ): Promise<{
      run(
        input: Record<string, unknown>,
      ): Promise<{ last_hidden_state: Tensor }>;
    }>;
  };
};

// Only the UI worker imports this module. Avoid resolving imports out of
// a writable store. Node's Emscripten companion needs a real file URL.
export async function loadModel(storeRoot: string, staging: string) {
  const {
    model,
    tokenizer: spec,
    loader,
    glue,
    wasm,
  } = await readBundle(storeRoot);
  const tokens = tokenizer(spec);
  const dir = await mkdtemp(path.join(staging, "runtime-"));
  const file = async (name: string, data: Buffer) => {
    const dest = path.join(dir, name);
    await writeFile(dest, data, { flag: "wx", mode: 0o600 });
    return pathToFileURL(dest).href;
  };
  try {
    const ort: Runtime = await import(await file("ort.wasm.min.mjs", loader));
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.wasmPaths = {
      mjs: await file("ort-wasm-simd-threaded.mjs", glue),
      wasm: await file("ort-wasm-simd-threaded.wasm", wasm),
    };
    const session = await ort.InferenceSession.create(model, {
      executionProviders: ["wasm"],
    });
    // Every unpacked file is a view into the same gunzip allocation. ORT
    // has copied the model to WASM, so even retained views can release it.
    const raw = model.buffer;
    if ("transfer" in raw && typeof raw.transfer === "function")
      raw.transfer(0);
    return encoder(ort, session, tokens);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 2 });
  }
}

// Keep the inference closure outside the scope holding the bundle.
function encoder(
  ort: Runtime,
  session: Awaited<ReturnType<Runtime["InferenceSession"]["create"]>>,
  tokens: ReturnType<typeof tokenizer>,
) {
  return async (text: string) => {
    const input = [101, ...tokens(text).slice(0, 254), 102],
      n = input.length;
    const tensor = (d: bigint[]) =>
      new ort.Tensor("int64", BigInt64Array.from(d), [1, n]);
    const y = (
      await session.run({
        input_ids: tensor(input.map(BigInt)),
        attention_mask: tensor(Array(n).fill(1n)),
        token_type_ids: tensor(Array(n).fill(0n)),
      })
    ).last_hidden_state.data;
    const output = new Float32Array(384);
    for (let i = 0; i < y.length; i++) output[i % 384] += y[i];
    return norm(output);
  };
}

// BERT uncased basic tokenization, then greedy WordPiece on Unicode code points.
export function tokenizer(file: Buffer) {
  const spec = JSON.parse(file.toString("utf8")),
    v: Record<string, number> = spec.model.vocab,
    unk = v["[UNK]"];
  const special = new Set<string>(
    spec.added_tokens.map((t: { content: string }) => t.content),
  );
  const split = new RegExp(
    "(" +
      [...special]
        .map((x) => x.replaceAll("[", "\\[").replaceAll("]", "\\]"))
        .join("|") +
      ")",
    "gu",
  );
  return (text: string) => {
    const ids: number[] = [];
    for (const part of text.split(split)) {
      if (special.has(part)) {
        ids.push(v[part]);
        continue;
      }
      const s = part
        .replace(/[\t\r\n\p{Zs}]/gu, " ")
        .replace(/[\p{Cc}\p{Cf}\uFFFD]/gu, "")
        .replace(
          /([\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u{20000}-\u{2fa1f}])/gu,
          " $1 ",
        )
        .toLowerCase()
        .normalize("NFD")
        .replace(/\p{Mn}/gu, "")
        .replace(/([!-/:-@\[-`{-~\p{P}])/gu, " $1 ");
      for (const word of s.split(/\s+/u)) {
        if (!word) continue;
        const chars = Array.from(word),
          tmp: number[] = [];
        if (chars.length > 100) {
          ids.push(unk);
          continue;
        }
        for (let i = 0; i < chars.length;) {
          let j = chars.length;
          for (; j > i; j--) {
            const key = (i ? "##" : "") + chars.slice(i, j).join("");
            if (Object.hasOwn(v, key)) {
              tmp.push(v[key]);
              break;
            }
          }
          if (j === i) {
            tmp.length = 0;
            tmp.push(unk);
            break;
          }
          i = j;
        }
        ids.push(...tmp);
      }
    }
    return ids;
  };
}
function norm(a: Float32Array) {
  let n = 0;
  for (const x of a) n += x * x;
  const len = Math.max(1e-10, Math.sqrt(n));
  for (let i = 0; i < a.length; i++) a[i] /= len;
  return a;
}
