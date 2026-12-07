import { resolveStorePath } from "../store/index.js";
import {
  readSemanticConfig,
  readSemanticStatus,
  writeSemanticConfig,
} from "../semantic/index.js";

type Io = {
  out?: (t: string) => void;
  err?: (t: string) => void;
  store?: string;
};

const NOTE =
  "Semantic search is optional and off by default. Memoir downloads no embedding model; it uses one only when a provider is configured.\n";

/** `memoir semantic status | enable [--model <name>] | disable`. Writes only <store>/.semantic/config.json. */
export async function runSemanticCommand(
  args: readonly string[],
  io: Io = {},
): Promise<number> {
  const out = io.out ?? ((t: string) => process.stdout.write(t));
  const err = io.err ?? ((t: string) => process.stderr.write(t));
  const store = io.store ?? resolveStorePath();
  const [action, ...rest] = args;

  if (action === "status" && rest.length === 0) {
    const status = await readSemanticStatus(store);
    out(
      `semantic search: ${status.enabled ? "enabled" : "disabled"}\n` +
        `model: ${status.model ?? "none"}\n` +
        `vectors: ${status.vectors ?? "none yet"}\n` +
        NOTE,
    );
    return 0;
  }
  if (action === "disable" && rest.length === 0) {
    const current = await readSemanticConfig(store);
    await writeSemanticConfig(store, { ...current, enabled: false });
    out(`Semantic search disabled.\n`);
    return 0;
  }
  if (
    action === "enable" &&
    (rest.length === 0 ||
      (rest.length === 2 && rest[0] === "--model" && rest[1] !== ""))
  ) {
    const current = await readSemanticConfig(store);
    const model = rest[1] ?? current.model;
    await writeSemanticConfig(store, {
      enabled: true,
      ...(model !== undefined ? { model } : {}),
    });
    out(`Semantic search enabled.\n${NOTE}`);
    return 0;
  }
  err(
    "[memoir] INVALID_INPUT: usage: memoir semantic status | enable [--model <name>] | disable\n",
  );
  return 1;
}
