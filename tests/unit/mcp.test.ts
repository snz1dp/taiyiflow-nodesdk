import { inspect } from "node:util";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  ConfigurationError,
  McpError,
  PluginManager,
  StdioMcpClient,
  StdioMcpManager,
  StdioMcpPolicy,
  StdioMcpServerConfig,
  StreamableHttpMcpClient,
  ToolCall,
  takeFrames,
  type StdioMcpPolicyInit,
  type StdioMcpProcess,
  type StdioMcpServerConfigInit,
} from "../../src/index.js";
import type { Logger } from "../../src/logger.js";
import { readText, startServer, type TestServer } from "../support/server.js";

const servers: TestServer[] = [];
const managers: StdioMcpManager[] = [];
const plugins: PluginManager[] = [];
const clients: StreamableHttpMcpClient[] = [];
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await Promise.all(managers.splice(0).map((manager) => manager.close()));
  await Promise.all(plugins.splice(0).map((manager) => manager.close()));
  await Promise.all(servers.splice(0).map((server) => server.close()));
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function temporaryDirectory(prefix: string): string {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  directories.push(directory);
  return directory;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** `undefined` when the promise fulfils, otherwise the rejection reason. */
function failure(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (error: unknown) => error,
  );
}

async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !condition(); attempt += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  expect(condition()).toBe(true);
}

interface Seen {
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly session: string | undefined;
}

describe("StreamableHttpMcpClient", () => {
  it("initializes a session, lists tools and registers them on the plugin manager", async () => {
    const seen: Seen[] = [];
    let deletions = 0;
    const server = await startServer(async (request, response) => {
      if (request.method === "DELETE") {
        expect(request.headers["mcp-session-id"]).toBe("session-1");
        deletions += 1;
        response.writeHead(200).end();
        return;
      }
      const payload = JSON.parse(await readText(request)) as Record<string, unknown>;
      const method = payload["method"];
      seen.push({
        method: method as string,
        params: (payload["params"] ?? {}) as Record<string, unknown>,
        session: request.headers["mcp-session-id"] as string | undefined,
      });
      if (method === "notifications/initialized") {
        response.writeHead(202).end();
        return;
      }
      const result =
        method === "tools/list"
          ? {
              tools: [
                { name: "lookup", description: "Lookup data", inputSchema: { type: "object" } },
              ],
            }
          : method === "tools/call"
            ? { content: [{ type: "text", text: "done" }] }
            : {};
      response
        .writeHead(200, {
          "Content-Type": "application/json",
          ...(method === "initialize" ? { "Mcp-Session-Id": "session-1" } : {}),
        })
        .end(JSON.stringify({ jsonrpc: "2.0", id: payload["id"], result }));
    });
    servers.push(server);
    const client = new StreamableHttpMcpClient(`${server.url}/`);
    clients.push(client);
    const manager = new PluginManager();
    plugins.push(manager);

    expect(await client.registerTools("remote", manager)).toEqual(["c_remote_lookup"]);
    expect((await client.listTools()).map((tool) => tool.name)).toEqual(["lookup"]);
    const result = await manager.execute(
      { sessionId: "session-1" },
      ToolCall.fromWire({ id: "call-1", name: "c_remote_lookup", arguments: { key: "value" } }),
    );
    expect(result.result).toEqual({ content: [{ type: "text", text: "done" }] });
    expect(client.sessionId).toBe("session-1");

    await manager.close();
    await client.close();

    expect(seen.map((entry) => entry.method)).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/list",
      "tools/list",
      "tools/call",
    ]);
    expect(seen[0]?.session).toBeUndefined();
    expect(seen.slice(1).every((entry) => entry.session === "session-1")).toBe(true);
    expect(seen.at(-1)?.params).toEqual({ name: "lookup", arguments: { key: "value" } });
    expect(deletions).toBe(1);
    await expect(client.listTools()).rejects.toThrow("MCP HTTP client is closed");
    expect(deletions).toBe(1);
  });

  it("reads the JSON-RPC response that matches the request id from an SSE body", async () => {
    let deletions = 0;
    const server = await startServer(async (request, response) => {
      if (request.method === "DELETE") {
        deletions += 1;
        response.writeHead(200).end();
        return;
      }
      const payload = JSON.parse(await readText(request)) as Record<string, unknown>;
      if (payload["method"] === "notifications/initialized") {
        response.writeHead(202).end();
        return;
      }
      const body =
        'data: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n' +
        'data: {"jsonrpc":"2.0","id":999,"result":{}}\n\n' +
        `data: {"jsonrpc":"2.0","id":${payload["id"]},"result":{"tools":[]}}\n\n`;
      response.writeHead(200, { "Content-Type": "text/event-stream" }).end(body);
    });
    servers.push(server);
    const client = new StreamableHttpMcpClient(`${server.url}/sse`);
    clients.push(client);

    expect(await client.listTools()).toEqual([]);
    await client.close();
    // No session was granted, so there is nothing to terminate.
    expect(deletions).toBe(0);
  });

  it("does not replay a cancelled tools/call", async () => {
    let calls = 0;
    let posts = 0;
    const started = deferred();
    const server = await startServer(async (request, response) => {
      const payload = JSON.parse(await readText(request)) as Record<string, unknown>;
      posts += 1;
      const method = payload["method"];
      if (method === "notifications/initialized") {
        response.writeHead(202).end();
        return;
      }
      if (method === "tools/call") {
        calls += 1;
        started.resolve();
        return;
      }
      response.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: payload["id"],
          result: method === "tools/list" ? { tools: [] } : {},
        }),
      );
    });
    servers.push(server);
    const client = new StreamableHttpMcpClient(`${server.url}/cancel`);
    clients.push(client);
    await client.listTools();

    const controller = new AbortController();
    const calling = client.callTool("slow", {}, { signal: controller.signal });
    const outcome = failure(calling);
    await started.promise;
    controller.abort();
    expect(await outcome).toBe(controller.signal.reason);

    expect(calls).toBe(1);
    // initialize, notifications/initialized, tools/list and the single tools/call
    expect(posts).toBe(4);
  });

  it.each([
    [
      "a remote error",
      async (_request: IncomingMessage, response: ServerResponse, id: unknown) => {
        response
          .writeHead(200, { "Content-Type": "application/json" })
          .end(
            JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32602, message: "bad tool" } }),
          );
      },
      "MCP tools/call failed: bad tool",
    ],
    [
      "an HTTP error",
      async (request: IncomingMessage, response: ServerResponse) => {
        await readText(request);
        response.writeHead(503).end("unavailable");
      },
      "MCP HTTP error 503",
    ],
    [
      "an oversized body",
      async (request: IncomingMessage, response: ServerResponse, id: unknown) => {
        await readText(request);
        response
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id, result: { pad: "x".repeat(2048) } }));
      },
      "MCP HTTP response size limit exceeded",
    ],
    [
      "a mismatched id",
      async (request: IncomingMessage, response: ServerResponse) => {
        await readText(request);
        response
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id: 999, result: {} }));
      },
      "MCP response id does not match request",
    ],
  ])("fails tools/call with %s", async (_name, reply, message) => {
    const server = await startServer(async (request, response) => {
      const payload = JSON.parse(await readText(request)) as Record<string, unknown>;
      if (payload["method"] !== "tools/call") {
        response.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: payload["id"],
            result: payload["method"] === "tools/list" ? { tools: [] } : {},
          }),
        );
        return;
      }
      await reply(request, response, payload["id"]);
    });
    servers.push(server);
    const client = new StreamableHttpMcpClient(server.url, { maxResponseBytes: 1024 });
    clients.push(client);
    await client.listTools();
    await expect(client.callTool("tool", {})).rejects.toThrow(message);
  });

  it("times out a request the server never answers", async () => {
    const server = await startServer(async (request, response) => {
      const payload = JSON.parse(await readText(request)) as Record<string, unknown>;
      if (payload["method"] !== "tools/call") {
        response.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: payload["id"],
            result: payload["method"] === "tools/list" ? { tools: [] } : {},
          }),
        );
      }
    });
    servers.push(server);
    const client = new StreamableHttpMcpClient(server.url, { timeoutMs: 150 });
    clients.push(client);
    await client.listTools();
    await expect(client.callTool("tool", {})).rejects.toThrow("MCP HTTP request timed out");
  });

  it("warns through the logger when the session cannot be terminated", async () => {
    const warnings: string[] = [];
    const logger: Logger = {
      debug: () => undefined,
      info: () => undefined,
      error: () => undefined,
      warn: (text) => warnings.push(text),
    };
    const server = await startServer(async (request, response) => {
      if (request.method === "DELETE") {
        response.writeHead(500).end();
        return;
      }
      const payload = JSON.parse(await readText(request)) as Record<string, unknown>;
      response
        .writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "s" })
        .end(JSON.stringify({ jsonrpc: "2.0", id: payload["id"], result: { tools: [] } }));
    });
    servers.push(server);
    const client = new StreamableHttpMcpClient(server.url, { logger, timeoutMs: 1_000 });
    await client.listTools();

    await client.close();
    await client.close();

    expect(warnings).toEqual(["MCP session termination returned HTTP 500"]);
  });

  it("rejects an invalid server URL and options", () => {
    expect(() => new StreamableHttpMcpClient("stdio://x")).toThrow(
      new ConfigurationError("MCP server_url must use HTTP or HTTPS"),
    );
    expect(() => new StreamableHttpMcpClient("https://a.test", { timeoutMs: 0 })).toThrow(
      new ConfigurationError("MCP timeout and response limit must be positive"),
    );
    expect(() => new StreamableHttpMcpClient("https://a.test", { maxResponseBytes: -1 })).toThrow(
      ConfigurationError,
    );
  });
});

class FakeProcess implements StdioMcpProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  readonly exited: Promise<void>;
  private readonly exitedResolver = deferred();
  private incoming = "";

  constructor(private readonly factory: FakeProcessFactory) {
    this.exited = this.exitedResolver.promise;
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (chunk: string) => {
      this.incoming += chunk;
      for (;;) {
        const newline = this.incoming.indexOf("\n");
        if (newline < 0) {
          return;
        }
        const line = this.incoming.slice(0, newline);
        this.incoming = this.incoming.slice(newline + 1);
        if (line.trim()) {
          void this.factory.respond(this, JSON.parse(line) as Record<string, unknown>);
        }
      }
    });
  }

  kill(signal?: NodeJS.Signals): void {
    if (this.exitCode === null) {
      this.exitCode = signal === "SIGKILL" ? -9 : -15;
      this.stdin.end();
      this.stdout.end();
      this.stderr.end();
      this.exitedResolver.resolve();
    }
  }
}

class FakeProcessFactory {
  framed = false;
  hangCalls = false;
  oversizedList = false;
  failStart: Error | undefined;
  onInitialize: ((process: FakeProcess) => void) | undefined;
  readonly processes: FakeProcess[] = [];
  readonly invocations: Array<{
    command: string;
    args: readonly string[];
    cwd: string;
    env: Readonly<Record<string, string>>;
  }> = [];
  callCount = 0;
  readonly callStarted = deferred();

  async spawn(
    command: string,
    args: readonly string[],
    options: { readonly cwd: string; readonly env: Readonly<Record<string, string>> },
  ): Promise<StdioMcpProcess> {
    if (this.failStart) {
      throw this.failStart;
    }
    this.invocations.push({ command, args, cwd: options.cwd, env: options.env });
    const process = new FakeProcess(this);
    this.processes.push(process);
    return process;
  }

  async respond(process: FakeProcess, payload: Record<string, unknown>): Promise<void> {
    const method = payload["method"];
    if (method === "notifications/initialized") {
      return;
    }
    if (method === "initialize" && this.onInitialize) {
      this.onInitialize(process);
      return;
    }
    if (method === "tools/call") {
      this.callCount += 1;
      this.callStarted.resolve();
      if (this.hangCalls) {
        return;
      }
    }
    let result: Record<string, unknown> = {};
    if (method === "tools/list" && this.oversizedList) {
      process.stdout.write(`${"x".repeat(2048)}\n`);
      return;
    }
    if (method === "tools/list") {
      result = { tools: [{ name: "local", inputSchema: { type: "object" } }] };
    } else if (method === "tools/call") {
      result = { content: [{ type: "text", text: "local done" }] };
    }
    const response = JSON.stringify({ jsonrpc: "2.0", id: payload["id"], result });
    if (method === "tools/list" && this.framed) {
      const frame = Buffer.from(
        `Content-Length: ${Buffer.byteLength(response)}\r\n\r\n${response}`,
      );
      process.stdout.write(frame.subarray(0, 11));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      process.stdout.write(frame.subarray(11));
      return;
    }
    process.stdout.write(`${response}\n`);
  }
}

function policy(workspace: string, overrides: Partial<StdioMcpPolicyInit> = {}): StdioMcpPolicy {
  return new StdioMcpPolicy({
    workspace,
    allowedCommands: ["fake-mcp"],
    inheritedEnvironment: [],
    maxLifetimeMs: 60_000,
    ...overrides,
  });
}

function config(init: StdioMcpServerConfigInit = { command: "fake-mcp" }): StdioMcpServerConfig {
  return new StdioMcpServerConfig(init.command, init.args ?? ["serve"], init.env, init.cwd);
}

function manager(
  owner: StdioMcpPolicy,
  factory: FakeProcessFactory,
  init: { requestTimeoutMs?: number } = {},
): StdioMcpManager {
  const created = new StdioMcpManager(owner, {
    ...init,
    processFactory: (command, args, options) => factory.spawn(command, args, options),
  });
  managers.push(created);
  return created;
}

describe("StdioMcpManager", () => {
  it("reads framed responses, registers tools and owns the process", async () => {
    const workspace = temporaryDirectory("taiyiflow-mcp-ws-");
    const factory = new FakeProcessFactory();
    factory.framed = true;
    const owner = manager(policy(workspace, { allowedEnvironment: ["MCP_MODE"] }), factory);
    const server = config({ command: "fake-mcp", args: ["serve"], env: { MCP_MODE: "test" } });
    const tools = new PluginManager();
    plugins.push(tools);

    expect(await owner.registerTools("local", server, tools)).toEqual(["c_local_local"]);
    const result = await tools.execute(
      { sessionId: "session-1" },
      ToolCall.fromWire({ id: "call-1", name: "c_local_local" }),
    );
    expect(result.success).toBe(true);
    expect(result.result).toEqual({ content: [{ type: "text", text: "local done" }] });
    expect(owner.instance(server)).toBe(owner.instance(server));
    expect(owner.instanceCount).toBe(1);
    expect(factory.invocations).toEqual([
      { command: "fake-mcp", args: ["serve"], cwd: workspace, env: { MCP_MODE: "test" } },
    ]);

    await tools.close();

    expect(owner.instanceCount).toBe(0);
    expect(factory.processes[0]?.exitCode).toBe(-15);
    // Closing the plugin manager closed the manager that owns the process.
    expect(() => owner.instance(server)).toThrow(new McpError("Stdio MCP manager is closed"));
  });

  it("removes cancelled and timed out requests without replaying them", async () => {
    const factory = new FakeProcessFactory();
    factory.hangCalls = true;
    const owner = manager(policy(temporaryDirectory("taiyiflow-mcp-ws-")), factory, {
      requestTimeoutMs: 50,
    });
    const client = owner.instance(config());
    await client.listTools();

    const controller = new AbortController();
    const calling = client.callTool("local", {}, { signal: controller.signal });
    const outcome = failure(calling);
    await factory.callStarted.promise;
    controller.abort();
    expect(await outcome).toBe(controller.signal.reason);
    expect(client.pendingCount).toBe(0);

    await expect(client.callTool("local", {})).rejects.toThrow("MCP tools/call timed out");
    expect(client.pendingCount).toBe(0);
    expect(factory.callCount).toBe(2);
    expect(client.isAlive).toBe(true);
  });

  it("fails the pending request and forgets the instance when the process exits", async () => {
    const factory = new FakeProcessFactory();
    factory.hangCalls = true;
    const owner = manager(policy(temporaryDirectory("taiyiflow-mcp-ws-")), factory);
    const client = owner.instance(config());
    await client.listTools();

    const calling = client.callTool("local", {});
    const outcome = failure(calling);
    await factory.callStarted.promise;
    factory.processes[0]?.kill("SIGTERM");
    expect(await outcome).toMatchObject({ message: "MCP stdio process exited" });

    expect(client.pendingCount).toBe(0);
    await until(() => owner.instanceCount === 0);
    await expect(client.listTools()).rejects.toThrow("MCP stdio instance is unavailable");
    expect(owner.instance(config())).not.toBe(client);
    expect(owner.instanceCount).toBe(1);
  });

  it("closes the process when a frame exceeds the limit", async () => {
    const factory = new FakeProcessFactory();
    factory.oversizedList = true;
    const owner = manager(
      policy(temporaryDirectory("taiyiflow-mcp-ws-"), { maxFrameBytes: 512 }),
      factory,
    );
    const client = owner.instance(config());

    await expect(client.listTools()).rejects.toThrow("MCP stdout frame limit exceeded");

    expect(client.pendingCount).toBe(0);
    expect(factory.processes[0]?.exitCode).toBe(-15);
    await until(() => owner.instanceCount === 0);
  });

  it.each([
    [
      "an unparseable frame",
      (process: FakeProcess) => process.stdout.write("not json\n"),
      "Invalid MCP JSON-RPC frame",
    ],
    [
      "an unreadable header",
      (process: FakeProcess) => process.stdout.write(`Content-Length: x\r\n\r\n{}`),
      "MCP stdout contained an invalid protocol frame",
    ],
  ])("closes the process after %s", async (_name, emit, message) => {
    const factory = new FakeProcessFactory();
    factory.onInitialize = emit;
    const owner = manager(policy(temporaryDirectory("taiyiflow-mcp-ws-")), factory);
    const client = owner.instance(config());

    await expect(client.listTools()).rejects.toThrow(message);

    expect(client.pendingCount).toBe(0);
    expect(factory.processes[0]?.exitCode).toBe(-15);
    await until(() => owner.instanceCount === 0);
  });

  it("forgets an instance whose process cannot be started", async () => {
    const factory = new FakeProcessFactory();
    factory.failStart = new Error("ENOENT");
    const owner = manager(policy(temporaryDirectory("taiyiflow-mcp-ws-")), factory);

    await expect(owner.instance(config()).listTools()).rejects.toThrow(
      "Unable to start MCP stdio process",
    );

    expect(owner.instanceCount).toBe(0);
  });

  it("talks to a real stdio server through the default process factory", async () => {
    const workspace = temporaryDirectory("taiyiflow-mcp-ws-");
    const script = `
      let buffer = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => {
        buffer += chunk;
        for (let index = buffer.indexOf("\\n"); index >= 0; index = buffer.indexOf("\\n")) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          if (!line.trim()) { continue; }
          const payload = JSON.parse(line);
          if (payload.id === undefined) { continue; }
          const result = payload.method === "tools/list"
            ? { tools: [{ name: "echo", inputSchema: { type: "object" } }] }
            : { content: [{ type: "text", text: "echo" }] };
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: payload.id, result }) + "\\n");
        }
      });
      process.stderr.write("diagnostic noise");
    `;
    const owner = new StdioMcpManager(policy(workspace, { allowedCommands: [process.execPath] }), {
      requestTimeoutMs: 10_000,
    });
    managers.push(owner);
    const server = new StdioMcpServerConfig(process.execPath, [
      "--input-type=module",
      "--eval",
      script,
    ]);
    const client = owner.instance(server);

    expect((await client.listTools()).map((tool) => tool.name)).toEqual(["echo"]);
    expect(await client.callTool("echo", {})).toEqual({
      content: [{ type: "text", text: "echo" }],
    });
    expect(client.isAlive).toBe(true);
    await owner.close();

    expect(client.isAlive).toBe(false);
    expect(owner.instanceCount).toBe(0);
  });
});

describe("StdioMcpPolicy", () => {
  it("denies commands and environment variables by default", () => {
    const workspace = temporaryDirectory("taiyiflow-mcp-ws-");
    const defaults = new StdioMcpPolicy({ workspace });

    expect(defaults.workspace).toBe(workspace);
    expect(defaults.allowedCommands.size).toBe(0);
    expect(defaults.allowedEnvironment.size).toBe(0);
    expect(defaults.inheritedEnvironment).toEqual(
      new Set(["HOME", "LOGNAME", "PATH", "SHELL", "TERM", "USER"]),
    );
    expect([
      defaults.maxServers,
      defaults.maxArguments,
      defaults.maxArgumentChars,
      defaults.maxFrameBytes,
      defaults.maxLifetimeMs,
      defaults.stopTimeoutMs,
    ]).toEqual([16, 64, 16_384, 1024 * 1024, 1_800_000, 2_000]);
    expect(() => defaults.validate(config())).toThrow(
      new ConfigurationError("Stdio MCP command is not allowed"),
    );
    expect(() =>
      policy(workspace).validate(config({ command: "fake-mcp", env: { SECRET: "x" } })),
    ).toThrow(new ConfigurationError("Stdio MCP environment variable is not allowed"));
    expect(policy(workspace).validate(config({ command: "fake-mcp" }))).toBeUndefined();
  });

  it("rejects invalid limits", () => {
    const workspace = temporaryDirectory("taiyiflow-mcp-ws-");
    for (const init of [
      { maxServers: 0 },
      { maxArguments: -1 },
      { maxArgumentChars: 0 },
      { maxFrameBytes: 0 },
      { maxLifetimeMs: 0 },
    ]) {
      expect(() => new StdioMcpPolicy({ workspace, ...init })).toThrow(
        new ConfigurationError("Stdio MCP limits and lifetime must be positive"),
      );
    }
    expect(() => new StdioMcpPolicy({ workspace, stopTimeoutMs: -1 })).toThrow(
      new ConfigurationError("Stdio MCP stop_timeout must not be negative"),
    );
    expect(new StdioMcpPolicy({ workspace, stopTimeoutMs: 0 }).stopTimeoutMs).toBe(0);
  });

  it("enforces the argument limits", () => {
    const owner = policy(temporaryDirectory("taiyiflow-mcp-ws-"), {
      maxArguments: 1,
      maxArgumentChars: 4,
    });
    expect(() => owner.validate(config({ command: "fake-mcp", args: ["a", "b"] }))).toThrow(
      new ConfigurationError("Stdio MCP argument limits exceeded"),
    );
    expect(() => owner.validate(config({ command: "fake-mcp", args: ["too-long"] }))).toThrow(
      new ConfigurationError("Stdio MCP argument limits exceeded"),
    );
    expect(owner.validate(config({ command: "fake-mcp", args: ["ok"] }))).toBeUndefined();
  });

  it("builds the child environment from inherited and allowed names only", () => {
    const name = "TAIYIFLOW_MCP_TEST_INHERITED";
    process.env[name] = "inherited";
    try {
      const owner = policy(temporaryDirectory("taiyiflow-mcp-ws-"), {
        allowedEnvironment: ["MCP_MODE"],
        inheritedEnvironment: [name, "TAIYIFLOW_MCP_TEST_MISSING"],
      });
      expect(
        owner.environment(config({ command: "fake-mcp", env: { MCP_MODE: "test", SECRET: "x" } })),
      ).toEqual({ [name]: "inherited", MCP_MODE: "test" });
    } finally {
      delete process.env[name];
    }
  });

  it("resolves the working directory inside the workspace and rejects escapes", () => {
    const root = temporaryDirectory("taiyiflow-mcp-ws-");
    const workspace = path.join(root, "workspace");
    const outside = path.join(root, "outside");
    mkdirSync(workspace);
    mkdirSync(outside);
    mkdirSync(path.join(workspace, "nested"));
    symlinkSync(outside, path.join(workspace, "escape"), "dir");
    const owner = policy(workspace);
    const withCwd = (cwd: string): StdioMcpServerConfig =>
      new StdioMcpServerConfig("fake-mcp", [], {}, cwd);

    expect(owner.workingDirectory(config())).toBe(workspace);
    expect(owner.workingDirectory(withCwd("nested"))).toBe(path.join(workspace, "nested"));
    expect(() => owner.workingDirectory(withCwd("escape"))).toThrow(
      new ConfigurationError("Stdio MCP cwd escapes its workspace"),
    );
    expect(() => owner.workingDirectory(withCwd("../outside"))).toThrow(
      new ConfigurationError("Stdio MCP cwd escapes its workspace"),
    );
    expect(() => owner.workingDirectory(withCwd("missing"))).toThrow(
      new ConfigurationError("Stdio MCP cwd is not accessible"),
    );
  });

  it("keeps arguments and secrets out of string and debug output", () => {
    const secret = config({
      command: "fake-mcp",
      args: ["--token=secret"],
      env: { SECRET: "sensitive" },
    });
    const text = `${secret} ${inspect(secret)} ${JSON.stringify(secret)}`;

    expect(text).toContain("StdioMcpServerConfig(args=1, env=1)");
    expect(text).not.toMatch(/secret|sensitive|--token/);
    expect(new McpError("request __TOKEN__=secret failed").message).not.toContain("secret");
  });
});

describe("StdioMcpServerConfig", () => {
  const dataUri =
    "data:application/json,%7B%22command%22%3A%22fake-mcp%22%2C%22args%22%3A%5B%22serve%22%5D%7D";

  it("reads stdio:// and data: configurations", () => {
    const fromData = StdioMcpServerConfig.parse(dataUri);
    expect([fromData.command, fromData.args]).toEqual(["fake-mcp", ["serve"]]);
    const base64 = Buffer.from(
      '{"command":"fake-mcp","args":["serve"],"env":{"TOKEN":"t"}}',
    ).toString("base64");
    const fromBase64 = StdioMcpServerConfig.parse(`data:application/json;base64,${base64}`);
    expect([fromBase64.args, fromBase64.env]).toEqual([["serve"], { TOKEN: "t" }]);
    const fromLine = StdioMcpServerConfig.parse("stdio://fake-mcp serve --verbose", { A: "1" });
    expect([fromLine.command, fromLine.args, fromLine.env]).toEqual([
      "fake-mcp",
      ["serve", "--verbose"],
      { A: "1" },
    ]);
    expect(
      StdioMcpServerConfig.fromDict({ server_url: "stdio://fake-mcp", env: { B: "2" } }).env,
    ).toEqual({ B: "2" });
    expect(
      StdioMcpServerConfig.fromDict({ command: "fake-mcp", args: ["a"], cwd: "nested" }).cwd,
    ).toBe("nested");
    expect(StdioMcpServerConfig.fromDict({ command: "fake-mcp", cwd: "" }).cwd).toBeUndefined();
  });

  it.each([
    [
      "a blank value",
      () => StdioMcpServerConfig.parse("  "),
      "Stdio MCP configuration is required",
    ],
    [
      "an empty stdio line",
      () => StdioMcpServerConfig.parse("stdio://  "),
      "stdio:// configuration has no command",
    ],
    [
      "another scheme",
      () => StdioMcpServerConfig.parse("https://a.test"),
      "Stdio MCP configuration must use stdio:// or data:",
    ],
    [
      "a data URI without a separator",
      () => StdioMcpServerConfig.parse("data:application/json"),
      "Stdio MCP data URI has no payload separator",
    ],
    [
      "a data URI with invalid JSON",
      () => StdioMcpServerConfig.parse("data:application/json,%7B"),
      "Invalid stdio MCP data URI",
    ],
    [
      "a data URI with invalid base64",
      () => StdioMcpServerConfig.parse("data:;base64,***"),
      "Invalid stdio MCP data URI",
    ],
    [
      "a data URI that is not an object",
      () => StdioMcpServerConfig.parse("data:application/json,1"),
      "Stdio MCP configuration must be a JSON object",
    ],
    [
      "a dict without a command",
      () => StdioMcpServerConfig.fromDict({}),
      "Stdio MCP command is required",
    ],
    [
      "a non-string command",
      () => StdioMcpServerConfig.fromDict({ command: 1 }),
      "Stdio MCP command and args are invalid",
    ],
    [
      "non-string args",
      () => StdioMcpServerConfig.fromDict({ command: "a", args: ["b", 1] }),
      "Stdio MCP command and args are invalid",
    ],
    [
      "a non-string cwd",
      () => StdioMcpServerConfig.fromDict({ command: "a", cwd: 1 }),
      "Stdio MCP cwd must be a string",
    ],
    [
      "a non-string env",
      () => StdioMcpServerConfig.fromDict({ command: "a", env: { A: 1 } }),
      "Stdio MCP env must be a string object",
    ],
    ["a blank command", () => new StdioMcpServerConfig("  "), "Stdio MCP command is required"],
  ])("rejects %s", (_name, parse, message) => {
    expect(parse).toThrow(new ConfigurationError(message));
  });

  it("keys the process by the full configuration", () => {
    const first = config({ command: "fake-mcp", env: { TOKEN: "a" } });
    expect(config({ command: "fake-mcp", env: { TOKEN: "a" } }).cacheKey).toBe(first.cacheKey);
    expect(config({ command: "fake-mcp", env: { TOKEN: "b" } }).cacheKey).not.toBe(first.cacheKey);
    expect(config({ command: "fake-mcp", args: ["other"] }).cacheKey).not.toBe(first.cacheKey);
    expect(config({ command: "fake-mcp", cwd: "nested" }).cacheKey).not.toBe(first.cacheKey);
  });

  it("limits the number of server instances", () => {
    const owner = manager(
      policy(temporaryDirectory("taiyiflow-mcp-ws-"), { maxServers: 1 }),
      new FakeProcessFactory(),
    );
    const first = StdioMcpServerConfig.parse(dataUri);
    expect(owner.instance(first)).toBeDefined();
    expect(() => owner.instance(config({ command: "fake-mcp", args: ["other"] }))).toThrow(
      new McpError("Stdio MCP server limit exceeded"),
    );
  });
});

describe("StdioMcpClient", () => {
  it("rejects a non-positive request timeout", () => {
    expect(
      () =>
        new StdioMcpClient(config(), policy(temporaryDirectory("taiyiflow-mcp-ws-")), {
          requestTimeoutMs: 0,
        }),
    ).toThrow(new ConfigurationError("MCP request_timeout must be positive"));
  });
});

describe("takeFrames", () => {
  it("splits newline and Content-Length frames and keeps the unfinished remainder", () => {
    const body = Buffer.from('{"id":1}');
    const buffer = Buffer.concat([
      Buffer.from(' {"id":0} \r\n'),
      Buffer.from(`Content-Length: ${body.length}\r\n\r\n`),
      body,
      Buffer.from(`\ncontent-length: ${body.length}\n\n${body.toString()}\n{"id":`),
    ]);

    const taken = takeFrames(buffer, 1024);

    expect(taken.frames.map((frame) => frame.toString())).toEqual([
      '{"id":0}',
      '{"id":1}',
      '{"id":1}',
    ]);
    expect(taken.rest.toString()).toBe('{"id":');
  });

  it("applies the header and frame limits", () => {
    const limits = (text: string): void => {
      takeFrames(Buffer.from(text), 1024);
    };

    expect(() => limits(`Content-Length: ${1024 * 1024 + 1}\r\n\r\n`)).toThrow(
      new McpError("MCP stdout frame limit exceeded"),
    );
    expect(() => limits(`Content-Length: 4${" ".repeat(1025)}`)).toThrow(
      new McpError("MCP stdout header limit exceeded"),
    );
    expect(() => limits(`${"x".repeat(1025)}\n`)).toThrow(
      new McpError("MCP stdout frame limit exceeded"),
    );
    expect(() => limits("x".repeat(1025))).toThrow(new McpError("MCP stdout frame limit exceeded"));
    expect(takeFrames(Buffer.from("x".repeat(1024)), 1024).rest.length).toBe(1024);
  });
});
