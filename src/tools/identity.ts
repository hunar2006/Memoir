import { WRITER_PATTERN } from "../store/index.js";
import { TOOL_ERROR_CODES, ToolError } from "./errors.js";

export const MEMOIR_CLIENT_ENV = "MEMOIR_CLIENT";

export const RESERVED_CLIENT_IDS: ReadonlySet<string> = new Set([
  "import-chatgpt",
  "import-claude",
  "external",
  "user",
]);

export type ClientIdentityRejectionReason = "missing" | "invalid" | "reserved";

export type ClientIdentityResult =
  | { readonly ok: true; readonly clientId: string }
  | { readonly ok: false; readonly reason: ClientIdentityRejectionReason };

export function resolveClientIdentity(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ClientIdentityResult {
  const value = env[MEMOIR_CLIENT_ENV];
  if (value === undefined || value.length === 0) {
    return { ok: false, reason: "missing" };
  }
  if (!WRITER_PATTERN.test(value)) {
    return { ok: false, reason: "invalid" };
  }
  if (RESERVED_CLIENT_IDS.has(value)) {
    return { ok: false, reason: "reserved" };
  }
  return { ok: true, clientId: value };
}

export function requireClientIdentity(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const identity = resolveClientIdentity(env);
  if (!identity.ok) {
    throw new ToolError(TOOL_ERROR_CODES.CLIENT_UNIDENTIFIED);
  }
  return identity.clientId;
}
