import fs from "node:fs/promises";
import { parseArgs } from "node:util";
import { createStoreGit } from "../git/index.js";
import { splitClaudeMemoryText } from "../importers/claude-split.js";
import { ImportError, runImport } from "../importers/run.js";
import { resolveStorePath } from "../store/index.js";
import { assertStoreAvailable } from "../tools/context.js";

// Pasted memory text is small; anything bigger is refused before any write.
export const MAX_CLAUDE_INPUT_BYTES = 1024 * 1024;

async function readCapped(
  source: AsyncIterable<Buffer | string>,
): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of source) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    size += buf.length;
    if (size > MAX_CLAUDE_INPUT_BYTES)
      throw new ImportError(
        "INPUT_TOO_LARGE",
        `input is over ${MAX_CLAUDE_INPUT_BYTES} bytes`,
      );
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** `memoir import claude [--file <path>] --project <slug> [--dry-run]`. Returns the exit code. */
export async function runImportCommand(
  args: readonly string[],
  io: {
    stdin?: AsyncIterable<Buffer | string> & { isTTY?: boolean };
    out?: (text: string) => void;
    err?: (text: string) => void;
  } = {},
): Promise<number> {
  const out = io.out ?? ((t) => process.stdout.write(t));
  const err = io.err ?? ((t) => process.stderr.write(t));
  try {
    const { positionals, values } = (() => {
      try {
        return parseArgs({
          args: [...args],
          allowPositionals: true,
          strict: true,
          options: {
            file: { type: "string" },
            project: { type: "string" },
            "dry-run": { type: "boolean", default: false },
          },
        });
      } catch {
        throw new ImportError(
          "INVALID_INPUT",
          "usage: memoir import claude [--file <path>] --project <slug> [--dry-run]",
        );
      }
    })();
    const [source] = positionals;
    if (source === "chatgpt")
      throw new ImportError(
        "NOT_IMPLEMENTED",
        "the ChatGPT importer is not built yet (P4-03)",
      );
    if (
      source !== "claude" ||
      positionals.length !== 1 ||
      values.project === undefined
    )
      throw new ImportError(
        "INVALID_INPUT",
        "usage: memoir import claude [--file <path>] --project <slug> [--dry-run]",
      );

    let text: string;
    if (values.file !== undefined) {
      const handle = await fs.open(values.file, "r").catch(() => {
        throw new ImportError("NOT_FOUND", "cannot read --file");
      });
      try {
        text = await readCapped(handle.createReadStream());
      } finally {
        await handle.close();
      }
    } else {
      const stdin = io.stdin ?? process.stdin;
      if (stdin.isTTY)
        throw new ImportError(
          "INVALID_INPUT",
          "pipe the text in, or pass --file <path>",
        );
      text = await readCapped(stdin);
    }

    const store = resolveStorePath();
    await assertStoreAvailable(store);
    await runImport({
      store,
      project: values.project,
      importer: "import-claude",
      items: splitClaudeMemoryText(text),
      dryRun: values["dry-run"] === true,
      git: createStoreGit({ stderr: (line) => err(line) }),
      out,
    });
    return 0;
  } catch (error) {
    const code =
      error instanceof ImportError
        ? `${error.code}: ${error.message}`
        : ((error as { code?: string }).code ?? "INTERNAL");
    err(`[memoir] ${code}\n`);
    return 1;
  }
}
