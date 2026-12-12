import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { WebSocketServer } from "ws";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { toolDefinition } from "../../src/plugins/manager.js";
import { registerTools, type McpClient } from "../../src/mcp/base.js";
import { TaskDispatch } from "../../src/collaboration/models.js";
import {
  ChatRequest,
  PluginManager,
  SessionState,
  StreamEvent,
  TaiyiAgent,
  TaskExecutor,
  ToolCall,
  ToolResult,
  clientResultEntry,
  type AgentOptions,
  type Telemetry,
  type TelemetryAttributes,
  type TelemetrySpan,
  type TelemetryValue,
  type TaskReporter,
} from "../../src/index.js";
import { startServer, type TestServer } from "../support/server.js";

interface RecordedSpan {
  readonly name: string;
  readonly attributes: Record<string, TelemetryValue>;
  end: { readonly error?: unknown; readonly cancelled?: boolean } | undefined;
}

interface Recorder {
  readonly telemetry: Telemetry;
  readonly spans: RecordedSpan[];
  readonly durations: { name: string; ms: number; attributes: TelemetryAttributes }[];
  readonly counts: { name: string; amount: number; attributes: TelemetryAttributes }[];
  readonly gauges: { name: string; read(): number }[];
  span(name: string): RecordedSpan;
}

function recorder(): Recorder {
  const spans: RecordedSpan[] = [];
  const durations: Recorder["durations"] = [];
  const counts: Recorder["counts"] = [];
  const gauges: Recorder["gauges"] = [];
  const span = (name: string): RecordedSpan => {
    const found = spans.find((item) => item.name === name);
    if (!found) {
      throw new Error(
        `no span named ${name}; recorded: ${spans.map((item) => item.name).join(", ")}`,
      );
    }
    return found;
  };
  const startSpan = (name: string, attributes: TelemetryAttributes = {}): TelemetrySpan => {
    const recorded: RecordedSpan = { name, attributes: { ...attributes }, end: undefined };
    spans.push(recorded);
    return {
      setAttribute: (key, value) => void (recorded.attributes[key] = value),
      end: (init) => {
        if (recorded.end) {
          throw new Error(`span ${name} ended twice`);
        }
        recorded.end = init ?? {};
      },
    };
  };
  return {
    spans,
    durations,
    counts,
    gauges,
    span,
    telemetry: {
      startSpan,
      recordDuration: (name, ms, attributes) => void durations.push({ name, ms, attributes }),
      addCount: (name, amount, attributes) => void counts.push({ name, amount, attributes }),
      observeGauge: (name, read) => void gauges.push({ name, read }),
    },
  };
}

const workspaceRoot = mkdtempSync(path.join(tmpdir(), "taiyiflow-telemetry-"));
afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true });
});

const agents: TaiyiAgent[] = [];
const servers: TestServer[] = [];
const sockets: WebSocketServer[] = [];
afterEach(async () => {
  await Promise.all(agents.splice(0).map((agent) => agent.close()));
  for (const socket of sockets.splice(0)) {
    for (const client of socket.clients) {
      client.terminate();
    }
    await new Promise((resolve) => socket.close(() => resolve(undefined)));
  }
  await Promise.all(servers.splice(0).map((server) => server.close()));
  vi.restoreAllMocks();
});

function makeAgent(init: Partial<AgentOptions> = {}): TaiyiAgent {
  const agent = new TaiyiAgent({
    baseUrl: "http://127.0.0.1:1",
    flowId: "flow-id",
    apiKey: "secret",
    streamProtocol: "websocket",
    workspace: workspaceRoot,
    enableBuiltinTools: false,
    permissionPolicy: "auto",
    ...init,
  });
  agents.push(agent);
  return agent;
}

const event = (name: string, data: Record<string, unknown> = {}): StreamEvent =>
  StreamEvent.fromWire({ event: name, data });

/** Tool dispatch runs concurrently with the stream; wait until every span has ended. */
async function allEnded(rec: Recorder): Promise<void> {
  for (let spin = 0; spin < 2_000 && rec.spans.some((span) => span.end === undefined); spin += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
}

/** A failed run surfaces its error to the consumer; the stream is consumed to the end regardless. */
async function settling(stream: AsyncIterable<StreamEvent>): Promise<void> {
  try {
    await drain(stream);
  } catch {
    // The failure itself is asserted through the recorded span.
  }
}

async function drain(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const items: StreamEvent[] = [];
  for await (const item of stream) {
    items.push(item);
  }
  return items;
}

describe("session.chat span", () => {
  it("records identifiers and the final state", async () => {
    const rec = recorder();
    const agent = makeAgent({ telemetry: rec.telemetry });
    agent.openStream = async (request) =>
      (async function* () {
        yield event("message", { chunk: "hello", run_id: request.runId });
        yield event("close", { reason: "done", run_id: request.runId });
      })();
    const session = agent.createSession({ sessionId: "session-1" });
    await drain(session.chat("hello"));
    await session.wait({ timeoutMs: 2_000 });

    const span = rec.span("session.chat");
    expect(span.attributes).toEqual({
      session_id: "session-1",
      run_id: session.runContext.runId,
      execution_mode: "start",
      "session.state": "done",
    });
    expect(span.end).toEqual({});
    expect(rec.durations).toEqual([
      {
        name: "chat_duration",
        ms: expect.any(Number),
        attributes: { "session.state": SessionState.DONE },
      },
    ]);
  });

  it("ends with the failure when the run fails and with cancelled when interrupted", async () => {
    const failing = recorder();
    const failed = makeAgent({ telemetry: failing.telemetry });
    failed.openStream = async () =>
      (async function* () {
        yield event("error", { error: "agent exploded", run_id: "run-1" });
      })();
    await settling(failed.createSession({ sessionId: "s-fail" }).chat("hello"));
    expect(failing.span("session.chat").attributes["session.state"]).toBe(SessionState.ERROR);
    expect(String(failing.span("session.chat").end?.error)).toContain("agent exploded");

    const interrupting = recorder();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const agent = makeAgent({ telemetry: interrupting.telemetry });
    agent.openStream = async () =>
      (async function* () {
        yield event("message", { chunk: "partial", run_id: "run-1" });
        await blocked;
      })();
    const session = agent.createSession({ sessionId: "s-cancel" });
    const consumed = drain(session.chat("hello"));
    for (let spin = 0; session.state !== SessionState.STREAMING && spin < 2_000; spin += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    await session.interrupt();
    release();
    await consumed;
    const span = interrupting.span("session.chat");
    expect(span.attributes["session.state"]).toBe(SessionState.INTERRUPTED);
    expect(span.end).toEqual({ cancelled: true });
  });

  it("leaves the session untouched without a telemetry", async () => {
    const agent = makeAgent();
    agent.openStream = async () =>
      (async function* () {
        yield event("close", { reason: "done", run_id: "run-1" });
      })();
    const session = agent.createSession({ sessionId: "session-plain" });
    await drain(session.chat("hello"));
    expect(session.state).toBe(SessionState.DONE);
  });
});

describe("tool.execute span", () => {
  function stub(agent: TaiyiAgent): void {
    vi.spyOn(agent.rest, "get").mockResolvedValue({ features: [] });
    vi.spyOn(agent.rest, "post").mockResolvedValue({});
  }

  const toolEvent = (name: string): StreamEvent =>
    event("client_tool", {
      function: { id: "call-1", name, arguments: {} },
      context: { session_id: "session-1", run_id: "run-1" },
    });

  it("records the name, success and suspension of every dispatch chain", async () => {
    const rec = recorder();
    const agent = makeAgent({ telemetry: rec.telemetry });
    stub(agent);
    agent.registerTool("echo", (_context, call) => ToolResult.ok(call.id, "done"), {
      definition: toolDefinition("echo", "echo", {}),
    });
    agent.registerTool("reject", (_context, call) => ToolResult.fail(call.id, "no"), {
      definition: toolDefinition("reject", "reject", {}),
    });
    agent.registerTool("later", (_context, call) => ToolResult.suspended(call.id, {}), {
      definition: toolDefinition("later", "later", {}),
    });
    for (const name of ["echo", "reject", "later"]) {
      agent.openStream = async () =>
        (async function* () {
          yield toolEvent(name);
          yield event("close", { reason: "done", run_id: "run-1" });
        })();
      const session = agent.createSession({ sessionId: "session-1" });
      await drain(session.chat("hello"));
      await session.wait({ timeoutMs: 2_000 });
    }

    await allEnded(rec);
    const byTool = (name: string): RecordedSpan | undefined =>
      rec.spans.find(
        (span) => span.name === "tool.execute" && span.attributes["tool.name"] === name,
      );
    expect(byTool("echo")?.attributes).toEqual({
      "tool.name": "echo",
      session_id: "session-1",
      run_id: "run-1",
      "tool.success": true,
    });
    expect(byTool("reject")?.attributes["tool.success"]).toBe(false);
    expect(byTool("later")?.attributes).toMatchObject({ "tool.suspended": true });
    expect(rec.durations.map((item) => item.name).sort()).toEqual([
      "chat_duration",
      "chat_duration",
      "chat_duration",
      "tool_duration",
      "tool_duration",
      "tool_duration",
    ]);
    expect(
      rec.durations
        .filter((item) => item.name === "tool_duration")
        .map((item) => [item.attributes["tool.name"], item.attributes["tool.success"]])
        .sort(),
    ).toEqual([
      ["echo", true],
      ["later", false],
      ["reject", false],
    ]);
  });
});

describe("ws.connect span and reconnect count", () => {
  it("records every dialog connection with its flow", async () => {
    const rec = recorder();
    const server = await startServer((request, response) => {
      if (request.url === "/api/v1/config") {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end("{}");
        return;
      }
      socket.handleUpgrade(request, request.socket, Buffer.alloc(0), (client) =>
        socket.emit("connection", client, request),
      );
    });
    servers.push(server);
    const socket = new WebSocketServer({ noServer: true });
    sockets.push(socket);
    socket.on("connection", (client) => {
      client.once("message", () => {
        client.send(JSON.stringify({ event: "close", data: { reason: "done", run_id: "run-1" } }));
        client.close(1000);
      });
    });
    const agent = makeAgent({ baseUrl: server.url, telemetry: rec.telemetry });
    const session = agent.createSession({ sessionId: "session-1" });
    await drain(session.chat("hello"));
    await session.wait({ timeoutMs: 2_000 });
    expect(rec.span("ws.connect")).toMatchObject({
      attributes: { flow_id: "flow-id" },
      end: {},
    });
  });

  it("ends with the error of a refused connection", async () => {
    const rec = recorder();
    const agent = makeAgent({ telemetry: rec.telemetry });
    await expect(
      drain(
        await agent.openStream(
          ChatRequest.fromWire({ input_value: "hello" }),
          new AbortController().signal,
        ),
      ),
    ).rejects.toThrow();
    expect(rec.span("ws.connect").end?.error).toBeInstanceOf(Error);
  });

  it("counts one automatic recovery attempt per retry", async () => {
    const rec = recorder();
    const agent = makeAgent({
      telemetry: rec.telemetry,
      recoveryPolicy: "auto",
      recoveryMaxAttempts: 2,
    });
    // Like the platform after an abnormal disconnect: no checkpoint, the original run is active.
    const get = vi.spyOn(agent.rest, "get").mockImplementation(async (requestPath) =>
      requestPath === "/api/v1/run/checkpoints/resumable"
        ? []
        : {
            session_id: "session-reconnect",
            executing: true,
            executing_run_id: "run-1",
            run_status: "running",
          },
    );
    let connections = 0;
    agent.openStream = async (request) =>
      (async function* () {
        connections += 1;
        if (connections === 1) {
          // EOF without a server close: an abnormal end of the stream.
          return;
        }
        yield event("close", { reason: "done", run_id: request.runId });
      })();
    const session = agent.createSession({ sessionId: "session-reconnect" });
    await drain(session.chat("hello"));
    await session.wait({ timeoutMs: 2_000 });
    expect(get).toHaveBeenCalled();
    expect(session.state).toBe(SessionState.DONE);
    expect(rec.counts).toEqual([
      { name: "ws_reconnect_count", amount: 1, attributes: { session_id: "session-reconnect" } },
    ]);
  });
});

describe("outbox_depth gauge and mcp.call span", () => {
  it("reads the Outbox depth when the gauge is observed", () => {
    const rec = recorder();
    const agent = makeAgent({ telemetry: rec.telemetry });
    expect(rec.gauges.map((gauge) => gauge.name)).toEqual(["outbox_depth"]);
    expect(rec.gauges[0]?.read()).toBe(0);
    agent.outbox.put(
      clientResultEntry({
        flow_id: "flow-id",
        session_id: "s",
        run_id: "r",
        call_id: "c",
        success: true,
      }),
    );
    expect(rec.gauges[0]?.read()).toBe(1);
  });

  it("records the method, transport and tool of a call, and ends with its error", async () => {
    const rec = recorder();
    const plugins = new PluginManager();
    let fail = false;
    const client: McpClient = {
      listTools: async () => [{ name: "lookup", description: "", inputSchema: {} }],
      callTool: async () => {
        if (fail) {
          throw new Error("MCP tools/call failed: remote error");
        }
        return { content: [] };
      },
      close: async () => undefined,
    };
    await registerTools(client, "remote", plugins, {
      transport: "stdio",
      telemetry: rec.telemetry,
    });
    const call = (): ToolCall =>
      ToolCall.fromWire({ id: "call-1", name: "c_remote_lookup", arguments: {} });
    await plugins.execute({ sessionId: "session-1" }, call());
    fail = true;
    expect(await plugins.execute({ sessionId: "session-1" }, call())).toMatchObject({
      success: false,
    });
    const spans = rec.spans.filter((span) => span.name === "mcp.call");
    expect(spans.map((span) => span.attributes)).toEqual([
      { "mcp.method": "tools/call", "mcp.transport": "stdio", "mcp.tool": "lookup" },
      { "mcp.method": "tools/call", "mcp.transport": "stdio", "mcp.tool": "lookup" },
    ]);
    expect(spans[0]?.end).toEqual({});
    expect(String(spans[1]?.end?.error)).toContain("remote error");
    await plugins.close();
  });
});

describe("worker.task span", () => {
  function executor(telemetry: Telemetry): TaskExecutor {
    const reporter = {
      running: async () => undefined,
      success: async () => undefined,
      failure: async () => undefined,
      cancelled: async () => undefined,
    } as unknown as TaskReporter;
    return new TaskExecutor({ execute: () => "ok" }, reporter, { telemetry });
  }

  it("records the task identity and its terminal state", async () => {
    const rec = recorder();
    const task = TaskDispatch.fromPayload(
      {
        task_id: "task-1",
        task_kind: "collaboration",
        version: 1,
        flow_id: "flow",
        input_value: "hi",
      },
      "task",
    );
    await executor(rec.telemetry).run(task);
    expect(rec.span("worker.task")).toMatchObject({
      attributes: { task_id: "task-1", task_kind: "collaboration", "task.state": "success" },
      end: {},
    });
  });
});
