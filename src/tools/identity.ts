import { WRITER_PATTERN } from "../store/validate.js";
import { ToolError } from "./errors.js";

const reservedClients = new Set([
  "import-chatgpt",
  "import-claude",
  "import-repo",
  "external",
  "user",
]);

export function isValidClientIdentity(value: unknown): value is string {
  return (
    typeof value === "string" &&
    WRITER_PATTERN.test(value) &&
    !reservedClients.has(value)
  );
}

export function requireClientIdentity(
  value = process.env.MEMOIR_CLIENT,
): string {
  if (!isValidClientIdentity(value)) {
    throw new ToolError("CLIENT_UNIDENTIFIED");
  }
  return value;
}
