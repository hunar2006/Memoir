import { WRITER_PATTERN } from "../store/index.js";
import { ToolError } from "./errors.js";

const reservedClients = new Set([
  "import-chatgpt",
  "import-claude",
  "import-repo",
  "external",
  "user",
]);

export function requireClientIdentity(
  value = process.env.MEMOIR_CLIENT,
): string {
  if (
    value === undefined ||
    !WRITER_PATTERN.test(value) ||
    reservedClients.has(value)
  ) {
    throw new ToolError("CLIENT_UNIDENTIFIED");
  }
  return value;
}
