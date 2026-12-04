import yauzl from "yauzl";
import { ImportError } from "./run.js";

// Caps on the user's own export (D-37). Exceeding any of them aborts the run before any write.
// Revisit after P4-02 if a real export legitimately needs more.
export const MAX_ZIP_ENTRIES = 10_000;
/** Sum of the declared uncompressed sizes of every entry, read or not. */
export const MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024;
/** Bytes actually inflated into memory across the entries the selection step reads. */
export const MAX_ZIP_READ_BYTES = 256 * 1024 * 1024;

/**
 * The "which entries become items" step (P4-03 stage 2, OQ-19). `wants` sees only the
 * entry name; `items` turns one selected entry's text into memory items.
 */
export interface ZipSelection {
  wants(entryName: string): boolean;
  items(entryName: string, text: string): string[];
}

/** Stage 1: OQ-19 is open, so nothing in the export becomes an item yet. */
export const CHATGPT_SELECTION: ZipSelection = {
  wants: () => false,
  items: () => [],
};

export interface ZipLimits {
  readonly maxEntries: number;
  readonly maxTotalUncompressedBytes: number;
  readonly maxReadBytes: number;
}

const DEFAULT_LIMITS: ZipLimits = {
  maxEntries: MAX_ZIP_ENTRIES,
  maxTotalUncompressedBytes: MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES,
  maxReadBytes: MAX_ZIP_READ_BYTES,
};

/** SPEC 12 item 5: no absolute paths, drive letters, `..`, backslashes or NUL. */
export function isSafeEntryName(name: string): boolean {
  return (
    name.length > 0 &&
    !name.includes("\0") &&
    !name.includes("\\") &&
    !name.startsWith("/") &&
    !/^[A-Za-z]:/u.test(name) &&
    !name.split("/").includes("..") &&
    yauzl.validateFileName(name) === null
  );
}

const invalid = (message: string) => new ImportError("INVALID_ZIP", message);
const tooLarge = (message: string) => new ImportError("ZIP_TOO_LARGE", message);

function openZip(zipPath: string): Promise<yauzl.ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.open(
      zipPath,
      {
        lazyEntries: true,
        autoClose: false,
        decodeStrings: true,
        validateEntrySizes: true,
        strictFileNames: true,
      },
      (error, zip) => {
        if (error || !zip) reject(invalid("not a readable ZIP file"));
        else resolve(zip);
      },
    );
  });
}

/** Walks the central directory only; no entry data is read here. */
function listEntries(
  zip: yauzl.ZipFile,
  selection: ZipSelection,
  limits: ZipLimits,
): Promise<yauzl.Entry[]> {
  return new Promise((resolve, reject) => {
    const selected: yauzl.Entry[] = [];
    let declaredTotal = 0;
    let seen = 0;
    zip.on("error", () => reject(invalid("the ZIP file is malformed")));
    zip.on("end", () => resolve(selected));
    zip.on("entry", (entry: yauzl.Entry) => {
      seen += 1;
      if (seen > limits.maxEntries)
        return reject(tooLarge(`more than ${limits.maxEntries} entries`));
      if (!isSafeEntryName(entry.fileName))
        return reject(invalid("an entry has an unsafe path"));
      declaredTotal += entry.uncompressedSize;
      if (declaredTotal > limits.maxTotalUncompressedBytes)
        return reject(
          tooLarge(
            `uncompressed size is over ${limits.maxTotalUncompressedBytes} bytes`,
          ),
        );
      if (!entry.fileName.endsWith("/") && selection.wants(entry.fileName))
        selected.push(entry);
      zip.readEntry();
    });
    zip.readEntry();
  });
}

function readEntryText(
  zip: yauzl.ZipFile,
  entry: yauzl.Entry,
  budget: { remaining: number },
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (entry.uncompressedSize > budget.remaining)
      return reject(tooLarge("selected entries are too large to read"));
    zip.openReadStream(entry, (error, stream) => {
      if (error || !stream)
        return reject(invalid("an entry could not be read"));
      let settled = false;
      const fail = (reason: ImportError) => {
        if (settled) return;
        settled = true;
        stream.destroy();
        reject(reason);
      };
      const chunks: Buffer[] = [];
      let size = 0;
      stream.on("data", (chunk: Buffer) => {
        size += chunk.length;
        // yauzl also stops at the declared size; this guards the in-memory budget.
        if (size > entry.uncompressedSize || size > budget.remaining) {
          fail(tooLarge("an entry inflates past its declared size"));
          return;
        }
        chunks.push(chunk);
      });
      stream.on("error", (streamError: Error) =>
        fail(
          // yauzl's validateEntrySizes check; anything else (corrupt deflate data,
          // a short entry) means the ZIP itself is broken.
          streamError.message.startsWith("too many bytes")
            ? tooLarge("an entry inflates past its declared size")
            : invalid("an entry's data is corrupt"),
        ),
      );
      stream.on("end", () => {
        if (settled) return;
        settled = true;
        budget.remaining -= size;
        resolve(Buffer.concat(chunks).toString("utf8"));
      });
    });
  });
}

/**
 * Reads the export in memory (never extracts to disk) and returns the items the
 * selection step produces. Any unsafe name or exceeded cap throws before a write.
 */
export async function readZipItems(
  zipPath: string,
  selection: ZipSelection = CHATGPT_SELECTION,
  limits: ZipLimits = DEFAULT_LIMITS,
): Promise<string[]> {
  const zip = await openZip(zipPath);
  try {
    if (zip.entryCount > limits.maxEntries)
      throw tooLarge(`more than ${limits.maxEntries} entries`);
    const selected = await listEntries(zip, selection, limits);
    const budget = { remaining: limits.maxReadBytes };
    const items: string[] = [];
    for (const entry of selected) {
      const text = await readEntryText(zip, entry, budget);
      items.push(...selection.items(entry.fileName, text));
    }
    return items;
  } finally {
    zip.close();
  }
}
