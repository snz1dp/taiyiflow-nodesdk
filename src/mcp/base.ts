import { TaiyiFlowError } from "../errors.js";
import { definedAttributes, endSpan, type Telemetry } from "../instrumentation.js";
import { toolCallArguments, ToolResult, type ToolCall } from "../models/tool.js";
import type { PluginManager, ToolExecutionContext } from "../plugins/manager.js";

export const MCP_PROTOCOL_VERSION = "2025-03-26";
const MAX_ERROR_MESSAGE_CHARS = 4096;

type JsonObject = Readonly<Record<string, unknown>>;

export class McpError extends TaiyiFlowError {}

export interface McpTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonObject;
}

/** The half of an MCP client that the tool registration needs. */
export interface McpClient {
  listTools(): Promise<readonly McpTool[]>;
  callTool(
    toolName: string,
    args: JsonObject,
    init?: { readonly signal?: AbortSignal },
  ): Promise<JsonObject>;
  close(): Promise<void>;
}

export function parseTools(result: JsonObject): McpTool[] {
  const tools = result["tools"];
  if (!Array.isArray(tools)) {
    throw new McpError("MCP tools/list result has no tools array");
  }
  const parsed: McpTool[] = [];
  for (const item of tools) {
    if (!isRecord(item)) {
      throw new McpError("MCP tool descriptor must be an object");
    }
    const name = item["name"];
    if (typeof name !== "string" || !name.trim()) {
      throw new McpError("MCP tool descriptor has no name");
    }
    const description = item["description"] ?? "";
    const schema = item["inputSchema"] ?? item["input_schema"] ?? { type: "object" };
    if (typeof description !== "string" || !isRecord(schema)) {
      throw new McpError("MCP tool descriptor has invalid metadata");
    }
    parsed.push({ name, description, inputSchema: schema });
  }
  return parsed;
}

export function parseResult(payload: unknown, requestId: number, method: string): JsonObject {
  if (!isRecord(payload) || payload["jsonrpc"] !== "2.0") {
    throw new McpError("Invalid MCP JSON-RPC response");
  }
  const responseId = payload["id"];
  if (typeof responseId === "boolean" || responseId !== requestId) {
    throw new McpError("MCP response id does not match request");
  }
  const error = payload["error"];
  if (isRecord(error)) {
    const message = String(error["message"] ?? "remote error");
    throw new McpError(`MCP ${method} failed: ${message.slice(0, MAX_ERROR_MESSAGE_CHARS)}`);
  }
  if (error !== undefined && error !== null) {
    throw new McpError(`MCP ${method} failed: remote error`);
  }
  const result = payload["result"];
  if (!isRecord(result)) {
    throw new McpError(`MCP ${method} response has no object result`);
  }
  return result;
}

/**
 * Registers every server tool as `c_{serverName}_{tool}` on the plugin manager, so it
 * passes through the same permission, Hook, cancellation and reporting chain as local tools.
 */
export async function registerTools(
  client: McpClient,
  serverName: string,
  pluginManager: PluginManager,
  init: { readonly transport?: string; readonly telemetry?: Telemetry } = {},
): Promise<string[]> {
  if (!serverName.trim()) {
    throw new RangeError("server_name is required");
  }
  const registered: string[] = [];
  for (const tool of await client.listTools()) {
    const registeredName = `c_${serverName}_${tool.name}`;
    pluginManager.register(
      registeredName,
      async (context: ToolExecutionContext, call: ToolCall) => {
        const span = init.telemetry?.startSpan(
          "mcp.call",
          definedAttributes({
            "mcp.method": "tools/call",
            "mcp.transport": init.transport,
            "mcp.tool": tool.name,
          }),
        );
        let result: JsonObject;
        try {
          result = await client.callTool(tool.name, toolCallArguments(call), {
            signal: context.signal,
          });
        } catch (error) {
          endSpan(span, { error });
          throw error;
        }
        endSpan(span);
        return ToolResult.ok(call.id, result);
      },
    );
    registered.push(registeredName);
  }
  return registered;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
