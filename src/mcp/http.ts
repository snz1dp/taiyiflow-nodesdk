import { ConfigurationError } from "../errors.js";
import type { Telemetry } from "../instrumentation.js";
import { NOOP_LOGGER, type Logger } from "../logger.js";
import type { PluginManager } from "../plugins/manager.js";
import { SseFrameParser } from "../transport/sse.js";
import {
  MCP_PROTOCOL_VERSION,
  McpError,
  type McpClient,
  type McpTool,
  parseResult,
  parseTools,
  registerTools,
} from "./base.js";

export interface StreamableHttpMcpInit {
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  /** Replaces the global `fetch`, for tests and custom agents. */
  readonly fetch?: typeof globalThis.fetch;
  readonly logger?: Logger;
}

/** Speaks MCP Streamable HTTP over one POST endpoint; JSON and SSE responses are both read. */
export class StreamableHttpMcpClient implements McpClient {
  private readonly headers: Readonly<Record<string, string>>;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly send: typeof globalThis.fetch;
  private readonly logger: Logger;
  private requestId = 0;
  private sessionIdValue: string | undefined;
  private initialized = false;
  private closed = false;
  private initializing: Promise<void> | undefined;

  constructor(
    readonly serverUrl: string,
    init: StreamableHttpMcpInit = {},
  ) {
    if (!/^https?:\/\//i.test(serverUrl)) {
      throw new ConfigurationError("MCP server_url must use HTTP or HTTPS");
    }
    const timeoutMs = init.timeoutMs ?? 30_000;
    const maxResponseBytes = init.maxResponseBytes ?? 1024 * 1024;
    if (!(timeoutMs > 0) || !(maxResponseBytes > 0)) {
      throw new ConfigurationError("MCP timeout and response limit must be positive");
    }
    this.headers = { ...init.headers };
    this.timeoutMs = timeoutMs;
    this.maxResponseBytes = maxResponseBytes;
    this.send = init.fetch ?? ((input, options) => globalThis.fetch(input, options));
    this.logger = init.logger ?? NOOP_LOGGER;
  }

  /** The session the server granted during `initialize`, when it issued one. */
  get sessionId(): string | undefined {
    return this.sessionIdValue;
  }

  async listTools(): Promise<readonly McpTool[]> {
    await this.ensureInitialized();
    return parseTools(await this.request("tools/list", {}));
  }

  /** A cancelled call rejects with the abort reason and is never replayed. */
  async callTool(
    toolName: string,
    args: Readonly<Record<string, unknown>>,
    init: { readonly signal?: AbortSignal } = {},
  ): Promise<Readonly<Record<string, unknown>>> {
    await this.ensureInitialized();
    return await this.request("tools/call", { name: toolName, arguments: args }, init.signal);
  }

  async registerTools(
    serverName: string,
    pluginManager: PluginManager,
    init: { readonly telemetry?: Telemetry } = {},
  ): Promise<string[]> {
    const registered = await registerTools(this, serverName, pluginManager, {
      transport: "http",
      telemetry: init.telemetry,
    });
    pluginManager.registerCloseable(this);
    return registered;
  }

  /** Ends the server session when one was granted; safe to call more than once. */
  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.initialized && this.sessionIdValue) {
      try {
        const response = await this.send(this.serverUrl, {
          method: "DELETE",
          headers: { ...this.headers, "Mcp-Session-Id": this.sessionIdValue },
          redirect: "manual",
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (response.status >= 400) {
          this.logger.warn(`MCP session termination returned HTTP ${response.status}`);
        }
      } catch {
        this.logger.warn("MCP session termination failed");
      }
    }
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initialized) {
      return;
    }
    this.initializing ??= this.initialize().finally(() => {
      this.initializing = undefined;
    });
    await this.initializing;
  }

  private async initialize(): Promise<void> {
    this.assertNotClosed();
    await this.request("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "taiyiflow-sdk", version: "1.0.0" },
    });
    await this.post({ jsonrpc: "2.0", method: "notifications/initialized" });
    this.initialized = true;
  }

  private async request(
    method: string,
    params: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<Readonly<Record<string, unknown>>> {
    const requestId = ++this.requestId;
    const body = await this.post({ jsonrpc: "2.0", id: requestId, method, params }, signal);
    if (body === undefined) {
      throw new McpError(`MCP ${method} response is empty`);
    }
    const [contentType, content] = body;
    const payload = contentType.toLowerCase().includes("text/event-stream")
      ? matchingSsePayload(content, requestId)
      : decodeJson(content);
    return parseResult(payload, requestId, method);
  }

  /** Returns the content type and body, or undefined for an accepted notification or empty body. */
  private async post(
    payload: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<readonly [string, Uint8Array] | undefined> {
    this.assertNotClosed();
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...this.headers,
    };
    if (this.sessionIdValue) {
      headers["Mcp-Session-Id"] = this.sessionIdValue;
    }
    const timeout = AbortSignal.timeout(this.timeoutMs);
    let response: Response;
    try {
      response = await this.send(this.serverUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        redirect: "manual",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      const sessionId = response.headers.get("Mcp-Session-Id");
      if (sessionId?.trim()) {
        this.sessionIdValue = sessionId.trim();
      }
      const content = await readLimited(response, this.maxResponseBytes);
      if (response.status < 200 || response.status >= 300) {
        throw new McpError(`MCP HTTP error ${response.status}`);
      }
      if (response.status === 202 || !hasContent(content)) {
        return undefined;
      }
      return [response.headers.get("Content-Type") ?? "", content];
    } catch (error) {
      if (signal?.aborted) {
        throw signal.reason;
      }
      if (error instanceof McpError) {
        throw error;
      }
      throw new McpError(
        timeout.aborted ? "MCP HTTP request timed out" : "MCP HTTP request failed",
        { cause: error },
      );
    }
  }

  private assertNotClosed(): void {
    if (this.closed) {
      throw new McpError("MCP HTTP client is closed");
    }
  }
}

async function readLimited(response: Response, limit: number): Promise<Uint8Array> {
  if (!response.body) {
    return new Uint8Array();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      length += value.byteLength;
      if (length > limit) {
        throw new McpError("MCP HTTP response size limit exceeded");
      }
      chunks.push(value);
    }
  } finally {
    // Releases the connection when the limit stopped the read early.
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks);
}

function hasContent(content: Uint8Array): boolean {
  return content.some((byte) => byte !== 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d);
}

function decodeJson(content: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(content));
  } catch (cause) {
    throw new McpError("Invalid MCP JSON response", { cause });
  }
}

function matchingSsePayload(content: Uint8Array, requestId: number): unknown {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(content);
  } catch (cause) {
    throw new McpError("Invalid MCP SSE encoding", { cause });
  }
  const parser = new SseFrameParser();
  let matched: unknown = undefined;
  for (const frame of parser.push(text, true)) {
    const payload = decodeJson(Buffer.from(frame.data, "utf8"));
    if (isRecord(payload) && payload["id"] === requestId) {
      matched = payload;
    }
  }
  if (matched === undefined) {
    throw new McpError("MCP SSE response has no matching JSON-RPC id");
  }
  return matched;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
