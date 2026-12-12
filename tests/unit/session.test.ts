import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { toolDefinition } from "../../src/plugins/manager.js";
import { WebSocketServer } from "ws";
import {
  ChatRequest,
  ConfigurationError,
  LicenseExpiredError,
  ProtocolError,
  SseStreamClient,
  AgentSession,
  ApiError,
  PermissionDecision,
  SessionClosedError,
  SessionConflictError,
  SessionState,
  StreamClosedError,
  StreamConnectionError,
  StreamEvent,
  StreamIdleTimeoutError,
  TaiyiAgent,
  ToolExecutionError,
  ToolResult,
  TransportError,
  WebSocketStreamClient,
  type AgentOptions,
  type Logger,
  type SessionHook,
  type StreamHook,
  type ToolExecutionHook,
} from "../../src/index.js";
import { startServer, type TestServer } from "../support/server.js";

function makeAgent(init: Partial<AgentOptions> = {}): TaiyiAgent {
  return new TaiyiAgent({
    baseUrl: "http://127.0.0.1:1",
    flowId: "flow-id",
    apiKey: "secret",
    streamProtocol: "websocket",
    // Tool dispatch creates a per-session directory under the workspace root.
    workspace: workspaceRoot,
    enableBuiltinTools: false,
    ...init,
  });
}

const workspaceRoot = mkdtempSync(path.join(tmpdir(), "taiyiflow-session-"));
afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true });
});

const event = (name: string, data: Record<string, unknown> = {}): StreamEvent =>
  StreamEvent.fromWire({ event: name, data });
const close = () => event("close", { reason: "done" });

function patchStream(
  agent: TaiyiAgent,
  factory: (request: ChatRequest) => AsyncIterable<StreamEvent>,
): void {
  agent.openStream = async (request) => factory(request);
}

function never(): Promise<void> {
  return new Promise(() => undefined);
}

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const items: StreamEvent[] = [];
  for await (const item of stream) {
    items.push(item);
  }
  return items;
}

function recordingLogger(): Logger & { entries: string[] } {
  const entries: string[] = [];
  const record = (level: string) => (message: string) => {
    entries.push(`${level}:${message}`);
  };
  return {
    entries,
    debug: record("debug"),
    info: record("info"),
    warn: record("warn"),
    error: record("error"),
  };
}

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

async function settled(session: Pick<AgentSession, "wait">): Promise<void> {
  expect(await session.wait({ timeoutMs: 2_000 })).toBe(true);
}

describe("AgentSession.chat", () => {
  it("streams events and orders hooks (test_session: streams events and orders hooks)", async () => {
    const streamCalls: string[] = [];
    const sessionCalls: string[] = [];
    const streamHook: StreamHook = {
      onEvent: (_sessionId, item) => void streamCalls.push(`event:${item.event}`),
      onChunk: (_sessionId, chunk) => void streamCalls.push(`chunk:${chunk}`),
      onError: (_sessionId, error) => void streamCalls.push(`error:${String(error)}`),
      onClose: (_sessionId, reason) => void streamCalls.push(`close:${reason}`),
    };
    const sessionHook: SessionHook = {
      onStart: () => void sessionCalls.push("start"),
      onFinish: () => void sessionCalls.push("finish"),
      onInterrupt: (_sessionId, reason) => void sessionCalls.push(`interrupt:${reason}`),
    };
    const agent = makeAgent({ streamHooks: [streamHook], sessionHooks: [sessionHook] });
    agents.push(agent);
    const requests: ChatRequest[] = [];
    patchStream(agent, async function* (request) {
      requests.push(request);
      yield event("message", { chunk: "hello", run_id: "run-1", event_id: "event-1" });
      yield close();
    });

    const session = agent.createSession({ sessionId: "session-1" });
    const received = await collect(session.chat("hello", { files: ["file.txt"] }));

    expect(received.map((item) => item.event)).toEqual(["message", "close"]);
    expect(session.state).toBe(SessionState.DONE);
    expect(session.runContext.runId).toBe("run-1");
    expect(session.runContext.afterEventId).toBe("event-1");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      executionMode: "start",
      files: ["file.txt"],
      sessionId: "session-1",
      clientId: agent.clientId,
      deviceId: agent.deviceId,
      clientType: "device",
    });
    // A fresh run must not fabricate message_id: the backend rejects unknown ids.
    expect(requests[0]?.messageId).toBeUndefined();
    expect(requests[0]?.subscriptionId).toBeTruthy();
    expect(streamCalls).toEqual([
      "event:message",
      "chunk:hello",
      "event:close",
      "close:Execution completed",
    ]);
    expect(sessionCalls).toEqual(["start", "finish"]);
  });

  it("applies request defaults and the flow adapter, with explicit values winning", async () => {
    const agent = makeAgent({
      requestDefaults: { inputType: "chat", outputType: "json", model: "model-a", reasoning: true },
      flowAdapter: (request) => {
        request.maxIterations = 7;
        return undefined;
      },
    });
    agents.push(agent);
    const requests: ChatRequest[] = [];
    patchStream(agent, async function* (request) {
      requests.push(request);
      yield close();
    });

    await collect(
      agent.createSession().chat(ChatRequest.fromWire({ input_value: "hi", model: "model-b" })),
    );

    expect(requests[0]).toMatchObject({
      inputValue: "hi",
      model: "model-b",
      reasoning: true,
      inputType: "chat",
      outputType: "json",
      maxIterations: 7,
    });
  });

  it("replaces the request when the flow adapter returns one and re-pins the session", async () => {
    const agent = makeAgent({
      flowAdapter: () => ChatRequest.fromWire({ input_value: "replaced" }),
    });
    agents.push(agent);
    const requests: ChatRequest[] = [];
    patchStream(agent, async function* (request) {
      requests.push(request);
      yield close();
    });

    await collect(agent.createSession({ sessionId: "s-1" }).chat("original"));

    expect(requests[0]).toMatchObject({ inputValue: "replaced", sessionId: "s-1" });
  });

  it("rejects a ChatRequest combined with chat field overrides", () => {
    const agent = makeAgent();
    agents.push(agent);
    expect(() =>
      agent.createSession().chat(ChatRequest.fromWire({ input_value: "hi" }), { files: ["a"] }),
    ).toThrow(ConfigurationError);
  });

  it("rejects a flow adapter that returns a non-object", async () => {
    const agent = makeAgent({
      flowAdapter: (() => "bad") as unknown as NonNullable<AgentOptions["flowAdapter"]>,
    });
    agents.push(agent);
    expect(() => agent.createSession().chat("hi")).toThrow(ConfigurationError);
  });

  it("runs sessions independently (test_session: sessions run independently)", async () => {
    const agent = makeAgent();
    agents.push(agent);
    const release = deferred();
    patchStream(agent, async function* (request) {
      yield event("message", { chunk: request.sessionId, run_id: "run-1" });
      await release.promise;
      yield close();
    });

    const first = agent.createSession({ sessionId: "first" });
    const second = agent.createSession({ sessionId: "second" });
    const firstStream = first.chat("one")[Symbol.asyncIterator]();
    const secondStream = second.chat("two")[Symbol.asyncIterator]();
    expect((await firstStream.next()).value?.messageText).toBe("first");
    expect((await secondStream.next()).value?.messageText).toBe("second");
    expect(first.state).toBe(SessionState.STREAMING);
    expect(second.state).toBe(SessionState.STREAMING);

    release.resolve();
    await settled(first);
    await settled(second);
    expect(first.state).toBe(SessionState.DONE);
    expect(second.state).toBe(SessionState.DONE);
  });

  it("rejects a concurrent chat on an active session", async () => {
    const agent = makeAgent();
    agents.push(agent);
    const entered = deferred();
    patchStream(agent, async function* () {
      entered.resolve();
      await never();
      yield close();
    });

    const session = agent.createSession();
    const stream = session.chat("one");
    await entered.promise;
    expect(() => session.chat("two")).toThrow(SessionConflictError);
    await stream.close();
    expect(session.state).toBe(SessionState.INTERRUPTED);
  });

  it("drops heartbeats under backpressure but preserves events (test_session: backpressure)", async () => {
    const agent = makeAgent({ eventQueueSize: 1 });
    agents.push(agent);
    patchStream(agent, async function* () {
      yield event("heartbeat");
      yield event("heartbeat");
      yield event("custom", { call_id: "call-1" });
      yield close();
    });

    // Like the Python test, the consumer only starts reading after the producer has emitted.
    const session = agent.createSession();
    const stream = session.chat("hello");
    await new Promise((resolve) => setTimeout(resolve, 20));
    const received = await collect(stream);

    expect(received.map((item) => item.event)).toEqual(["custom", "close"]);
    expect(session.droppedHeartbeats).toBe(2);
  });

  it("applies backpressure to a slow consumer instead of buffering without bound", async () => {
    const agent = makeAgent({ eventQueueSize: 2 });
    agents.push(agent);
    let produced = 0;
    patchStream(agent, async function* () {
      for (let index = 0; index < 20; index++) {
        produced = index + 1;
        yield event("message", { chunk: String(index) });
      }
      yield close();
    });

    const session = agent.createSession();
    const stream = session.chat("hello")[Symbol.asyncIterator]();
    await stream.next();
    await new Promise((resolve) => setTimeout(resolve, 30));
    // Two queued events plus the one waiting for room: the producer does not run ahead.
    expect(produced).toBeLessThanOrEqual(4);
    let count = 1;
    for (let item = await stream.next(); !item.done; item = await stream.next()) {
      count += 1;
    }
    expect(count).toBe(21);
    expect(session.state).toBe(SessionState.DONE);
  });

  it("delivers stream errors to the consumer and the hooks (test_session: stream errors)", async () => {
    const logger = recordingLogger();
    const streamCalls: string[] = [];
    const agent = makeAgent({
      logger,
      streamHooks: [
        {
          onError: (_sessionId, error) => void streamCalls.push(`error:${String(error)}`),
          onClose: (_sessionId, reason) => void streamCalls.push(`close:${reason}`),
        },
      ],
    });
    agents.push(agent);
    patchStream(agent, async function* () {
      yield event("message", { chunk: "partial" });
      throw new TransportError("connection lost");
    });

    const session = agent.createSession();
    const stream = session.chat("hello")[Symbol.asyncIterator]();
    expect((await stream.next()).value?.messageText).toBe("partial");
    await expect(stream.next()).rejects.toThrow("connection lost");
    expect(session.state).toBe(SessionState.ERROR);
    expect(streamCalls).toContain("error:TransportError: connection lost");
    expect(streamCalls).toContain("close:TransportError: connection lost");
  });

  it("does not report success when the close event is missing (test_session: missing close)", async () => {
    const agent = makeAgent();
    agents.push(agent);
    patchStream(agent, async function* () {
      yield event("message", { chunk: "partial" });
    });

    const session = agent.createSession();
    expect(await collect(session.chat("hello"))).toHaveLength(1);
    expect(session.state).toBe(SessionState.DISCONNECTED);
    expect(agent.sessions.get(session.sessionId)).toBeUndefined();
  });

  it("settles PAUSED on a server pause checkpoint, SUSPENDED on a tool suspend checkpoint", async () => {
    const agent = makeAgent();
    agents.push(agent);
    const checkpoint = (data: Record<string, unknown>) =>
      event("message", { name: "agent_loop_checkpoint_created", ...data });
    const scripted = [
      [checkpoint({ pause_reason: "user", requires_user_resume: true }), close()],
      [checkpoint({ pause_reason: "tool_suspend", checkpoint_status: "waiting" }), close()],
      [event("message", { name: "agent_loop_waiting" }), close()],
      [
        checkpoint({ pause_reason: "tool_suspend", checkpoint_status: "waiting" }),
        checkpoint({ pause_reason: "tool_suspend", checkpoint_status: "ready" }),
        close(),
      ],
    ];
    const states = [];
    for (const [index, script] of scripted.entries()) {
      const queue = [...script];
      patchStream(agent, async function* () {
        yield* queue;
      });
      const session = agent.createSession({ sessionId: `s-${index}` });
      await collect(session.chat("hello"));
      states.push(session.state);
    }

    expect(states).toEqual([
      SessionState.PAUSED,
      SessionState.SUSPENDED,
      SessionState.SUSPENDED,
      SessionState.DONE,
    ]);
  });

  it("fails the run on an error event and surfaces a license error as its own type", async () => {
    const agent = makeAgent();
    agents.push(agent);
    patchStream(agent, async function* () {
      yield event("error", { type: "failed", error: "model unavailable" });
      yield close();
    });
    const failed = agent.createSession({ sessionId: "failed" });
    await expect(collect(failed.chat("hello"))).rejects.toThrow(
      new ProtocolError("Agent error: model unavailable"),
    );
    expect(failed.state).toBe(SessionState.ERROR);

    patchStream(agent, async function* () {
      yield event("error", { type: "license_expired", error: "授权已到期" });
      yield close();
    });
    const licensed = agent.createSession({ sessionId: "licensed" });
    await expect(collect(licensed.chat("hello"))).rejects.toBeInstanceOf(LicenseExpiredError);
    expect(licensed.state).toBe(SessionState.ERROR);
  });

  it("treats a service-restart close as a recoverable disconnect", async () => {
    const agent = makeAgent();
    agents.push(agent);
    patchStream(agent, async function* () {
      yield event("message", { chunk: "partial" });
      throw new StreamClosedError("Service restart (server draining)", 1012);
    });

    const session = agent.createSession();
    const received = await collect(session.chat("hello"));

    expect(received).toHaveLength(1);
    expect(session.state).toBe(SessionState.DISCONNECTED);
  });

  it("maps a license-derived failure to LicenseExpiredError", async () => {
    const agent = makeAgent();
    agents.push(agent);
    patchStream(agent, async function* () {
      yield Promise.reject(
        new StreamClosedError("Permission denied: 产品服务授权已到期，请联系厂商购买授权", 4003),
      );
    });

    const session = agent.createSession();
    await expect(collect(session.chat("hello"))).rejects.toBeInstanceOf(LicenseExpiredError);
    expect(session.state).toBe(SessionState.ERROR);
  });
});

describe("AgentSession cancellation and close", () => {
  it("wakes a blocked consumer on interrupt (test_session: interrupt wakes blocked consumer)", async () => {
    const agent = makeAgent();
    agents.push(agent);
    patchStream(agent, async function* () {
      yield event("message", { chunk: "first" });
      await never();
      yield close();
    });

    const session = agent.createSession();
    const stream = session.chat("hello");
    const iterator = stream[Symbol.asyncIterator]();
    expect((await iterator.next()).value?.messageText).toBe("first");
    const pending = iterator.next();
    await stream.close();
    expect((await pending).done).toBe(true);
    expect(session.state).toBe(SessionState.INTERRUPTED);
  });

  it("ends the stream without throwing when the AbortSignal fires", async () => {
    const agent = makeAgent();
    agents.push(agent);
    const streamCalls: string[] = [];
    agent.onLifecycle({
      onInterrupt: (_sessionId, reason) => void streamCalls.push(`interrupt:${reason}`),
    });
    patchStream(agent, async function* () {
      yield event("message", { chunk: "first" });
      await never();
      yield close();
    });

    const controller = new AbortController();
    const session = agent.createSession();
    const pending = collect(session.chat("hello", { signal: controller.signal }));
    await vi.waitFor(() => expect(session.state).toBe(SessionState.STREAMING));
    controller.abort();
    const received = await pending;

    expect(received.map((item) => item.messageText)).toEqual(["first"]);
    expect(session.state).toBe(SessionState.INTERRUPTED);
    expect(streamCalls).toEqual(["interrupt:Execution interrupted"]);
    // A later chat on the same session starts a fresh run.
    patchStream(agent, async function* () {
      yield close();
    });
    await collect(session.chat("again"));
    expect(session.state).toBe(SessionState.DONE);
  });

  it("does not wait for an uncooperative producer when closed (test_session: close)", async () => {
    const agent = makeAgent();
    agents.push(agent);
    const entered = deferred();
    const release = deferred();
    patchStream(agent, async function* () {
      entered.resolve();
      try {
        await never();
      } finally {
        await release.promise;
      }
      yield close();
    });

    const session = agent.createSession();
    const stream = session.chat("hello");
    await entered.promise;
    const closing = stream.close();
    release.resolve();
    await closing;
    expect(session.state).toBe(SessionState.INTERRUPTED);
    await settled(session);
  });

  it("propagates caller cancellation of wait without stopping the run (test_session: wait cancellation)", async () => {
    const agent = makeAgent();
    agents.push(agent);
    patchStream(agent, async function* () {
      await never();
      yield close();
    });
    const session = agent.createSession();
    const stream = session.chat("hello");
    const controller = new AbortController();
    const waiting = session.wait({ signal: controller.signal });
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    expect(session.state).toBe(SessionState.STREAMING);
    expect(await stream.close()).toBeUndefined();
    expect(await session.wait()).toBe(true);
  });

  it("closes idempotently and refuses further use", async () => {
    const agent = makeAgent();
    agents.push(agent);
    const calls: string[] = [];
    const session = agent.createSession({
      sessionId: "s",
      sessionHooks: [{ onClose: () => void calls.push("close") }],
    });

    await session.close();
    await session.close();

    expect(calls).toEqual(["close"]);
    expect(() => session.chat("hi")).toThrow(SessionClosedError);
    expect(agent.sessions.get("s")).toBeUndefined();
  });

  it("closes every session when the agent closes, idempotently", async () => {
    const agent = makeAgent();
    patchStream(agent, async function* () {
      yield close();
    });
    const first = agent.createSession({ sessionId: "first" });
    const second = agent.createSession({ sessionId: "second" });
    patchStream(agent, async function* () {
      await never();
      yield close();
    });
    void collect(first.chat("one"));
    void collect(second.chat("two"));
    await vi.waitFor(() => {
      expect(first.state).toBe(SessionState.STREAMING);
      expect(second.state).toBe(SessionState.STREAMING);
    });

    await agent.close();
    await agent.close();

    expect(first.state).toBe(SessionState.INTERRUPTED);
    expect(second.state).toBe(SessionState.INTERRUPTED);
    expect(agent.sessions.activeSessionCount).toBe(0);
    expect(() => agent.createSession()).toThrow(ConfigurationError);
    await expect(agent.rest.get("/api/x")).rejects.toThrow("closed");
  });

  it("rejects duplicate session ids and more sessions than maxSessions", () => {
    const agent = makeAgent({ maxSessions: 1 });
    agents.push(agent);
    agent.createSession({ sessionId: "a" });
    expect(() => agent.createSession({ sessionId: "a" })).toThrow(
      "Session ID is already registered: a",
    );
    expect(() => agent.createSession({ sessionId: "b" })).toThrow(
      "Maximum number of sessions reached: 1",
    );
  });
});

describe("stream idle watchdog", () => {
  it("fails a silent stream with StreamIdleTimeoutError", async () => {
    const agent = makeAgent({ streamIdleTimeoutMs: 50 });
    agents.push(agent);
    patchStream(agent, async function* () {
      yield event("message", { chunk: "partial" });
      await never();
      yield close();
    });

    const session = agent.createSession();
    await expect(collect(session.chat("hello"))).rejects.toBeInstanceOf(StreamIdleTimeoutError);
    expect(session.state).toBe(SessionState.ERROR);
  });

  it("keeps a silent stream open when the idle timeout is disabled", async () => {
    const agent = makeAgent({ streamIdleTimeoutMs: 0 });
    agents.push(agent);
    const release = deferred();
    patchStream(agent, async function* () {
      await release.promise;
      yield close();
    });

    const session = agent.createSession();
    const pending = collect(session.chat("hello"));
    expect(await session.wait({ timeoutMs: 80 })).toBe(false);
    release.resolve();
    await pending;
    expect(session.state).toBe(SessionState.DONE);
  });
});

describe("TaiyiAgent stream opening", () => {
  it("falls back to SSE only for a connection failure in AUTO mode (test_session: auto protocol)", async () => {
    const agent = makeAgent({ streamProtocol: "auto" });
    agents.push(agent);
    vi.spyOn(agent.protocol, "resolve").mockResolvedValue("websocket");
    const websocket = vi
      .spyOn(WebSocketStreamClient.prototype, "stream")
      .mockImplementation(async function* () {
        yield Promise.reject(new StreamConnectionError("connect failed"));
      });
    const sse = vi
      .spyOn(SseStreamClient.prototype, "stream")
      .mockImplementation(async function* () {
        yield event("message", { chunk: "fallback" });
        yield close();
      });

    const received = await collect(
      await agent.openStream(
        ChatRequest.fromWire({ input_value: "hello" }),
        new AbortController().signal,
      ),
    );

    expect(received.map((item) => item.messageText)).toEqual(["fallback", undefined]);
    expect(sse).toHaveBeenCalledTimes(1);
    websocket.mockImplementation(async function* () {
      yield event("message", { chunk: "partial" });
      throw new TransportError("established connection failed");
    });
    await expect(
      collect(
        await agent.openStream(
          ChatRequest.fromWire({ input_value: "hello" }),
          new AbortController().signal,
        ),
      ),
    ).rejects.toThrow("established connection failed");
    expect(sse).toHaveBeenCalledTimes(1);
  });

  it("uses WebSocket directly when configured explicitly", async () => {
    const agent = makeAgent({ streamProtocol: "websocket" });
    agents.push(agent);
    const websocket = vi
      .spyOn(WebSocketStreamClient.prototype, "stream")
      .mockImplementation(async function* () {
        yield close();
      });
    const sse = vi.spyOn(SseStreamClient.prototype, "stream");

    await collect(
      await agent.openStream(
        ChatRequest.fromWire({ input_value: "hello" }),
        new AbortController().signal,
      ),
    );

    expect(websocket).toHaveBeenCalledTimes(1);
    expect(sse).not.toHaveBeenCalled();
    websocket.mockRestore();
  });

  it("resolves the session identity from the SSE session header (test_session: sse header)", async () => {
    const agent = makeAgent({ streamProtocol: "sse" });
    agents.push(agent);
    const session = agent.createSession({ sessionId: "client-session" });
    const registered: boolean[] = [];
    vi.spyOn(SseStreamClient.prototype, "stream").mockImplementation(async function* (
      this: SseStreamClient,
      _request,
      options,
    ) {
      options?.onSessionId?.("server-session");
      registered.push(agent.sessions.get("server-session") === session);
      yield close();
    });

    await collect(session.chat("hello"));

    expect(registered).toEqual([true]);
    expect(session.sessionId).toBe("server-session");
    expect(session.runContext.lastRequest?.sessionId).toBe("server-session");
    expect(agent.sessions.get("client-session")).toBeUndefined();
  });

  it("resolves an omitted flowId from the platform default and caches the configuration", async () => {
    let configCalls = 0;
    const server = await startServer((request, response) => {
      if (request.url === "/api/v1/config") {
        configCalls += 1;
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ default_flow_id: "default-flow" }));
      }
    });
    servers.push(server);
    const agent = makeAgent({ baseUrl: server.url, flowId: undefined, streamProtocol: "sse" });
    agents.push(agent);

    expect(await agent.resolveFlowId()).toBe("default-flow");
    expect(await agent.resolveFlowId()).toBe("default-flow");
    expect((await agent.getServiceConfig()).clientMaxSessionConcurrency).toBe(3);
    expect(configCalls).toBe(1);
  });

  it("does not retry a failed configuration read within 30 seconds", async () => {
    let configCalls = 0;
    const logger = recordingLogger();
    const server = await startServer((_request, response) => {
      configCalls += 1;
      response.writeHead(500, { "Content-Type": "application/json" });
      response.end('{"detail":"boom"}');
    });
    servers.push(server);
    const agent = makeAgent({ baseUrl: server.url, flowId: undefined, logger });
    agents.push(agent);

    await expect(agent.resolveFlowId()).rejects.toThrow("REST error 500");
    await expect(agent.resolveFlowId()).rejects.toThrow("REST error 500");
    expect(configCalls).toBe(1);
    expect(logger.entries.join("\n")).toContain("Unable to load /api/v1/config");
    await expect(agent.getServiceConfig({ refresh: true })).rejects.toThrow("REST error 500");
    expect(configCalls).toBe(2);
  });

  it("chats end to end over a real WebSocket connection", async () => {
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
    const firstFrames: string[] = [];
    socket.on("connection", (client) => {
      client.once("message", (data) => {
        firstFrames.push(data.toString());
        client.send(JSON.stringify({ event: "message", data: { chunk: "你好" } }));
        client.send(JSON.stringify({ event: "message", data: { chunk: "，世界" } }));
        client.send(JSON.stringify({ event: "close", data: { reason: "done" } }));
        client.close(1000);
      });
    });
    const agent = makeAgent({ baseUrl: `${server.url}/root`, apiKey: "token", clientType: "cli" });
    agents.push(agent);

    const session = agent.createSession();
    const text: string[] = [];
    for await (const item of session.chat("hello", { signal: AbortSignal.timeout(5_000) })) {
      if (item.messageText !== undefined) {
        text.push(item.messageText);
      }
    }

    expect(text.join("")).toBe("你好，世界");
    expect(session.state).toBe(SessionState.DONE);
    expect(firstFrames).toHaveLength(1);
    expect(JSON.parse(firstFrames[0] ?? "")).toMatchObject({
      input_value: "hello",
      execution_mode: "start",
      client_type: "cli",
      client_id: agent.clientId,
    });
    expect(JSON.parse(firstFrames[0] ?? "")).not.toHaveProperty("clientType");
  });
});

describe("session concurrency limit", () => {
  function blockingStream(agent: TaiyiAgent, release: { promise: Promise<void> }): void {
    patchStream(agent, async function* (request) {
      yield event("message", { chunk: request.sessionId, run_id: "run-1" });
      await release.promise;
      yield close();
    });
  }

  it("rejects a negative override", () => {
    expect(() => makeAgent({ maxSessionConcurrency: -1 })).toThrow(
      "maxSessionConcurrency must be >= 0",
    );
  });

  it("blocks the first chat when the override is 0 (test_session_concurrency)", () => {
    const agent = makeAgent({ maxSessionConcurrency: 0 });
    agents.push(agent);
    expect(() => agent.createSession({ sessionId: "session-1" }).chat("hello")).toThrow(
      "Maximum concurrent executing sessions reached: 0",
    );
  });

  it("limits concurrent sessions by the override and frees the quota when a run finishes", async () => {
    const agent = makeAgent({ maxSessionConcurrency: 1 });
    agents.push(agent);
    const release = deferred();
    blockingStream(agent, release);
    const first = agent.createSession({ sessionId: "first" });
    const stream = first.chat("one")[Symbol.asyncIterator]();
    await stream.next();
    expect(first.state).toBe(SessionState.STREAMING);
    const second = agent.createSession({ sessionId: "second" });
    expect(() => second.chat("two")).toThrow("Maximum concurrent executing sessions reached: 1");

    release.resolve();
    await settled(first);
    patchStream(agent, async function* () {
      yield close();
    });
    await collect(second.chat("two"));
    expect(first.state).toBe(SessionState.DONE);
    expect(second.state).toBe(SessionState.DONE);
  });

  it("uses the cached platform quota", async () => {
    const agent = makeAgent();
    agents.push(agent);
    vi.spyOn(agent.rest, "get").mockResolvedValue({ client_max_session_concurrency: 1 });
    await agent.getServiceConfig();
    const release = deferred();
    blockingStream(agent, release);
    const first = agent.createSession({ sessionId: "first" });
    await first.chat("one")[Symbol.asyncIterator]().next();

    expect(() => agent.createSession({ sessionId: "second" }).chat("two")).toThrow(
      SessionConflictError,
    );
    release.resolve();
    await settled(first);
  });

  it("stays unlimited for a negative platform quota", async () => {
    const agent = makeAgent();
    agents.push(agent);
    vi.spyOn(agent.rest, "get").mockResolvedValue({ client_max_session_concurrency: -1 });
    await agent.getServiceConfig();
    const release = deferred();
    blockingStream(agent, release);
    const first = agent.createSession({ sessionId: "first" });
    const second = agent.createSession({ sessionId: "second" });
    await first.chat("one")[Symbol.asyncIterator]().next();
    await second.chat("two")[Symbol.asyncIterator]().next();
    expect(first.state).toBe(SessionState.STREAMING);
    expect(second.state).toBe(SessionState.STREAMING);
    release.resolve();
    await settled(first);
    await settled(second);
  });

  it("re-checks the platform quota on a cold start (test_session_concurrency: cold start)", async () => {
    let configCalls = 0;
    const server = await startServer((_request, response) => {
      configCalls += 1;
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ client_max_session_concurrency: 1 }));
    });
    servers.push(server);
    const agent = makeAgent({ baseUrl: server.url });
    agents.push(agent);
    const release = deferred();
    blockingStream(agent, release);
    const first = agent.createSession({ sessionId: "first" });
    const second = agent.createSession({ sessionId: "second" });
    const firstStream = first.chat("one")[Symbol.asyncIterator]();
    await firstStream.next();
    expect(first.state).toBe(SessionState.STREAMING);

    await expect(second.chat("two")[Symbol.asyncIterator]().next()).rejects.toThrow(
      "Maximum concurrent executing sessions reached: 1",
    );
    expect(second.state).toBe(SessionState.ERROR);
    expect(configCalls).toBe(1);
    release.resolve();
    await settled(first);
  });

  it("stays unlimited when the platform configuration cannot be read", async () => {
    let configCalls = 0;
    const logger = recordingLogger();
    const server = await startServer((_request, response) => {
      configCalls += 1;
      response.writeHead(500).end();
    });
    servers.push(server);
    const agent = makeAgent({ baseUrl: server.url, logger });
    agents.push(agent);
    const release = deferred();
    blockingStream(agent, release);
    const first = agent.createSession({ sessionId: "first" });
    const second = agent.createSession({ sessionId: "second" });
    const firstStream = first.chat("one")[Symbol.asyncIterator]();
    const secondStream = second.chat("two")[Symbol.asyncIterator]();
    await firstStream.next();
    await secondStream.next();

    expect(configCalls).toBe(1);
    expect(first.state).toBe(SessionState.STREAMING);
    expect(second.state).toBe(SessionState.STREAMING);
    release.resolve();
    await settled(first);
    await settled(second);
  });

  it("logs a warning when sessions execute concurrently (test_session_concurrency: occupancy)", async () => {
    const logger = recordingLogger();
    const agent = makeAgent({ maxSessionConcurrency: 5, logger });
    agents.push(agent);
    const release = deferred();
    blockingStream(agent, release);
    const first = agent.createSession({ sessionId: "first" });
    await first.chat("one")[Symbol.asyncIterator]().next();
    const second = agent.createSession({ sessionId: "second" });
    void collect(second.chat("two"));

    expect(
      logger.entries.some((entry) =>
        entry.includes("1 other session(s) are executing concurrently"),
      ),
    ).toBe(true);
    release.resolve();
    await settled(first);
    await settled(second);
  });
});

describe("hook isolation", () => {
  it("logs hook failures, keeps the stream alive and runs agent hooks before session hooks", async () => {
    const logger = recordingLogger();
    const calls: string[] = [];
    const agent = makeAgent({
      logger,
      streamHooks: [
        {
          onChunk: () => {
            calls.push("agent-chunk");
            throw new Error("api_key=leaked-secret");
          },
        },
      ],
      sessionHooks: [{ onStart: () => void calls.push("agent-start") }],
    });
    agents.push(agent);
    patchStream(agent, async function* () {
      yield event("message", { chunk: "hello" });
      yield close();
    });

    const session = agent.createSession({
      sessionId: "s",
      streamHooks: [{ onChunk: () => void calls.push("session-chunk") }],
      sessionHooks: [
        {
          onStart: () => {
            calls.push("session-start");
            throw new Error("boom");
          },
        },
      ],
    });
    const received = await collect(session.chat("hello"));

    expect(received).toHaveLength(2);
    expect(calls).toEqual(["agent-start", "session-start", "agent-chunk", "session-chunk"]);
    expect(logger.entries.join("\n")).toContain("Stream chunk hook failed");
    expect(logger.entries.join("\n")).toContain("Session start hook failed");
    expect(logger.entries.join("\n")).not.toContain("leaked-secret");
    expect(session.state).toBe(SessionState.DONE);
  });
});

describe("AgentSession tools", () => {
  const toolEvent = (name: string): StreamEvent =>
    event("client_tool", {
      function: { id: "call-1", name, arguments: {} },
      context: { session_id: "session-1", run_id: "run-1" },
    });

  const declared = (name: string) => ({ definition: toolDefinition(name, name, {}) });

  function stubMetadata(agent: TaiyiAgent): void {
    vi.spyOn(agent.rest, "get").mockResolvedValue({ features: [] });
  }

  function stubReport(agent: TaiyiAgent, outcome?: unknown): ReturnType<typeof vi.spyOn> {
    return vi.spyOn(agent.rest, "post").mockImplementation(async () => {
      if (outcome instanceof Error) {
        throw outcome;
      }
      return outcome;
    });
  }

  it("(test_tools: test_session_tool_event_executes_and_reports) executes and reports", async () => {
    const agent = makeAgent({ permissionPolicy: "auto" });
    agents.push(agent);
    stubMetadata(agent);
    agent.registerTool(
      "echo",
      (_context, toolCall) => ToolResult.ok(toolCall.id, "done"),
      declared("echo"),
    );
    const post = stubReport(agent, {});
    const requests: ChatRequest[] = [];
    patchStream(agent, async function* (request) {
      requests.push(request);
      yield toolEvent("echo");
      yield close();
    });

    const session = agent.createSession({ sessionId: "session-1" });
    const received = await collect(session.chat("hello"));

    expect(received.map((item) => item.event)).toEqual(["client_tool", "close"]);
    expect(session.state).toBe(SessionState.DONE);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]?.[0]).toBe("/api/v1/agents/client/call/result");
    expect(post.mock.calls[0]?.[1]).toMatchObject({
      flow_id: "flow-id",
      session_id: "session-1",
      run_id: "run-1",
      call_id: "call-1",
      success: true,
      result: "done",
    });
    expect(session.toolExecutionObserved).toBe(true);
    expect(requests[0]?.availableTools).toEqual(["c_local_echo"]);
    expect(requests[0]?.clientMcpServers).toEqual({
      local: [expect.objectContaining({ name: "echo" })],
    });
  });

  it("(test_tools: test_tool_event_is_visible_before_approval_completes) waits for approval", async () => {
    const agent = makeAgent({ permissionPolicy: "confirm", permissionTimeoutMs: 1_000 });
    agents.push(agent);
    stubMetadata(agent);
    agent.registerTool(
      "write_file",
      (_context, toolCall) => ToolResult.ok(toolCall.id, "done"),
      declared("write_file"),
    );
    const post = stubReport(agent, {});
    patchStream(agent, async function* () {
      yield toolEvent("write_file");
      yield close();
    });

    const session = agent.createSession({ sessionId: "session-1" });
    const iterator = session.chat("hello")[Symbol.asyncIterator]();
    const pending = await iterator.next();

    expect(pending.value?.event).toBe("client_tool");
    expect(session.state).toBe(SessionState.TOOL_CALLING);
    expect(post).not.toHaveBeenCalled();
    expect(session.approve("call-1")).toBe(true);
    expect(session.approve("call-1")).toBe(false);
    expect((await iterator.next()).value?.event).toBe("close");
    expect((await iterator.next()).done).toBe(true);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]?.[1]).toMatchObject({ call_id: "call-1", success: true });
    expect(session.state).toBe(SessionState.DONE);
  });

  it("reports a denial with its reason and rejects unknown decisions", async () => {
    const agent = makeAgent();
    agents.push(agent);
    stubMetadata(agent);
    agent.registerTool(
      "write_file",
      () => {
        throw new Error("must not run");
      },
      declared("write_file"),
    );
    const post = stubReport(agent, {});
    patchStream(agent, async function* () {
      yield toolEvent("write_file");
      yield close();
    });

    const session = agent.createSession({ sessionId: "session-1" });
    const iterator = session.chat("hello")[Symbol.asyncIterator]();
    await iterator.next();

    expect(session.deny("unknown")).toBe(false);
    expect(session.deny("call-1", "  not allowed  ")).toBe(true);
    await collect(iterator);

    expect(post.mock.calls[0]?.[1]).toMatchObject({
      success: false,
      error_message: "not allowed",
    });
  });

  it("binds registered definitions to the start request", async () => {
    const agent = makeAgent({ permissionPolicy: "auto" });
    agents.push(agent);
    stubMetadata(agent);
    agent.registerTool("echo", (_context, toolCall) => ToolResult.ok(toolCall.id), {
      definition: toolDefinition("echo", "Echo a value", { value: { type: "string" } }),
    });
    const requests: ChatRequest[] = [];
    patchStream(agent, async function* (request) {
      requests.push(request);
      yield close();
    });
    const session = agent.createSession({ sessionId: "session-1" });

    await collect(session.chat("hello"));
    await collect(session.chat(ChatRequest.fromWire(ChatRequest.toWire({ inputValue: "again" }))));

    const expected = {
      name: "echo",
      description: "Echo a value",
      input_schema: expect.objectContaining({ type: "object" }),
    };
    for (const request of requests) {
      expect(request.availableTools).toEqual(["c_local_echo"]);
      expect(request.clientMcpServers).toEqual({ local: [expected] });
    }
    expect(session.runContext.availableTools).toEqual([expected]);
    expect(session.runContext.clientMcpServers).toEqual({ local: [expected] });
  });

  it("keeps explicit non-local tools and hides mutating tools in ask mode", async () => {
    const agent = makeAgent({ permissionPolicy: "auto" });
    agents.push(agent);
    stubMetadata(agent);
    agent.registerTool("write_file", (_context, toolCall) => ToolResult.ok(toolCall.id), {
      definition: toolDefinition("write_file", "Writes", {}),
    });
    const requests: ChatRequest[] = [];
    patchStream(agent, async function* (request) {
      requests.push(request);
      yield close();
    });
    const session = agent.createSession({ sessionId: "session-1" });
    const request = ChatRequest.fromWire(
      ChatRequest.toWire({
        inputValue: "hi",
        requestType: "ask",
        availableTools: ["write_file", "server_tool"],
      }),
    );

    await collect(session.chat(request));

    expect(requests[0]?.availableTools).toEqual(["server_tool"]);
    expect(requests[0]?.clientMcpServers).toBeUndefined();
  });

  it("notifies the stream when the platform rejects a result", async () => {
    const agent = makeAgent({ permissionPolicy: "auto" });
    agents.push(agent);
    stubMetadata(agent);
    agent.registerTool(
      "echo",
      (_context, toolCall) => ToolResult.ok(toolCall.id),
      declared("echo"),
    );
    stubReport(
      agent,
      new ApiError(400, { code: "tool_call_success_required" }, { method: "POST", path: "r" }),
    );
    const errors: unknown[] = [];
    agent.onStream({ onError: (_sessionId, error) => void errors.push(error) });
    patchStream(agent, async function* () {
      yield toolEvent("echo");
      yield close();
    });
    const session = agent.createSession({ sessionId: "session-1" });

    await collect(session.chat("hello"));

    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(ToolExecutionError);
  });

  it("fails the run on an invalid tool event", async () => {
    const agent = makeAgent({ permissionPolicy: "auto" });
    agents.push(agent);
    stubMetadata(agent);
    const post = stubReport(agent, {});
    patchStream(agent, async function* () {
      yield event("client_tool", { context: { run_id: "run-1" } });
    });
    const session = agent.createSession({ sessionId: "session-1" });

    await expect(collect(session.chat("hello"))).rejects.toThrow(ProtocolError);

    expect(session.state).toBe(SessionState.ERROR);
    expect(post).not.toHaveBeenCalled();
  });

  it("denies pending approvals on interrupt and discards the late result", async () => {
    const agent = makeAgent({ permissionPolicy: "auto", permissionTimeoutMs: 60_000 });
    agents.push(agent);
    stubMetadata(agent);
    const started = deferred();
    const release = deferred();
    agent.registerTool(
      "slow",
      async () => {
        started.resolve();
        await release.promise;
        return ToolResult.ok("call-1", "late");
      },
      declared("slow"),
    );
    agent.registerTool("write_file", () => ToolResult.ok("call-2"), declared("write_file"));
    const post = stubReport(agent, {});
    patchStream(agent, async function* () {
      yield toolEvent("slow");
      yield event("client_tool", {
        function: { id: "call-2", name: "write_file", arguments: {} },
        context: { run_id: "run-1" },
      });
      await never();
    });
    const session = agent.createSession({ sessionId: "session-1" });
    const iterator = session.chat("hello")[Symbol.asyncIterator]();
    await iterator.next();
    await started.promise;
    await iterator.next();
    expect(agent.tools.approvals.hasPending("session-1")).toBe(true);

    await session.interrupt();
    release.resolve();
    await settled(session);

    expect(agent.tools.approvals.hasPending("session-1")).toBe(false);
    expect(post).not.toHaveBeenCalled();
    expect(session.state).toBe(SessionState.INTERRUPTED);
  });

  it("applies agent hooks before session hooks", async () => {
    const order: string[] = [];
    const hook = (label: string): ToolExecutionHook => ({
      before: (sessionId, toolCall) => {
        order.push(`${label}:${sessionId}`);
        return toolCall;
      },
    });
    const agent = makeAgent({ permissionPolicy: "auto", toolHooks: [hook("agent")] });
    agents.push(agent);
    stubMetadata(agent);
    agent.registerTool(
      "echo",
      (_context, toolCall) => ToolResult.ok(toolCall.id),
      declared("echo"),
    );
    stubReport(agent, {});
    patchStream(agent, async function* () {
      yield toolEvent("echo");
      yield close();
    });
    const session = agent.createSession({ sessionId: "session-1", toolHooks: [hook("session")] });

    await collect(session.chat("hello"));

    expect(order).toEqual(["agent:session-1", "session:session-1"]);
  });

  it("lets a permission hook replace the default gate", async () => {
    const agent = makeAgent({
      permissionPolicy: "auto",
      permissionHook: {
        onPermission: () => ({ decision: PermissionDecision.DENY, reason: "blocked by policy" }),
      },
    });
    agents.push(agent);
    stubMetadata(agent);
    agent.registerTool(
      "read_file",
      () => {
        throw new Error("must not run");
      },
      declared("read_file"),
    );
    const post = stubReport(agent, {});
    patchStream(agent, async function* () {
      yield toolEvent("read_file");
      yield close();
    });
    const session = agent.createSession({ sessionId: "session-1" });

    await collect(session.chat("hello"));

    expect(post.mock.calls[0]?.[1]).toMatchObject({
      success: false,
      error_message: "blocked by policy",
    });
  });

  it("notifies plugin session finish and cleanup", async () => {
    const agent = makeAgent();
    agents.push(agent);
    stubMetadata(agent);
    const finished: string[] = [];
    const cleaned: string[] = [];
    agent.plugins.registerSessionFinish((id) => void finished.push(id));
    agent.plugins.registerSessionCleanup((id) => void cleaned.push(id));
    const closed: string[] = [];
    agent.plugins.registerCloseable({ close: async () => void closed.push("closed") });
    patchStream(agent, async function* () {
      yield close();
    });
    const session = agent.createSession({ sessionId: "session-1" });
    await collect(session.chat("hello"));

    expect(finished).toEqual(["session-1"]);
    expect(cleaned).toEqual([]);

    await session.close();
    await agent.close();

    expect(cleaned).toEqual(["session-1"]);
    expect(closed).toEqual(["closed"]);
  });
});
