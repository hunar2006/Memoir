import type http from "node:http";
import type { ChatMessage } from "./prompt.js";
import type { EffectiveAskConfig } from "./settings.js";
import { AskError, type AskLimits, type AskTimeouts } from "./types.js";

export const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
// Ollama sends nothing until the model is in memory, which can take a minute on a laptop.
export const OLLAMA_CONNECT_TIMEOUT_MS = 90_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
export const DEFAULT_TOTAL_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_UPSTREAM_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_OUTPUT_BYTES = 512 * 1024;
const MAX_SSE_BUFFER_CHARS = 128 * 1024;
const MAX_CONSECUTIVE_MALFORMED = 5;

export interface StreamCompletionOptions {
  readonly config: EffectiveAskConfig;
  readonly messages: readonly ChatMessage[];
  readonly res: http.ServerResponse;
  readonly fetchImpl: typeof fetch;
  readonly timeouts?: AskTimeouts;
  readonly limits?: AskLimits;
}

interface ParsedDelta {
  readonly kind: "content" | "ignore" | "done" | "error" | "malformed";
  readonly text?: string;
}

function parseSseDataPayload(payload: string): ParsedDelta {
  const trimmed = payload.trim();
  if (trimmed.length === 0) return { kind: "ignore" };
  if (trimmed === "[DONE]") return { kind: "done" };

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { kind: "malformed" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { kind: "malformed" };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.error !== undefined && obj.error !== null) {
    return { kind: "error" };
  }
  const choices = obj.choices;
  if (!Array.isArray(choices)) {
    return { kind: "malformed" };
  }
  if (choices.length === 0) {
    return { kind: "ignore" };
  }
  const first = choices[0];
  if (typeof first !== "object" || first === null || Array.isArray(first)) {
    return { kind: "malformed" };
  }
  const delta = (first as Record<string, unknown>).delta;
  if (delta === undefined || delta === null) {
    return { kind: "ignore" };
  }
  if (typeof delta !== "object" || Array.isArray(delta)) {
    return { kind: "malformed" };
  }
  const content = (delta as Record<string, unknown>).content;
  if (typeof content === "string" && content.length > 0) {
    return { kind: "content", text: content };
  }
  return { kind: "ignore" };
}

function sliceUtf8ToMaxBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let out = "";
  let used = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch, "utf8");
    if (used + size > maxBytes) break;
    out += ch;
    used += size;
  }
  return out;
}

function waitForDrainOrClose(res: http.ServerResponse): Promise<boolean> {
  if (res.destroyed || res.writableEnded) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onDrain = () => {
      cleanup();
      resolve(true);
    };
    const onClose = () => {
      cleanup();
      resolve(false);
    };
    const cleanup = () => {
      res.off("drain", onDrain);
      res.off("close", onClose);
      res.off("error", onClose);
    };
    res.once("drain", onDrain);
    res.once("close", onClose);
    res.once("error", onClose);
  });
}

function isJsonContentType(header: string | null): boolean {
  if (!header) return false;
  const media = header.split(";")[0]?.trim().toLowerCase();
  return media === "application/json" || media === "application/problem+json";
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new Error("aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export async function streamChatCompletion(
  options: StreamCompletionOptions,
): Promise<void> {
  const { config, messages, res, fetchImpl } = options;
  const connectMs =
    options.timeouts?.connectMs ??
    (config.provider === "ollama"
      ? OLLAMA_CONNECT_TIMEOUT_MS
      : DEFAULT_CONNECT_TIMEOUT_MS);
  const idleMs = options.timeouts?.idleMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const totalMs = options.timeouts?.totalMs ?? DEFAULT_TOTAL_TIMEOUT_MS;
  const maxUpstreamBytes =
    options.limits?.maxUpstreamBytes ?? DEFAULT_MAX_UPSTREAM_BYTES;
  const maxOutputBytes =
    options.limits?.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;

  if (res.destroyed || res.writableEnded) return;

  const controller = new AbortController();
  let clientClosed = false;
  let connectTimedOut = false;
  let streamAbortedReason: "idle" | "total" | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  const cancelAll = () => {
    if (!controller.signal.aborted) controller.abort();
    if (reader !== null) void reader.cancel().catch(() => {});
  };

  const onClientClose = () => {
    if (!res.writableEnded) {
      clientClosed = true;
      cancelAll();
    }
  };
  res.on("close", onClientClose);

  let connectTimer: NodeJS.Timeout | undefined;
  let idleTimer: NodeJS.Timeout | undefined;
  let totalTimer: NodeJS.Timeout | undefined;

  const resetIdleTimer = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      streamAbortedReason = "idle";
      cancelAll();
    }, idleMs);
  };

  const resetTotalTimer = () => {
    clearTimeout(totalTimer);
    totalTimer = setTimeout(() => {
      streamAbortedReason = "total";
      cancelAll();
    }, totalMs);
  };

  try {
    resetTotalTimer();

    connectTimer = setTimeout(() => {
      connectTimedOut = true;
      cancelAll();
    }, connectMs);

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    };
    if (config.apiKey !== null) {
      headers.Authorization = `Bearer ${config.apiKey}`;
    }

    let upstream: Response;
    try {
      const fetchPromise = fetchImpl(`${config.baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: config.model,
          stream: true,
          ...(config.provider === "ollama"
            ? {
                temperature: 0,
                max_tokens: 640,
                ...(config.model.startsWith("qwen3:")
                  ? { reasoning_effort: "none" }
                  : {}),
                messages: messages.map((m) =>
                  m.role === "user" && config.model.startsWith("qwen3:")
                    ? { ...m, content: m.content + "\n/no_think" }
                    : m,
                ),
              }
            : { messages }),
        }),
        redirect: "error",
        signal: controller.signal,
      });
      // Prevent unhandled rejection if aborted before fetch settles.
      fetchPromise.catch(() => {});
      upstream = await raceWithAbort(fetchPromise, controller.signal);
    } catch {
      if (clientClosed) return;
      throw new AskError(
        "PROVIDER_UNAVAILABLE",
        connectTimedOut || streamAbortedReason === "total"
          ? "Provider timed out before responding."
          : "Could not reach the configured provider.",
      );
    } finally {
      clearTimeout(connectTimer);
      connectTimer = undefined;
    }

    if (clientClosed) {
      await upstream.body?.cancel().catch(() => {});
      return;
    }

    if (
      upstream.type === "opaqueredirect" ||
      (upstream.status >= 300 && upstream.status < 400)
    ) {
      await upstream.body?.cancel().catch(() => {});
      throw new AskError(
        "PROVIDER_UNAVAILABLE",
        "Provider redirects are not allowed.",
      );
    }

    if (!upstream.ok) {
      await upstream.body?.cancel().catch(() => {});
      throw new AskError(
        "PROVIDER_UNAVAILABLE",
        `Provider rejected the request (HTTP ${upstream.status}).`,
      );
    }

    if (isJsonContentType(upstream.headers.get("content-type"))) {
      await upstream.body?.cancel().catch(() => {});
      throw new AskError(
        "PROVIDER_UNAVAILABLE",
        "Provider returned a non-streaming JSON response.",
      );
    }

    if (!upstream.body) {
      throw new AskError(
        "PROVIDER_UNAVAILABLE",
        "Provider returned an empty response.",
      );
    }

    res.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    res.flushHeaders?.();

    // Time spent loading a model does not count against the answer.
    resetTotalTimer();
    reader = upstream.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: false });

    let upstreamBytes = 0;
    let outputBytes = 0;
    let lineBuffer = "";
    let dataLines: string[] = [];
    let pendingCarriageReturn = false;
    let malformedStreak = 0;
    let stop = false;

    const writeDelta = async (text: string): Promise<boolean> => {
      if (clientClosed || res.destroyed || res.writableEnded) return false;
      const remaining = maxOutputBytes - outputBytes;
      if (remaining <= 0) return false;
      const piece = sliceUtf8ToMaxBytes(text, remaining);
      if (piece.length === 0) return false;
      outputBytes += Buffer.byteLength(piece, "utf8");
      const ok = res.write(piece, "utf8");
      if (!ok) {
        const drained = await waitForDrainOrClose(res);
        if (!drained) return false;
      }
      return outputBytes < maxOutputBytes;
    };

    const dispatchEvent = async (): Promise<void> => {
      if (dataLines.length === 0) return;
      const payload = dataLines.join("\n");
      dataLines = [];
      const delta = parseSseDataPayload(payload);
      if (delta.kind === "done" || delta.kind === "error") {
        stop = true;
        return;
      }
      if (delta.kind === "malformed") {
        malformedStreak += 1;
        if (malformedStreak >= MAX_CONSECUTIVE_MALFORMED) {
          stop = true;
        }
        return;
      }
      malformedStreak = 0;
      if (delta.kind === "content" && delta.text !== undefined) {
        const canContinue = await writeDelta(delta.text);
        if (!canContinue) stop = true;
      }
    };

    const handleLine = async (line: string): Promise<void> => {
      if (line === "") {
        await dispatchEvent();
        return;
      }
      if (line.startsWith(":")) return;
      if (line.startsWith("data:")) {
        const value = line.startsWith("data: ") ? line.slice(6) : line.slice(5);
        dataLines.push(value);
      }
    };

    const feedText = async (chunkText: string): Promise<void> => {
      let text = chunkText;
      if (pendingCarriageReturn) {
        pendingCarriageReturn = false;
        if (text.startsWith("\n")) text = text.slice(1);
      }

      let start = 0;
      for (let i = 0; i < text.length && !stop; i += 1) {
        const code = text.charCodeAt(i);
        if (code !== 10 && code !== 13) continue;
        const segment = text.slice(start, i);
        if (lineBuffer.length + segment.length > MAX_SSE_BUFFER_CHARS) {
          stop = true;
          return;
        }
        const line = lineBuffer + segment;
        lineBuffer = "";
        if (code === 13) {
          if (i + 1 < text.length) {
            if (text.charCodeAt(i + 1) === 10) i += 1;
          } else {
            pendingCarriageReturn = true;
          }
        }
        start = i + 1;
        await handleLine(line);
      }

      if (!stop && start < text.length) {
        const tail = text.slice(start);
        if (lineBuffer.length + tail.length > MAX_SSE_BUFFER_CHARS) {
          stop = true;
          return;
        }
        lineBuffer += tail;
      }
    };

    resetIdleTimer();
    while (!stop && !clientClosed && !controller.signal.aborted) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch {
        break;
      }
      if (chunk.done) break;
      resetIdleTimer();
      upstreamBytes += chunk.value.byteLength;
      if (upstreamBytes > maxUpstreamBytes) {
        stop = true;
        break;
      }
      await feedText(decoder.decode(chunk.value, { stream: true }));
    }

    if (!stop && !clientClosed && streamAbortedReason === null) {
      const trailing = decoder.decode();
      if (trailing.length > 0) await feedText(trailing);
      if (!stop && lineBuffer.length > 0) {
        const line = lineBuffer;
        lineBuffer = "";
        await handleLine(line);
      }
      if (!stop && dataLines.length > 0) {
        await dispatchEvent();
      }
    }
  } finally {
    clearTimeout(connectTimer);
    clearTimeout(idleTimer);
    clearTimeout(totalTimer);
    res.off("close", onClientClose);
    if (reader !== null) {
      await reader.cancel().catch(() => {});
    }
    if (!controller.signal.aborted) {
      controller.abort();
    }
    if (res.headersSent && !res.writableEnded && !res.destroyed) {
      res.end();
    }
  }
}
