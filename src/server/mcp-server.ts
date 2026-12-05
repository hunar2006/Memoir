import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { ToolContext } from "../tools/context.js";
import { dispatchToolCall } from "../tools/dispatch.js";
import { toolFailure } from "../tools/errors.js";
import { isToolName, TOOL_DEFINITIONS } from "../tools/schemas.js";
import { packageVersion } from "../version.js";
import { SERVER_INSTRUCTIONS } from "./instructions.js";

const callParams = CallToolRequestSchema.shape.params;
// Preserve every argument key for Ajv. The SDK's Zod record silently drops "__proto__".
const toolCall = CallToolRequestSchema.extend({
  params: callParams.extend({
    arguments: callParams.shape.arguments.unwrap().valueType.optional(),
  }),
});

const version = packageVersion();

export function createMemoirServer(context: ToolContext): Server {
  const server = new Server(
    { name: "memoir", version },
    { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS },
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
