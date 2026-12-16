import type http from "node:http";
import { countCodePoints } from "../../store/index.js";
import { buildAskMessages, buildUserPrompt } from "./prompt.js";
import { MAX_QUESTION_CODE_POINTS, retrieveAskContext } from "./retrieval.js";
import {
  defaultAskConfigPath,
  loadAskConfig,
  sameRevision,
  toPublicSettings,
  updateAskConfig,
} from "./settings.js";
import { streamChatCompletion } from "./stream.js";
import {
  AskError,
  type AskHandler,
  type AskOptions,
  type PublicSettings,
} from "./types.js";

export {
  ASK_PROVIDERS,
  AskError,
  type AskErrorCode,
  type AskHandler,
  type AskLimits,
  type AskOptions,
  type AskProvider,
  type AskTimeouts,
  type PublicSettings,
} from "./types.js";
export {
  PROVIDER_DEFAULTS,
  defaultAskConfigPath,
  type ProviderPreset,
} from "./settings.js";

const MAX_REVISION_LENGTH = 128;
const ALLOWED_STREAM_KEYS = new Set(["question", "revision"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseStreamBody(body: Record<string, unknown>): {
  readonly question: string;
  readonly revision: string;
} {
  if (!isPlainObject(body)) {
    throw new AskError("INVALID_INPUT", "Request body must be a JSON object.");
  }
  for (const key of Object.keys(body)) {
    if (!ALLOWED_STREAM_KEYS.has(key) && body[key] !== undefined) {
      throw new AskError("INVALID_INPUT", `Unknown request field "${key}".`);
    }
  }
  if (typeof body.question !== "string") {
    throw new AskError("INVALID_INPUT", "question must be a string.");
  }
  const question = body.question.trim();
  if (
    question.length === 0 ||
    question.includes("\0") ||
    countCodePoints(question) > MAX_QUESTION_CODE_POINTS
  ) {
    throw new AskError("INVALID_INPUT", "Invalid question.");
  }
  if (typeof body.revision !== "string") {
    throw new AskError("INVALID_INPUT", "revision must be a string.");
  }
  const revision = body.revision.trim();
  if (
    revision.length === 0 ||
    revision.length > MAX_REVISION_LENGTH ||
    revision.includes("\0")
  ) {
    throw new AskError("INVALID_INPUT", "Invalid revision.");
  }
  return { question, revision };
}

export function createAsk(options: AskOptions): AskHandler {
  if (typeof options.store !== "string" || options.store.trim() === "") {
    throw new AskError("INVALID_INPUT", "store path is required.");
  }
  if (typeof options.libraryPrompt !== "string") {
    throw new AskError("INVALID_INPUT", "libraryPrompt must be a string.");
  }

  const store = options.store;
  const libraryPrompt = options.libraryPrompt;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const resolveConfigPath = () => options.configPath ?? defaultAskConfigPath();

  let writeQueue: Promise<unknown> = Promise.resolve();

  return {
    async settings(): Promise<PublicSettings> {
      const config = await loadAskConfig(resolveConfigPath(), store);
      return toPublicSettings(config);
    },

    configure(body: Record<string, unknown>): Promise<PublicSettings> {
      const task = writeQueue.then(async () => {
        const config = await updateAskConfig(resolveConfigPath(), store, body);
        return toPublicSettings(config);
      });
      writeQueue = task.catch(() => {});
      return task;
    },

    async preview(body: Record<string, unknown>): Promise<{
      text: string;
      query: string;
      projects: readonly string[];
    }> {
      const { question } = parseStreamBody(body);
      // Same retrieval and prompt builder as stream, so the preview cannot drift from what is sent.
      const retrieval = await retrieveAskContext(store, question);
      return {
        text: buildUserPrompt(question, retrieval),
        query: retrieval.ftsQuery,
        projects: retrieval.detectedProjects,
      };
    },

    async stream(
      body: Record<string, unknown>,
      res: http.ServerResponse,
    ): Promise<void> {
      const { question, revision } = parseStreamBody(body);
      const config = await loadAskConfig(resolveConfigPath(), store);
      if (!sameRevision(revision, config.revision)) {
        throw new AskError(
          "SETTINGS_CHANGED",
          "Provider settings changed. Reload settings and try again.",
        );
      }

      const retrieval = await retrieveAskContext(store, question);
      const messages = buildAskMessages(libraryPrompt, question, retrieval);

      await streamChatCompletion({
        config,
        messages,
        res,
        fetchImpl,
        ...(options.timeouts ? { timeouts: options.timeouts } : {}),
        ...(options.limits ? { limits: options.limits } : {}),
      });
    },
  };
}
