import { NOOP_LOGGER, type Logger } from "../logger.js";
import { isRecord } from "../models/wire.js";
import { redact } from "../errors.js";
import { StreamableHttpMcpClient } from "../mcp/http.js";
import { StdioMcpManager, StdioMcpPolicy, StdioMcpServerConfig } from "../mcp/stdio.js";
import type { PluginManager } from "../plugins/manager.js";

// The Worker replaces the desktop client, so it asks for both desktop and web
// servers; the platform already filters to enabled via-client servers.
export const PLATFORM_MCP_CLIENT_TYPES = ["desktop", "web"] as const;
const SUPPORTED_SERVER_TYPES: ReadonlySet<string> = new Set(["stdio", "streamable_http"]);
const LIST_REFRESH_MS = 10 * 60 * 1000;

export interface McpListClient {
  list(flowId: string, init: { clientType?: string }): Promise<unknown>;
}

export interface PlatformMcpConnectorInit {
  readonly workspace: string;
  /** Stdio launch commands the Worker may start; every other stdio server is skipped. */
  readonly allowedCommands?: readonly string[];
  readonly requestTimeoutMs?: number;
  readonly listClient?: McpListClient;
  readonly logger?: Logger;
}

/** Mirror of the desktop buildAuthHeaders (no user identity token). */
export function buildMcpAuthHeaders(authConfig: unknown): Record<string, string> {
  const headers: Record<string, string> = {};
  if (!isRecord(authConfig)) {
    return headers;
  }
  const type = authConfig["type"];
  const token = authConfig["token"];
  const key = authConfig["key"];
  if (type === "bearer" && typeof token === "string" && token !== "") {
    headers["Authorization"] = `Bearer ${token}`;
  } else if (type === "api_key" && typeof key === "string" && key !== "") {
    const header = authConfig["header"];
    headers[typeof header === "string" && header !== "" ? header : "X-API-Key"] = key;
  }
  const extra = authConfig["headers"];
  if (isRecord(extra)) {
    for (const [name, value] of Object.entries(extra)) {
      if (typeof value === "string") {
        headers[name] = value;
      }
    }
  }
  return headers;
}

/**
 * Connects the platform's via-client MCP servers for a flow (D9). Each server is
 * connected once per flow; its tools are registered as `c_{server}_{tool}` and
 * their definitions grouped by server name for `client_mcp_servers`. A failing
 * server is skipped and never blocks the session.
 */
export class PlatformMcpConnector {
  private readonly listClient: McpListClient;
  private readonly stdio: StdioMcpManager;
  private readonly groups = new Map<string, Map<string, readonly Record<string, unknown>[]>>();
  private readonly listedAt = new Map<string, number>();
  private readonly refreshing = new Map<string, Promise<void>>();
  private readonly logger: Logger;

  constructor(
    listClient: McpListClient,
    private readonly init: PlatformMcpConnectorInit,
  ) {
    this.listClient = init.listClient ?? listClient;
    this.logger = init.logger ?? NOOP_LOGGER;
    const requestTimeoutMs = init.requestTimeoutMs ?? 30_000;
    this.stdio = new StdioMcpManager(
      new StdioMcpPolicy({
        workspace: init.workspace,
        allowedCommands: init.allowedCommands ?? [],
      }),
      { requestTimeoutMs },
    );
  }

  /** Server name -> tool definitions (`name` is the raw tool name; the platform prefixes it). */
  async connect(
    flowId: string,
    plugins: PluginManager,
  ): Promise<Record<string, readonly unknown[]>> {
    // Sessions on one flow share a single refresh; later callers reuse its result.
    await (this.refreshing.get(flowId) ?? Promise.resolve());
    const running = (async () => {
      if (Date.now() - (this.listedAt.get(flowId) ?? 0) >= LIST_REFRESH_MS) {
        await this.reload(flowId, plugins);
      }
    })();
    const tracked = running.then(
      () => undefined,
      () => undefined,
    );
    this.refreshing.set(flowId, tracked);
    try {
      await running;
    } finally {
      if (this.refreshing.get(flowId) === tracked) {
        this.refreshing.delete(flowId);
      }
    }
    return Object.fromEntries(
      [...(this.groups.get(flowId) ?? new Map())].map(([name, group]) => [name, [...group]]),
    );
  }

  private async reload(flowId: string, plugins: PluginManager): Promise<void> {
    this.listedAt.set(flowId, Date.now());
    const servers = new Map<string, Record<string, unknown>>();
    for (const clientType of PLATFORM_MCP_CLIENT_TYPES) {
      let listed: unknown;
      try {
        listed = await this.listClient.list(flowId, { clientType });
      } catch (error) {
        this.logger.warn(`Platform MCP server list unavailable: ${redact(error)}`);
        continue;
      }
      if (!Array.isArray(listed)) {
        continue;
      }
      for (const server of listed) {
        if (isRecord(server) && typeof server["id"] === "string") {
          if (!servers.has(server["id"])) {
            servers.set(server["id"], server);
          }
        }
      }
    }
    let groups = this.groups.get(flowId);
    if (!groups) {
      groups = new Map();
      this.groups.set(flowId, groups);
    }
    for (const server of servers.values()) {
      const name = server["name"];
      if (typeof name !== "string" || name.trim() === "" || groups.has(name)) {
        continue;
      }
      if (server["default_enabled"] === false) {
        this.logger.info(`Platform MCP server ${name} is disabled by default; skipped`);
        continue;
      }
      const serverType = server["server_type"];
      if (typeof serverType !== "string" || !SUPPORTED_SERVER_TYPES.has(serverType)) {
        this.logger.info(
          `Platform MCP server ${name} has unsupported type ${String(serverType)}; skipped`,
        );
        continue;
      }
      try {
        groups.set(name, await this.connectServer(name, server, serverType, plugins));
      } catch (error) {
        this.logger.warn(`Platform MCP server ${name} skipped: ${redact(error)}`);
      }
    }
  }

  private async connectServer(
    name: string,
    server: Record<string, unknown>,
    serverType: string,
    plugins: PluginManager,
  ): Promise<readonly Record<string, unknown>[]> {
    const serverUrl = typeof server["server_url"] === "string" ? server["server_url"] : "";
    const prefix = `c_${name}_`;
    let registered: readonly string[];
    if (serverType === "stdio") {
      registered = await this.stdio.registerTools(
        name,
        StdioMcpServerConfig.parse(serverUrl),
        plugins,
      );
    } else {
      const client = new StreamableHttpMcpClient(serverUrl, {
        headers: buildMcpAuthHeaders(server["auth_config"]),
        timeoutMs: this.init.requestTimeoutMs,
      });
      registered = await client.registerTools(name, plugins);
    }
    const live = new Set(registered.map((toolName) => toolName.slice(prefix.length)));
    const tools = server["tools"];
    const definitions: Record<string, unknown>[] = [];
    for (const tool of Array.isArray(tools) ? tools : []) {
      if (!isRecord(tool) || typeof tool["name"] !== "string") {
        continue;
      }
      if (!live.has(tool["name"]) || tool["enabled"] === false) {
        continue;
      }
      const schema = tool["input_schema"];
      definitions.push({
        name: tool["name"],
        description: typeof tool["description"] === "string" ? tool["description"] : tool["name"],
        input_schema: isRecord(schema)
          ? structuredClone(schema)
          : { type: "object", properties: {} },
      });
    }
    return definitions;
  }

  async close(): Promise<void> {
    await this.stdio.close();
  }
}
