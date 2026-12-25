import { isReservedWriter } from "../git/index.js";
import { WRITER_PATTERN } from "../store/index.js";
import { ToolError } from "./errors.js";

export function requireClientIdentity(
  value = process.env.MEMOIR_CLIENT,
): string {
  if (
    value === undefined ||
    !WRITER_PATTERN.test(value) ||
    isReservedWriter(value)
  ) {
    throw new ToolError("CLIENT_UNIDENTIFIED");
  }
  return value;
}
