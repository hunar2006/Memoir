import type http from "node:http";

export const ASK_PROVIDERS = [
  "ollama",
  "openui",
  "openrouter",
  "openai",
  "custom",
] as const;

export type AskProvider = (typeof ASK_PROVIDERS)[number];

export interface PublicSettings {
  readonly provider: AskProvider;
  readonly model: string;
  readonly baseUrl: string;
  readonly hasKey: boolean;
  readonly revision: string;
}

export type AskErrorCode =
  "INVALID_INPUT" | "PROVIDER_UNAVAILABLE" | "SETTINGS_CHANGED";

export class AskError extends Error {
  readonly code: AskErrorCode;

  constructor(code: AskErrorCode, message: string) {
    super(message);
    this.name = "AskError";
    this.code = code;
  }
}

export interface AskTimeouts {
  readonly connectMs?: number;
  readonly idleMs?: number;
  readonly totalMs?: number;
}

export interface AskLimits {
  readonly maxUpstreamBytes?: number;
  readonly maxOutputBytes?: number;
}

export interface AskOptions {
  readonly store: string;
  readonly configPath?: string;
  readonly libraryPrompt: string;
  readonly fetch?: typeof fetch;
  readonly timeouts?: AskTimeouts;
  readonly limits?: AskLimits;
}

export interface AskHandler {
  settings(): Promise<PublicSettings>;
  configure(body: Record<string, unknown>): Promise<PublicSettings>;
  /** Exactly what `stream` would send about this question and the user's notes, without sending it. */
  preview(body: Record<string, unknown>): Promise<{ text: string }>;
  stream(
    body: Record<string, unknown>,
    res: http.ServerResponse,
  ): Promise<void>;
}
