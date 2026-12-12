import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { WebSocketServer } from "ws";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { OutboxError } from "../../src/errors.js";
import {
  ChatRequest,
  RestClient,
  SessionState,
  StreamConnectionError,
  StreamEvent,
  TaiyiAgent,
  WebSocketStreamClient,
  type AgentOptions,
} from "../../src/index.js";
import { ReportStatus, ToolResultReporter } from "../../src/tools/reporter.js";
import { FileReportOutbox, clientResultEntry, type OutboxLimits } from "../../src/tools/outbox.js";
import { startServer, type TestServer } from "../support/server.js";

const CYCLES = Number(process.env.TAIYIFLOW_STRESS_CYCLES ?? 1000);
const OUTBOX_ENTRIES = Number(process.env.TAIYIFLOW_STRESS_OUTBOX ?? 10000);
const VIRTUAL_MINUTES = 30;

const workspaceRoot = mkdtempSync(path.join(tmpdir(), "taiyiflow-stress-"));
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
});

function makeAgent(init: Partial<AgentOptions> = {}): TaiyiAgent {
  const agent = new TaiyiAgent({
    baseUrl: "http://127.0.0.1:1",
    flowId: "stress-flow",
    apiKey: "stress-key",
    streamProtocol: "sse",
    workspace: workspaceRoot,
    enableBuiltinTools: false,
    clientId: "stress-client",
    ...init,
  });
  agents.push(agent);
  return agent;
}

function patchStream(
  agent: TaiyiAgent,
  factory: (request: ChatRequest) => AsyncIterable<StreamEvent>,
): void {
  agent.openStream = async (request) => factory(request);
}

const event = (name: string, data: Record<string, unknown>): StreamEvent =>
  StreamEvent.fromWire({ event: name, data });
const message = (index: number, runId: string): StreamEvent =>
  event("message", { chunk: `chunk-${index}`, run_id: runId });
const heartbeat = (runId: string): StreamEvent => event("heartbeat", { run_id: runId });
const close = (runId: string): StreamEvent => event("close", { reason: "done", run_id: runId });

function expectRegistriesEmpty(agent: TaiyiAgent): void {
  expect(agent.sessions.activeSessionCount).toBe(0);
  expect(agent.sessions.resumeLeases.tryAcquire("stress-probe", "stress-probe")).toBe(true);
  agent.sessions.resumeLeases.release("stress-probe", "stress-probe");
}

/** Active handles by type are the leak signal Node exposes; there is no tracemalloc equivalent. */
function activeResources(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const name of process.getActiveResourcesInfo()) {
    counts[name] = (counts[name] ?? 0) + 1;
  }
  return counts;
}

function settled(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function countEvents(stream: AsyncIterable<unknown>): Promise<number> {
  let count = 0;
  for await (const item of stream) {
    if (item) {
      count += 1;
    }
  }
  return count;
}

async function handleCount(type: string): Promise<number> {
  await settled();
  return activeResources()[type] ?? 0;
}

describe("long-running", () => {
  it("(test_session_lifecycle_1000_cycles) releases every session over 1000 create/chat/close cycles", async () => {
    const agent = makeAgent();
    patchStream(agent, function (request) {
      const runId = request.runId ?? "run";
      return (async function* () {
        for (let index = 0; index < 5; index += 1) {
          yield message(index, runId);
        }
        yield close(runId);
      })();
    });

    async function cycle(index: number): Promise<void> {
      const session = agent.createSession();
      let received = 0;
      for await (const item of session.chat(`cycle-${index}`)) {
        expect(item.isMessage || item.isClose).toBe(true);
        received += 1;
      }
      expect(received).toBe(6);
      expect(await session.wait({ timeoutMs: 10_000 })).toBe(true);
      expect(session.state).toBe(SessionState.DONE);
      await session.close();
    }

    for (let index = 0; index < 20; index += 1) {
      await cycle(index);
    }
    expectRegistriesEmpty(agent);
    const baseline = activeResources();

    for (let index = 0; index < CYCLES; index += 1) {
      await cycle(index);
    }

    expectRegistriesEmpty(agent);
    await agent.close();
    const after = activeResources();
    // Every timer and socket a session owns must be gone once the session is closed.
    for (const [type, count] of Object.entries(after)) {
      expect(count, type).toBeLessThanOrEqual((baseline[type] ?? 0) + 3);
    }
  });

  it("(test_websocket_reconnect_100_cycles) reconnects and completes the run 100 times without leaking sockets", async () => {
    const firstFrames: Record<string, unknown>[] = [];
    const restPaths = new Set<string>();
    const server = await startServer((request, response) => {
      const url = request.url ?? "";
      const pathname = url.split("?")[0] ?? url;
      // The upgrade request also lives under /api/v1/, so it is routed first.
      if ((request.headers.upgrade ?? "").toLowerCase() === "websocket") {
        socket.handleUpgrade(request, request.socket, Buffer.alloc(0), (client) =>
          socket.emit("connection", client, request),
        );
        return;
      }
      if (pathname.startsWith("/api/v1/")) {
        restPaths.add(pathname);
        const body =
          pathname === "/api/v1/run/checkpoints/resumable"
            ? []
            : pathname.includes("/sessions/")
              ? {
                  session_id: pathname.slice(pathname.lastIndexOf("/") + 1),
                  executing: true,
                  executing_run_id: "ws-run",
                  run_status: "running",
                }
              : {};
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify(body));
        return;
      }
      response.writeHead(404);
      response.end();
    });
    servers.push(server);
    const socket = new WebSocketServer({ noServer: true });
    sockets.push(socket);
    socket.on("connection", (client) => {
      client.once("message", (data) => {
        const frame = JSON.parse(data.toString()) as Record<string, unknown>;
        firstFrames.push(frame);
        const runId = (frame.run_id as string | undefined) ?? "ws-run";
        for (const chunk of ["c0", "c1", "c2"]) {
          client.send(JSON.stringify({ event: "message", data: { chunk, run_id: runId } }));
        }
        if (frame.execution_mode === "attach") {
          client.send(JSON.stringify({ event: "close", data: { reason: "done", run_id: runId } }));
          client.close(1000);
        } else {
          client.close(1001, "going away");
        }
      });
    });

    const agent = makeAgent({
      baseUrl: server.url,
      streamProtocol: "websocket",
      recoveryPolicy: "auto",
      recoveryMinBackoffMs: 0,
      recoveryMaxBackoffMs: 0,
    });
    for (let index = 0; index < 5; index += 1) {
      const session = agent.createSession();
      expect(
        await countEvents(session.chat({ inputValue: `warm-${index}`, runId: "ws-run" })),
      ).toBe(7);
      await session.close();
    }
    firstFrames.length = 0;
    const baseline = await handleCount("TCPWrap");

    for (let cycle = 0; cycle < 100; cycle += 1) {
      const session = agent.createSession();
      const texts: string[] = [];
      let sawClose = false;
      for await (const item of session.chat({
        inputValue: `cycle-${cycle}`,
        runId: "ws-run",
      })) {
        if (item.messageText !== undefined) {
          texts.push(item.messageText);
        }
        sawClose ||= item.isClose;
      }
      expect(await session.wait({ timeoutMs: 30_000 })).toBe(true);
      expect(session.state).toBe(SessionState.DONE);
      expect(sawClose).toBe(true);
      expect(texts).toEqual(["c0", "c1", "c2", "c0", "c1", "c2"]);
      await session.close();
      expectRegistriesEmpty(agent);
    }

    await agent.close();
    expect(firstFrames).toHaveLength(200);
    expect(firstFrames.filter((frame) => frame.execution_mode === "start")).toHaveLength(100);
    expect(firstFrames.filter((frame) => frame.execution_mode === "attach")).toHaveLength(100);
    expect(
      [...restPaths].filter(
        (url) => !/^\/api\/v1\/agents\/flows\/stress-flow\/sessions\/[^/]+$/.test(url),
      ),
    ).toEqual(["/api/v1/run/checkpoints/resumable"]);
    expect(await handleCount("TCPWrap")).toBeLessThanOrEqual(baseline);
  });

  it("(test_websocket_connect_failure_100_cycles) surfaces a refused connection 100 times without leaks", async () => {
    // Port 1 on loopback refuses connections.
    const client = new WebSocketStreamClient("http://127.0.0.1:1", () => "stress-key", "flow", {
      connectTimeoutMs: 2_000,
    });
    const baseline = await handleCount("TCPWrap");
    for (let cycle = 0; cycle < 100; cycle += 1) {
      const stream = client.stream(
        ChatRequest.fromWire({ input_value: `cycle-${cycle}`, session_id: "s", run_id: "r" }),
      );
      await expect(async () => {
        for await (const item of stream) {
          throw new Error(`no events expected from a refused connection: ${item.event}`);
        }
      }).rejects.toBeInstanceOf(StreamConnectionError);
    }
    expect(await handleCount("TCPWrap")).toBe(baseline);
  });

  it("(test_outbox_10000_writes_capacity_and_flush) stores, reloads and flushes 10000 entries", async () => {
    const limits: Partial<OutboxLimits> = {
      maxEntries: OUTBOX_ENTRIES,
      maxTotalBytes: 64 * 1024 * 1024,
    };
    const stateDirectory = path.join(workspaceRoot, "state");
    const outbox = new FileReportOutbox(stateDirectory, limits);
    const payload = (index: number): Record<string, unknown> => ({
      flow_id: "stress-flow",
      session_id: "stress-session",
      message_id: "stress-message",
      run_id: "stress-run",
      call_id: `call-${index}`,
      success: true,
      result: { index, text: "stress result payload" },
    });
    for (let index = 0; index < OUTBOX_ENTRIES; index += 1) {
      outbox.put(clientResultEntry(payload(index)));
    }
    expect(() => outbox.put(clientResultEntry(payload(OUTBOX_ENTRIES)))).toThrow(OutboxError);
    expect(outbox.listAll()).toHaveLength(OUTBOX_ENTRIES);

    const reopened = new FileReportOutbox(stateDirectory, limits);
    expect(reopened.listAll()).toHaveLength(OUTBOX_ENTRIES);
    expect(() => reopened.put(clientResultEntry(payload(OUTBOX_ENTRIES + 1)))).toThrow(OutboxError);

    const server = await startServer((request, response) => {
      request.resume();
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end('{"success":true}');
    });
    servers.push(server);
    const rest = new RestClient(server.url, { apiKey: "stress-key" });
    const reporter = new ToolResultReporter(rest, { outbox: reopened });
    const outcomes = await reporter.flushNow();

    expect(outcomes).toHaveLength(OUTBOX_ENTRIES);
    expect(outcomes.every((outcome) => outcome.status === ReportStatus.REPORTED)).toBe(true);
    expect(reopened.listAll()).toEqual([]);
    reopened.put(clientResultEntry(payload(0)));
    expect(reopened.listAll()).toHaveLength(1);
  });

  it("(test_outbox_default_capacity_enforced) rejects the 1001st write under the default limits", () => {
    const outbox = new FileReportOutbox(path.join(workspaceRoot, "default-state"));
    const payload = (index: number): Record<string, unknown> => ({
      flow_id: "stress-flow",
      session_id: "stress-session",
      message_id: "stress-message",
      run_id: "stress-run",
      call_id: `call-${index}`,
      success: true,
      result: { index, text: "stress result payload" },
    });
    for (let index = 0; index < 1000; index += 1) {
      outbox.put(clientResultEntry(payload(index)));
    }
    expect(() => outbox.put(clientResultEntry(payload(1000)))).toThrow(OutboxError);
    expect(outbox.listAll()).toHaveLength(1000);
    expect(new FileReportOutbox(path.join(workspaceRoot, "default-state")).listAll()).toHaveLength(
      1000,
    );
  });
});

describe("continuous stream", () => {
  it("(test_continuous_stream_simulated_30_minutes) handles a virtual 30-minute stream", async () => {
    // Virtual 30 minutes at 10 events/s: 16200 messages and 1800 heartbeats.
    const steps = VIRTUAL_MINUTES * 60 * 10;
    const agent = makeAgent();
    patchStream(agent, function (request) {
      const runId = request.runId ?? "run";
      return (async function* () {
        for (let step = 0; step < steps; step += 1) {
          yield step % 10 === 9 ? heartbeat(runId) : message(step, runId);
          // Each virtual 0.1s step yields to the event loop like the Python producer.
          await settled();
        }
        yield close(runId);
      })();
    });
    const session = agent.createSession();
    let messages = 0;
    let heartbeats = 0;
    let closes = 0;
    for await (const item of session.chat("long-run")) {
      if (item.isMessage) {
        messages += 1;
      } else if (item.isHeartbeat) {
        heartbeats += 1;
      } else if (item.isClose) {
        closes += 1;
      }
    }
    expect(await session.wait({ timeoutMs: 30_000 })).toBe(true);
    expect(session.state).toBe(SessionState.DONE);
    expect(messages).toBe(steps - steps / 10);
    expect(heartbeats).toBe(steps / 10);
    expect(closes).toBe(1);
    expect(session.droppedHeartbeats).toBe(0);
    await session.close();
    expectRegistriesEmpty(agent);
  });

  it("(test_continuous_stream_slow_consumer_backpressure) keeps every message for a consumer slower than the producer", async () => {
    const total = 5000;
    const agent = makeAgent({ eventQueueSize: 8 });
    patchStream(agent, function (request) {
      const runId = request.runId ?? "run";
      return (async function* () {
        for (let index = 0; index < total; index += 1) {
          yield message(index, runId);
          if (index % 5 === 0) {
            yield heartbeat(runId);
          }
        }
        yield close(runId);
      })();
    });
    const session = agent.createSession();
    const received: string[] = [];
    for await (const item of session.chat("slow-consumer")) {
      if (item.messageText !== undefined) {
        received.push(item.messageText);
      }
      // A consumer slower than the producer: pause while the queue fills.
      if (received.length % 50 === 0 && received.length > 0) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
    }
    expect(await session.wait({ timeoutMs: 30_000 })).toBe(true);
    expect(session.state).toBe(SessionState.DONE);
    expect(received).toEqual(Array.from({ length: total }, (_, index) => `chunk-${index}`));
    expect(session.droppedHeartbeats).toBeGreaterThan(0);
    await session.close();
    expectRegistriesEmpty(agent);
  });
});
