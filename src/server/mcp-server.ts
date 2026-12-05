import { readFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { ToolContext } from "../tools/context.js";
import { dispatchToolCall } from "../tools/dispatch.js";
import { toolFailure } from "../tools/errors.js";
import { isToolName, TOOL_DEFINITIONS } from "../tools/schemas.js";

const callParams = CallToolRequestSchema.shape.params;
// Preserve every argument key for Ajv. The SDK's Zod record silently drops "__proto__".
const toolCall = CallToolRequestSchema.extend({
  params: callParams.extend({
    arguments: callParams.shape.arguments.unwrap().valueType.optional(),
  }),
});

// Same relative path from src/server and dist/server, and package.json ships with
// the package. A build elsewhere (tests) reports 0.0.0 rather than failing to start.
function packageVersion(): string {
  try {
    const pkg: unknown = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
    );
    const version = (pkg as { version?: unknown }).version;
    return typeof version === "string" ? version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}
const version = packageVersion();

export function createMemoirServer(context: ToolContext): Server {
  const server = new Server(
    { name: "memoir", version },
    { capabilities: { tools: {} } },
  );
  server.onerror = () => {
    process.stderr.write("[memoir] PROTOCOL_ERROR\n");
  };
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: TOOL_DEFINITIONS,
  }));
  server.setRequestHandler(toolCall, ({ params }) =>
    isToolName(params.name)
      ? dispatchToolCall(context, params.name, params.arguments)
      : toolFailure("INVALID_INPUT"),
  );
  return server;
}
