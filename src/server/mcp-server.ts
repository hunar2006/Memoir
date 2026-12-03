import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import {
  TOOL_DEFINITIONS,
  dispatchToolCall,
  isToolName,
  type ToolContext,
} from "../tools/index.js";

export const SERVER_NAME = "memoir";
export const SERVER_VERSION = "0.0.0";

/**
 * Creates the low-level MCP Server for Memoir.
 *
 * Uses the SDK's low-level `Server` class so that:
 * 1. `tools/list` serves the exact unmodified SPEC 7 JSON Schema objects
 *    alongside each tool's declared `outputSchema`.
 * 2. `tools/call` validates inputs with Ajv against those same schemas and
 *    preserves SPEC 13's `isError: true` + `structuredContent: { error }`
 *    shape on tool errors without the SDK stripping or rejecting it.
 */
export function createMemoirServer(context: ToolContext): Server {
  const server = new Server(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  // Never log raw SDK error messages, which may echo malformed JSON payloads.
  server.onerror = () => {
    context.logEvent("protocol_error");
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOL_DEFINITIONS.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema as {
        type: "object";
        properties?: Record<string, object>;
        required?: string[];
        [key: string]: unknown;
      },
      outputSchema: tool.outputSchema as {
        type: "object";
        properties?: Record<string, object>;
        required?: string[];
        [key: string]: unknown;
      },
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const toolName = request.params.name;
    if (!isToolName(toolName)) {
      throw new McpError(ErrorCode.InvalidParams, "Unknown tool");
    }

    return dispatchToolCall(context, toolName, request.params.arguments);
  });

  return server;
}
