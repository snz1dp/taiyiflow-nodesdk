import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { toolDefinition } from "../../src/plugins/manager.js";
import {
  AgentSession,
  ApiError,
  ChatRequest,
  LicenseExpiredError,
  OutboxStatus,
  RecoveryError,
  ResumableCheckpoint,
  ResumeLeaseRegistry,
  SessionConflictError,
  SessionState,
  SessionStream,
  StreamClosedError,
  StreamEvent,
  TaiyiAgent,
  ToolResult,
  checkpointResultsEntry,
  describeClose,
  type AgentOptions,
} from "../../src/index.js";

const BASE = "https://example.test";
const CONFIG = "/api/v1/config";
const METADATA = "/api/v1/run/flow-1/metadata";
const RESUMABLE = "/api/v1/run/checkpoints/resumable";
const STATUS = "/api/v1/agents/flows/flow-1/sessions/session-1";
const SESSION_ID = "/api/v1/session_id";
const RESULT = "/api/v1/agents/client/call/result";
const PAUSE = "/api/v1/run/sessions/session-1/pause";
const CANCEL = "/api/v1/run/sessions/session-1/cancel";
const RECORDS = "/api/v1/agents/flows/flow-1/sessions/session-1/messages/message-1/tool-calls";

const PAUSED_CONTROL = {
  session_id: "session-1",
  run_id: "run-1",
  status: "paused",
  request_id: "request-1",
  checkpoint_id: "checkpoint-1",
};
const CANCEL_CONTROL = {
  session_id: "session-1",
  run_id: "run-1",
  status: "cancel_requested",
  request_id: "request-2",
};

const workspaceRoot = mkdtempSync(path.join(tmpdir(), "taiyiflow-recovery-"));
afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true });
});

function makeAgent(init: Partial<AgentOptions> = {}): TaiyiAgent {
  return new TaiyiAgent({
    baseUrl: BASE,
    flowId: "flow-1",
    apiKey: "secret",
    streamProtocol: "websocket",
    workspace: workspaceRoot,
    enableBuiltinTools: false,
    permissionPolicy: "auto",
    recoveryMinBackoffMs: 0,
    recoveryMaxBackoffMs: 0,
    recoveryMaxAttempts: 1,
    ...init,
  });
}

const agents: TaiyiAgent[] = [];
afterEach(async () => {
  await Promise.all(agents.splice(0).map((agent) => agent.close()));
  vi.restoreAllMocks();
});

type Reply = () => unknown;

/** Answers platform REST calls from explicit routes; an unrouted call fails the test. */
function stubPlatform(agent: TaiyiAgent): {
  readonly get: Map<string, Reply>;
  readonly post: Map<string, Reply>;
  readonly posted: { path: string; body: unknown }[];
  getCalls(path: string): number;
  postCalls(path: string): number;
} {
  const get = new Map<string, Reply>([[CONFIG, () => ({})]]);
  const post = new Map<string, Reply>();
  const log: string[] = [];
  const posted: { path: string; body: unknown }[] = [];
  vi.spyOn(agent.rest, "get").mockImplementation(async (requestPath) => {
    log.push(`GET ${requestPath}`);
    const reply = get.get(requestPath);
    if (!reply) {
      throw new Error(`Unexpected GET ${requestPath}`);
    }
    return reply();
  });
  vi.spyOn(agent.rest, "post").mockImplementation(async (requestPath, body) => {
    log.push(`POST ${requestPath}`);
    posted.push({ path: requestPath, body });
    const reply = post.get(requestPath);
    if (!reply) {
      throw new Error(`Unexpected POST ${requestPath}`);
    }
    return reply();
  });
  return {
    get,
    post,
    posted,
    getCalls: (requestPath) => log.filter((item) => item === `GET ${requestPath}`).length,
    postCalls: (requestPath) => log.filter((item) => item === `POST ${requestPath}`).length,
  };
}

/** Answers in order; the last answer repeats. An `Error` reply is thrown. */
function cycle(...replies: unknown[]): Reply {
  let index = 0;
  return () => {
    const reply = replies[Math.min(index, replies.length - 1)];
    index += 1;
    if (reply instanceof Error) {
      throw reply;
    }
    return reply;
  };
}

const event = (name: string, data: Record<string, unknown> = {}): StreamEvent =>
  StreamEvent.fromWire({ event: name, data });
const finished = () => event("close", { run_finished: true });

function working(): StreamEvent {
  return event("message", {
    chunk: "working",
    run_id: "run-1",
    execution_attempt_id: "attempt-1",
    event_id: "event-1",
  });
}

function checkpointWire(status = "paused", overrides: Record<string, unknown> = {}) {
  return {
    id: "checkpoint-1",
    flow_id: "flow-1",
    session_id: "session-1",
    run_id: "run-1",
    status,
    version: 3,
    ...overrides,
  };
}

function patchStream(
  agent: TaiyiAgent,
  factory: (request: ChatRequest) => AsyncIterable<StreamEvent>,
  requests: ChatRequest[] = [],
): void {
  agent.openStream = async (request) => {
    requests.push(structuredClone(request));
    return factory(request);
  };
}

/** Each stream connection plays the next script; the last one repeats. */
function scripted(...scripts: readonly (readonly StreamEvent[])[]) {
  let seen = 0;
  return (): AsyncIterable<StreamEvent> => {
    const items = scripts[Math.min(seen, scripts.length - 1)] ?? [];
    seen += 1;
    return play(items);
  };
}

async function* play(items: readonly StreamEvent[]): AsyncIterable<StreamEvent> {
  yield* items;
}

async function* initialHold(): AsyncIterable<StreamEvent> {
  yield working();
  await never();
}

async function* initialEof(): AsyncIterable<StreamEvent> {
  yield working();
}

function never(): Promise<void> {
  return new Promise(() => undefined);
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function until(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    if (performance.now() > deadline) {
      throw new Error("Condition was not met in time");
    }
    await delay(5);
  }
}

async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const items: StreamEvent[] = [];
  for await (const item of stream) {
    items.push(item);
  }
  return items;
}

async function firstEvent(stream: SessionStream): Promise<StreamEvent> {
  const next = await stream[Symbol.asyncIterator]().next();
  if (next.done) {
    throw new Error("Stream ended before the first event");
  }
  return next.value;
}

function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) {
    throw new Error(`Item ${index} is missing`);
  }
  return item;
}

const wire = (request: ChatRequest): Record<string, unknown> =>
  ChatRequest.toWire(request) as Record<string, unknown>;

function registerEcho(agent: TaiyiAgent, handler?: Parameters<TaiyiAgent["registerTool"]>[1]) {
  return agent.registerTool(
    "echo",
    handler ?? ((_context, call) => ToolResult.ok(call.id, "done")),
    {
      definition: toolDefinition("echo", "Echo tool", { type: "object" }),
    },
  );
}

/** A report that stays queued: no in-flight retry, so the outbox state is deterministic. */
function failingReports(agent: TaiyiAgent, platform: ReturnType<typeof stubPlatform>): void {
  // Python parity sets the private retry budget to 0; the property is readonly only in TypeScript.
  Object.defineProperty(agent.toolReporter, "maxRetries", { value: 0 });
  platform.get.set(METADATA, () => ({ features: [] }));
  platform.post.set(RESULT, () => {
    throw new ApiError(500);
  });
}

async function waitForOutbox(agent: TaiyiAgent): Promise<void> {
  await until(() => agent.outbox.listAll().length > 0);
}

const clientTool = (name: string): StreamEvent =>
  event("client_tool", {
    function: { id: "call-1", name, arguments: {} },
    context: { session_id: "session-1", run_id: "run-1", message_id: "message-1" },
  });

async function* toolCallAndHold(): AsyncIterable<StreamEvent> {
  yield event("message", { run_id: "run-1", event_id: "event-1" });
  yield clientTool("echo");
  await never();
}

describe("pause, attach and resume (test_recovery)", () => {
  it("discovers the pause checkpoint and resumes it", async () => {
    const agent = makeAgent();
    const platform = stubPlatform(agent);
    platform.post.set(PAUSE, () => PAUSED_CONTROL);
    platform.get.set(RESUMABLE, () => [checkpointWire("ready")]);
    const requests: ChatRequest[] = [];
    patchStream(
      agent,
      (request) => (request.executionMode === "start" ? initialHold() : play([finished()])),
      requests,
    );
    const session = agent.createSession({ sessionId: "session-1" });

    const stream = session.chat("hello");
    await firstEvent(stream);
    const result = await session.pause();
    expect(result.status).toBe("paused");
    expect(session.state).toBe(SessionState.PAUSED);

    const resumed = await session.resume();
    expect((await collect(resumed)).map((item) => item.event)).toEqual(["close"]);
    expect(session.state).toBe(SessionState.DONE);
    expect(requests).toHaveLength(2);
    const resume = at(requests, 1);
    expect(resume.executionMode).toBe("resume");
    expect(resume.inputValue).toBe("");
    expect(resume.runId).toBe("run-1");
    expect(resume.checkpointId).toBe("checkpoint-1");
    expect(resume.checkpointVersion).toBe(3);
    expect(resume.clientId).toBe(agent.clientId);
    expect(resume.subscriptionId).toBeTruthy();
  });

  it("attaches with the current execution cursor", async () => {
    const agent = makeAgent();
    const platform = stubPlatform(agent);
    platform.post.set(PAUSE, () => PAUSED_CONTROL);
    const requests: ChatRequest[] = [];
    patchStream(
      agent,
      (request) => (request.executionMode === "start" ? initialHold() : play([finished()])),
      requests,
    );
    const session = agent.createSession({ sessionId: "session-1" });

    const stream = session.chat("hello");
    await firstEvent(stream);
    await session.pause();

    expect((await collect(session.attach())).map((item) => item.event)).toEqual(["close"]);
    const attach = at(requests, 1);
    expect(attach.executionMode).toBe("attach");
    expect(attach.runId).toBe("run-1");
    expect(attach.executionAttemptId).toBe("attempt-1");
    expect(attach.afterEventId).toBe("event-1");
    expect(attach.toolResults).toBeUndefined();
  });

  it("refuses to recover a cancelled session", async () => {
    const agent = makeAgent();
    const platform = stubPlatform(agent);
    platform.post.set(CANCEL, () => CANCEL_CONTROL);
    patchStream(agent, initialHold);
    const session = agent.createSession({ sessionId: "session-1" });
    await firstEvent(session.chat("hello"));

    await session.cancel();
    expect(session.state).toBe(SessionState.CANCELLED);
    await expect(session.resume()).rejects.toBeInstanceOf(SessionConflictError);
    expect(() => session.attach()).toThrow(SessionConflictError);
  });

  it("AUTO reconnect attaches to the still active run", async () => {
    const agent = makeAgent({ recoveryPolicy: "auto" });
    const platform = stubPlatform(agent);
    platform.get.set(RESUMABLE, () => []);
    platform.get.set(STATUS, () => ({
      run_status: "running",
      executing: true,
      executing_run_id: "run-1",
      execution_attempt_id: "attempt-2",
    }));
    const requests: ChatRequest[] = [];
    patchStream(
      agent,
      (request) => (request.executionMode === "start" ? initialEof() : play([finished()])),
      requests,
    );
    const session = agent.createSession({ sessionId: "session-1" });

    const received = await collect(session.chat("hello"));

    expect(received.map((item) => item.event)).toEqual(["message", "close"]);
    expect(session.state).toBe(SessionState.DONE);
    const attach = at(requests, 1);
    expect(attach.executionMode).toBe("attach");
    expect(attach.executionAttemptId).toBe("attempt-2");
    expect(attach.afterEventId).toBe("event-1");
  });

  it("AUTO reconnect prefers the checkpoint and honours a user resume", async () => {
    const agent = makeAgent({ recoveryPolicy: "auto" });
    const platform = stubPlatform(agent);
    platform.get.set(STATUS, () => ({
      run_status: "running",
      executing: true,
      executing_run_id: "run-1",
    }));
    let checkpoints: unknown[] = [checkpointWire("ready", { waiting_call_ids: ["call-1"] })];
    platform.get.set(RESUMABLE, () => checkpoints);
    const requests: ChatRequest[] = [];
    patchStream(
      agent,
      (request) => (request.executionMode === "start" ? initialEof() : play([finished()])),
      requests,
    );

    const first = await collect(agent.createSession({ sessionId: "session-1" }).chat("hello"));
    expect(first.map((item) => item.event)).toEqual(["message", "close"]);
    expect(at(requests, 1).executionMode).toBe("resume");
    expect(at(requests, 1).toolResults).toBeUndefined();

    checkpoints = [checkpointWire("paused", { requires_user_resume: true })];
    const second = new AgentSession(agent, "session-1");
    const received = await collect(second.chat("hello"));
    expect(received.map((item) => item.event)).toEqual(["message"]);
    expect(second.state).toBe(SessionState.PAUSED);
    expect(requests).toHaveLength(3);
    // A checkpoint that waits for the user is never resumed automatically.
    expect(at(requests, 2).executionMode).toBe("start");
  });

  it("starts a new run only after a confirmed execution loss", async () => {
    const agent = makeAgent({ recoveryPolicy: "auto" });
    const platform = stubPlatform(agent);
    platform.get.set(RESUMABLE, () => []);
    platform.get.set(STATUS, () => ({ run_status: "failed", executing: false }));
    const requests: ChatRequest[] = [];
    // Only the original run ends by EOF; the restarted run completes.
    patchStream(agent, () => (requests.length === 1 ? initialEof() : play([finished()])), requests);
    const session = agent.createSession({ sessionId: "session-1" });

    const received = await collect(session.chat("hello"));

    expect(received.map((item) => item.event)).toEqual(["message", "close"]);
    expect(session.state).toBe(SessionState.DONE);
    const restart = at(requests, 1);
    expect(restart.executionMode).toBe("start");
    expect(restart.inputValue).toBe("hello");
    expect(restart.runId).not.toMatch(/^run-1$|^$/);
    expect(restart.subscriptionId).not.toBe(at(requests, 0).subscriptionId);
  });

  it("restarts under a platform-assigned session id once the old session is gone", async () => {
    const agent = makeAgent({ recoveryPolicy: "auto" });
    const platform = stubPlatform(agent);
    platform.get.set(RESUMABLE, () => []);
    platform.get.set(STATUS, () => {
      throw new ApiError(404);
    });
    platform.get.set(SESSION_ID, () => ({ session_id: "session-platform" }));
    const requests: ChatRequest[] = [];
    patchStream(agent, () => (requests.length === 1 ? initialEof() : play([finished()])), requests);
    const session = agent.createSession({ sessionId: "session-1" });

    await collect(session.chat("hello"));

    expect(session.state).toBe(SessionState.DONE);
    expect(session.sessionId).toBe("session-platform");
    expect(at(requests, 1).sessionId).toBe("session-platform");
    expect(agent.sessions.get("session-1")).toBeUndefined();
  });

  it("never restarts from an unknown state or an uncertain checkpoint", async () => {
    const agent = makeAgent({ recoveryPolicy: "auto" });
    const platform = stubPlatform(agent);
    let status: unknown = { run_status: "mystery", executing: false };
    let checkpoints: unknown[] = [];
    platform.get.set(STATUS, () => status);
    platform.get.set(RESUMABLE, () => checkpoints);
    const requests: ChatRequest[] = [];
    patchStream(agent, initialEof, requests);
    const session = agent.createSession({ sessionId: "session-1" });

    await expect(collect(session.chat("hello"))).rejects.toBeInstanceOf(RecoveryError);
    expect(session.state).toBe(SessionState.ERROR);
    expect(requests).toHaveLength(1);
    expect(platform.getCalls(STATUS)).toBe(1);

    status = { run_status: "failed" };
    checkpoints = [
      checkpointWire("expired", { waiting_call_ids: ["call-1"], pending_call_ids: ["call-2"] }),
    ];
    const other = agent.createSession({ sessionId: "session-1" });
    await expect(collect(other.chat("hello"))).rejects.toBeInstanceOf(RecoveryError);
    expect(other.state).toBe(SessionState.ERROR);
    expect(requests).toHaveLength(2);
  });

  it("retry and repeat create explicit new runs", async () => {
    const agent = makeAgent();
    stubPlatform(agent);
    const requests: ChatRequest[] = [];
    patchStream(
      agent,
      () =>
        requests.length === 1
          ? play([event("message", { run_id: "run-1", event_id: "event-1" }), event("close")])
          : play([finished()]),
      requests,
    );
    const session = agent.createSession({ sessionId: "session-1" });

    expect(await collect(session.chat("original"))).toHaveLength(2);
    expect((await collect(session.retry())).map((item) => item.event)).toEqual(["close"]);
    expect(at(requests, 1).executionMode).toBe("start");
    expect(at(requests, 1).inputValue).toBe("请继续完成上面的任务");
    expect(at(requests, 1).runId).not.toBe("run-1");

    expect((await collect(await session.repeat())).map((item) => item.event)).toEqual(["close"]);
    expect(at(requests, 2).inputValue).toBe("请继续完成上面的任务");
  });

  it("submits an unacknowledged tool result with the resume without re-executing the tool", async () => {
    const agent = makeAgent();
    const platform = stubPlatform(agent);
    platform.post.set(PAUSE, () => PAUSED_CONTROL);
    failingReports(agent, platform);
    let executions = 0;
    registerEcho(agent, (_context, call) => {
      executions += 1;
      return ToolResult.ok(call.id, { temperature: 22 });
    });
    const requests: ChatRequest[] = [];
    patchStream(
      agent,
      (request) => (request.executionMode === "start" ? toolCallAndHold() : play([finished()])),
      requests,
    );
    const session = agent.createSession({ sessionId: "session-1" });

    const stream = session.chat("weather");
    await firstEvent(stream);
    await stream[Symbol.asyncIterator]().next();
    await waitForOutbox(agent);
    await session.pause();

    const resumed = await session.resume(
      ResumableCheckpoint.fromWire(checkpointWire("ready", { waiting_call_ids: ["call-1"] })),
    );
    expect((await collect(resumed)).map((item) => item.event)).toEqual(["close"]);
    const resume = wire(at(requests, 1));
    expect(resume["execution_mode"]).toBe("resume");
    const results = resume["tool_results"] as Record<string, unknown>[];
    expect(at(results, 0)["call_id"]).toBe("call-1");
    expect(at(results, 0)["result"]).toEqual({ temperature: 22 });
    expect(resume["submission_id"]).toBeTruthy();
    expect(executions).toBe(1);
    expect(platform.postCalls(RESULT)).toBe(1);
    expect(agent.outbox.listAll()).toEqual([]);
  });

  it("flushes a stored result before the attach stream opens", async () => {
    const agent = makeAgent();
    const platform = stubPlatform(agent);
    platform.post.set(PAUSE, () => PAUSED_CONTROL);
    failingReports(agent, platform);
    registerEcho(agent);
    const requests: ChatRequest[] = [];
    patchStream(
      agent,
      (request) => (request.executionMode === "start" ? toolCallAndHold() : play([finished()])),
      requests,
    );
    const session = agent.createSession({ sessionId: "session-1" });

    const stream = session.chat("hello");
    await firstEvent(stream);
    await stream[Symbol.asyncIterator]().next();
    await waitForOutbox(agent);
    await session.pause();
    platform.post.set(RESULT, () => ({}));

    expect((await collect(session.attach())).map((item) => item.event)).toEqual(["close"]);
    const reports = platform.posted.filter((item) => item.path === RESULT);
    expect(reports).toHaveLength(2);
    expect(at(reports, 1).body).toEqual(at(reports, 0).body);
    expect(at(requests, 1).executionMode).toBe("attach");
    expect(at(requests, 1).toolResults).toBeUndefined();
    expect(agent.outbox.listAll()).toEqual([]);
  });

  it("an observed tool call prevents an automatic restart", async () => {
    const agent = makeAgent({ recoveryPolicy: "auto" });
    const platform = stubPlatform(agent);
    platform.post.set(RESULT, () => ({}));
    platform.get.set(METADATA, () => ({ features: [] }));
    platform.get.set(RESUMABLE, () => []);
    platform.get.set(STATUS, () => ({ run_status: "failed", executing: false }));
    let executions = 0;
    registerEcho(agent, (_context, call) => {
      executions += 1;
      return ToolResult.ok(call.id, "done");
    });
    const requests: ChatRequest[] = [];
    patchStream(agent, () => play([clientTool("echo")]), requests);
    const session = agent.createSession({ sessionId: "session-1" });

    await expect(collect(session.chat("hello"))).rejects.toBeInstanceOf(RecoveryError);
    expect(session.state).toBe(SessionState.ERROR);
    expect(requests).toHaveLength(1);
    expect(executions).toBe(1);
  });

  it("recovers a stored checkpoint report without dispatching a tool", async () => {
    const agent = makeAgent();
    const platform = stubPlatform(agent);
    const stored = checkpointWire("waiting", { waiting_call_ids: ["call-1"] });
    platform.get.set(RESUMABLE, () => [stored]);
    const entry = agent.outbox.put(
      checkpointResultsEntry({
        flowId: "flow-1",
        sessionId: "session-1",
        runId: "run-1",
        checkpointId: "checkpoint-1",
        checkpointVersion: 3,
        submissionId: "submission-1",
        payload: [
          {
            flow_id: "flow-1",
            session_id: "session-1",
            run_id: "run-1",
            call_id: "call-1",
            success: true,
            result: "stored-result",
          },
        ],
      }),
    );
    const requests: ChatRequest[] = [];
    patchStream(agent, () => play([finished()]), requests);
    const session = agent.createSession({ sessionId: "session-1" });

    const recovered = await session.recoverReport(entry);
    expect(recovered).toBeDefined();
    expect((await collect(recovered ?? neverStream())).map((item) => item.event)).toEqual([
      "close",
    ]);
    expect(session.state).toBe(SessionState.DONE);
    expect(at(requests, 0).executionMode).toBe("resume");
    const results = wire(at(requests, 0))["tool_results"] as Record<string, unknown>[];
    expect(at(results, 0)["result"]).toBe("stored-result");
    expect(agent.outbox.listAll()).toEqual([]);
  });

  it("drops a stored report the platform already holds and dead-letters an unknown one", async () => {
    const agent = makeAgent();
    const platform = stubPlatform(agent);
    platform.get.set(RESUMABLE, () => []);
    platform.get.set(RECORDS, () => ({
      total: 1,
      offset: 0,
      data: [
        {
          call_id: "call-1",
          status: "success",
          message_id: "message-1",
          run_id: "run-1",
          via_client: true,
        },
      ],
    }));
    const stored = (submissionId: string) =>
      checkpointResultsEntry({
        flowId: "flow-1",
        sessionId: "session-1",
        runId: "run-1",
        checkpointId: "checkpoint-1",
        checkpointVersion: 3,
        submissionId,
        payload: [
          {
            flow_id: "flow-1",
            session_id: "session-1",
            run_id: "run-1",
            message_id: "message-1",
            call_id: "call-1",
            success: true,
            result: "stored-result",
          },
        ],
      });
    patchStream(agent, () => play([finished()]));
    const entry = agent.outbox.put(stored("submission-1"));
    const session = agent.createSession({ sessionId: "session-1" });

    expect(await session.recoverReport(entry)).toBeUndefined();
    expect(session.state).toBe(SessionState.DONE);
    expect(agent.outbox.find(entry.id)).toBeUndefined();

    platform.get.set(RECORDS, () => ({ total: 0, offset: 0, data: [] }));
    const unknown = agent.outbox.put(stored("submission-2"));
    await expect(new AgentSession(agent, "session-1").recoverReport(unknown)).rejects.toThrow(
      RecoveryError,
    );
    expect(agent.outbox.find(unknown.id)?.status).toBe(OutboxStatus.DEAD_LETTER);
  });

  it("refuses to recover a stored report from a session that is not idle", async () => {
    const agent = makeAgent();
    stubPlatform(agent);
    patchStream(agent, initialHold);
    const session = agent.createSession({ sessionId: "session-1" });
    await firstEvent(session.chat("hello"));

    await expect(
      session.recoverReport({ id: "entry", type: "checkpoint_tool_results" } as never),
    ).rejects.toBeInstanceOf(SessionConflictError);
  });
});

describe("attach run_snapshot recovery", () => {
  const snapshot = (runStatus: string): StreamEvent =>
    event("message", {
      name: "run_snapshot",
      session_id: "session-1",
      run_id: "run-1",
      run_status: runStatus,
      checkpoint: {
        id: "checkpoint-1",
        version: 1,
        status: "ready",
        resume_stage: "request_model",
        waiting_call_ids: [],
        uncertain_call_ids: [],
        requires_user_resume: false,
      },
    });
  const snapshotThenClose = (runStatus: string): AsyncIterable<StreamEvent> =>
    play([snapshot(runStatus), finished()]);

  it("settles DISCONNECTED, not DONE, when attach replays a ready snapshot", async () => {
    const agent = makeAgent();
    stubPlatform(agent);
    const requests: ChatRequest[] = [];
    patchStream(
      agent,
      (request) => (request.executionMode === "start" ? initialEof() : snapshotThenClose("ready")),
      requests,
    );
    const session = agent.createSession({ sessionId: "session-1" });

    expect((await collect(session.chat("hello"))).map((item) => item.event)).toEqual(["message"]);
    expect(session.state).toBe(SessionState.DISCONNECTED);

    expect((await collect(session.attach())).map((item) => item.event)).toEqual([
      "message",
      "close",
    ]);
    expect(session.state).toBe(SessionState.DISCONNECTED);
    expect(at(requests, 1).executionMode).toBe("attach");
  });

  it("still completes DONE when the snapshot shows a running producer", async () => {
    const agent = makeAgent();
    stubPlatform(agent);
    patchStream(agent, (request) =>
      request.executionMode === "start" ? initialEof() : snapshotThenClose("running"),
    );
    const session = agent.createSession({ sessionId: "session-1" });
    await collect(session.chat("hello"));

    await collect(session.attach());

    expect(session.state).toBe(SessionState.DONE);
  });

  it("resumes from the checkpoint after a ready snapshot", async () => {
    const agent = makeAgent();
    const platform = stubPlatform(agent);
    platform.get.set(RESUMABLE, () => [checkpointWire("ready", { version: 1 })]);
    const requests: ChatRequest[] = [];
    patchStream(
      agent,
      (request) => {
        if (request.executionMode === "start") {
          return initialEof();
        }
        return request.executionMode === "attach" ? snapshotThenClose("ready") : play([finished()]);
      },
      requests,
    );
    const session = agent.createSession({ sessionId: "session-1" });
    await collect(session.chat("hello"));
    await collect(session.attach());

    expect((await collect(await session.resume())).map((item) => item.event)).toEqual(["close"]);
    expect(session.state).toBe(SessionState.DONE);
    expect(at(requests, 2).executionMode).toBe("resume");
    expect(at(requests, 2).checkpointId).toBe("checkpoint-1");
  });

  it("AUTO resumes the checkpoint an attach snapshot revealed", async () => {
    const agent = makeAgent({ recoveryPolicy: "auto" });
    const platform = stubPlatform(agent);
    platform.get.set(STATUS, () => ({
      run_status: "running",
      executing: true,
      executing_run_id: "run-1",
    }));
    let checkpoints: unknown[] = [];
    platform.get.set(RESUMABLE, () => checkpoints);
    const requests: ChatRequest[] = [];
    patchStream(
      agent,
      (request) => {
        if (request.executionMode === "start") {
          return initialEof();
        }
        if (request.executionMode === "attach") {
          // The run froze between the EOF and the attach: the snapshot is now ready.
          checkpoints = [checkpointWire("ready", { version: 1 })];
          return snapshotThenClose("ready");
        }
        return play([finished()]);
      },
      requests,
    );
    const session = agent.createSession({ sessionId: "session-1" });

    const received = await collect(session.chat("hello"));

    expect(received.map((item) => item.event)).toEqual(["message", "message", "close", "close"]);
    expect(session.state).toBe(SessionState.DONE);
    expect(requests.map((request) => request.executionMode)).toEqual(["start", "attach", "resume"]);
    expect(at(requests, 2).checkpointId).toBe("checkpoint-1");
  });

  it("takes the resumed close as DONE even while the checkpoint is still listed", async () => {
    const agent = makeAgent({ recoveryPolicy: "auto" });
    const platform = stubPlatform(agent);
    platform.get.set(RESUMABLE, () => [checkpointWire("ready", { version: 1 })]);
    platform.get.set(STATUS, () => ({
      run_status: "ready",
      executing: false,
      executing_run_id: "run-1",
    }));
    const requests: ChatRequest[] = [];
    patchStream(
      agent,
      (request) => (request.executionMode === "start" ? initialEof() : play([finished()])),
      requests,
    );
    const session = agent.createSession({ sessionId: "session-1" });

    const received = await collect(session.chat("hello"));

    expect(received.map((item) => item.event)).toEqual(["message", "close"]);
    expect(session.state).toBe(SessionState.DONE);
    expect(requests.map((request) => request.executionMode)).toEqual(["start", "resume"]);
    expect(at(requests, 1).checkpointId).toBe("checkpoint-1");
  });
});

describe("recovery replays the client tool supply", () => {
  const echo = expect.objectContaining({ name: "echo" });

  function toolPlatform(agent: TaiyiAgent): ReturnType<typeof stubPlatform> {
    const platform = stubPlatform(agent);
    platform.get.set(METADATA, () => ({ features: [] }));
    registerEcho(agent);
    return platform;
  }

  it("replays the client_mcp_servers snapshot on resume", async () => {
    const agent = makeAgent();
    const platform = toolPlatform(agent);
    platform.post.set(PAUSE, () => PAUSED_CONTROL);
    platform.get.set(RESUMABLE, () => [checkpointWire("ready")]);
    const requests: ChatRequest[] = [];
    patchStream(
      agent,
      (request) => (request.executionMode === "start" ? initialHold() : play([finished()])),
      requests,
    );
    const session = agent.createSession({ sessionId: "session-1" });

    const stream = session.chat("hello");
    await firstEvent(stream);
    expect(at(requests, 0).clientMcpServers).toEqual({ local: [echo] });
    expect(session.runContext.clientMcpServers).toEqual({ local: [echo] });
    await session.pause();

    await collect(await session.resume());
    expect(at(requests, 1).executionMode).toBe("resume");
    expect(at(requests, 1).clientMcpServers).toEqual({ local: [echo] });
    expect(at(requests, 1).availableTools).toEqual([echo]);
  });

  it("replays the snapshot rather than the current plugins", async () => {
    const agent = makeAgent();
    const platform = toolPlatform(agent);
    platform.post.set(PAUSE, () => PAUSED_CONTROL);
    const requests: ChatRequest[] = [];
    patchStream(
      agent,
      (request) => (request.executionMode === "start" ? initialHold() : play([finished()])),
      requests,
    );
    const session = agent.createSession({ sessionId: "session-1" });

    const stream = session.chat("hello");
    await firstEvent(stream);
    await session.pause();
    agent.plugins.unregister("echo");

    await collect(session.attach());
    expect(at(requests, 1).clientMcpServers).toEqual({ local: [echo] });
    expect(at(requests, 1).availableTools).toEqual([echo]);
  });

  it("carries the snapshot through retry, repeat and a safe restart", async () => {
    const agent = makeAgent();
    const platform = toolPlatform(agent);
    const requests: ChatRequest[] = [];
    patchStream(
      agent,
      () =>
        requests.length === 1
          ? play([event("message", { run_id: "run-1", event_id: "event-1" }), event("close")])
          : play([finished()]),
      requests,
    );
    const session = agent.createSession({ sessionId: "session-1" });
    await collect(session.chat("original"));

    await collect(session.retry());
    expect(at(requests, 1).executionMode).toBe("start");
    expect(at(requests, 1).clientMcpServers).toEqual({ local: [echo] });
    // Python deviation from Java startFromTemplate: a fresh run re-derives
    // available_tools from the current plugins instead of replaying the snapshot.
    expect(at(requests, 1).availableTools).toEqual([echo]);
    await collect(await session.repeat());
    expect(at(requests, 2).clientMcpServers).toEqual({ local: [echo] });
    expect(at(requests, 2).availableTools).toEqual([echo]);

    platform.post.clear();
    const lost = makeAgent({ recoveryPolicy: "auto" });
    const lostPlatform = toolPlatform(lost);
    lostPlatform.get.set(RESUMABLE, () => []);
    lostPlatform.get.set(STATUS, () => ({ run_status: "failed", executing: false }));
    const lostRequests: ChatRequest[] = [];
    patchStream(
      lost,
      () => (lostRequests.length === 1 ? initialEof() : play([finished()])),
      lostRequests,
    );
    await collect(lost.createSession({ sessionId: "session-1" }).chat("hello"));
    expect(at(lostRequests, 1).executionMode).toBe("start");
    expect(at(lostRequests, 1).clientMcpServers).toEqual({ local: [echo] });
    expect(at(lostRequests, 1).availableTools).toEqual([echo]);
  });

  it("omits client_mcp_servers when no local tool exists", async () => {
    const agent = makeAgent();
    const platform = stubPlatform(agent);
    platform.post.set(PAUSE, () => PAUSED_CONTROL);
    const requests: ChatRequest[] = [];
    patchStream(
      agent,
      (request) => (request.executionMode === "start" ? initialHold() : play([finished()])),
      requests,
    );
    const session = agent.createSession({ sessionId: "session-1" });

    const stream = session.chat("hello");
    await firstEvent(stream);
    expect(at(requests, 0).clientMcpServers).toBeUndefined();
    await session.pause();

    await collect(session.attach());
    expect(at(requests, 1).clientMcpServers).toBeUndefined();
    expect("client_mcp_servers" in wire(at(requests, 1))).toBe(false);
  });
});

async function* neverStream(): AsyncIterable<StreamEvent> {
  await never();
  yield finished();
}

describe("network freeze (test_network_freeze)", () => {
  const freeze = (overrides: Record<string, unknown> = {}): StreamEvent =>
    event("message", {
      name: "agent_loop_network_freeze_requested",
      session_id: "session-1",
      run_id: "run-1",
      execution_attempt_id: "attempt-1",
      run_status: "network_freezing",
      pause_reason: "network",
      requires_user_resume: false,
      retry_after: 1,
      checkpoint_id: null,
      request_id: null,
      ...overrides,
    });
  const networkCheckpoint = (): StreamEvent =>
    event("message", {
      name: "agent_loop_checkpoint_created",
      session_id: "session-1",
      run_id: "run-1",
      checkpoint_id: "checkpoint-n1",
      checkpoint_status: "ready",
      pause_reason: "network",
      requires_user_resume: false,
    });
  const userPause = (): StreamEvent =>
    event("message", {
      name: "agent_loop_checkpoint_created",
      session_id: "session-1",
      run_id: "run-1",
      checkpoint_id: "checkpoint-u1",
      checkpoint_status: "paused",
      pause_reason: "user",
      requires_user_resume: true,
    });
  const licenseError = (): StreamEvent =>
    event("error", { error: "产品服务授权已到期，请联系厂商购买授权", type: "license_expired" });
  const FREEZE_CLOSE = [working(), freeze(), networkCheckpoint(), finished()];
  const networkCheckpointWire = () => ({
    id: "checkpoint-n1",
    flow_id: "flow-1",
    session_id: "session-1",
    run_id: "run-1",
    status: "ready",
    version: 2,
  });
  const draining = (retryAfter: number): ApiError =>
    new ApiError(
      503,
      { error: "服务正在重启，请稍后重试", type: "server_draining", retry_after: retryAfter },
      { method: "get", path: RESUMABLE },
    );

  it("settles DISCONNECTED when a freeze is followed by a run_finished close", async () => {
    const agent = makeAgent();
    stubPlatform(agent);
    const requests: ChatRequest[] = [];
    patchStream(agent, scripted(FREEZE_CLOSE), requests);
    const session = agent.createSession({ sessionId: "session-1" });

    const received = await collect(session.chat("hello"));

    expect(session.state).toBe(SessionState.DISCONNECTED);
    expect(at(received, received.length - 1).event).toBe("close");
    expect(requests).toHaveLength(1);
  });

  it.each([
    ["freeze then checkpoint then EOF", [working(), freeze(), networkCheckpoint()]],
    ["checkpoint then close", [working(), networkCheckpoint(), finished()]],
    ["checkpoint then EOF", [working(), networkCheckpoint()]],
    ["checkpoint before the freeze", [working(), networkCheckpoint(), freeze(), finished()]],
    ["freeze alone then EOF", [working(), freeze()]],
  ])("settles DISCONNECTED under MANUAL for %s", async (_name, script) => {
    const agent = makeAgent();
    stubPlatform(agent);
    patchStream(agent, scripted(script));
    const session = agent.createSession({ sessionId: "session-1" });

    await collect(session.chat("hello"));

    expect(session.state).toBe(SessionState.DISCONNECTED);
  });

  it("still completes DONE on a run_finished close without a freeze", async () => {
    const agent = makeAgent();
    stubPlatform(agent);
    patchStream(agent, scripted([working(), finished()]));
    const session = agent.createSession({ sessionId: "session-1" });

    await collect(session.chat("hello"));

    expect(session.state).toBe(SessionState.DONE);
  });

  it("AUTO resumes from the network checkpoint", async () => {
    const agent = makeAgent({ recoveryPolicy: "auto", recoveryMaxAttempts: 2 });
    const platform = stubPlatform(agent);
    platform.get.set(STATUS, () => ({ run_status: "ready" }));
    platform.get.set(RESUMABLE, () => [networkCheckpointWire()]);
    const requests: ChatRequest[] = [];
    patchStream(agent, scripted(FREEZE_CLOSE, [finished()]), requests);
    const session = agent.createSession({ sessionId: "session-1" });

    const received = await collect(session.chat("hello"));

    expect(session.state).toBe(SessionState.DONE);
    expect(requests).toHaveLength(2);
    const resume = at(requests, 1);
    expect(resume.executionMode).toBe("resume");
    expect(resume.inputValue).toBe("");
    expect(resume.runId).toBe("run-1");
    expect(resume.checkpointId).toBe("checkpoint-n1");
    expect(resume.checkpointVersion).toBe(2);
    expect(at(received, received.length - 1).event).toBe("close");
  });

  it("an attach that hits a freeze disconnects, and an explicit resume completes", async () => {
    const agent = makeAgent();
    const platform = stubPlatform(agent);
    platform.get.set(STATUS, () => ({ run_status: "ready" }));
    platform.get.set(RESUMABLE, () => [networkCheckpointWire()]);
    const requests: ChatRequest[] = [];
    patchStream(agent, scripted([working()], FREEZE_CLOSE, [finished()]), requests);
    const session = agent.createSession({ sessionId: "session-1" });
    await collect(session.chat("hello"));
    expect(session.state).toBe(SessionState.DISCONNECTED);

    await collect(session.attach());
    expect(session.state).toBe(SessionState.DISCONNECTED);
    expect(at(requests, 1).executionMode).toBe("attach");

    await collect(await session.resume());
    expect(session.state).toBe(SessionState.DONE);
    expect(requests).toHaveLength(3);
    expect(at(requests, 2).executionMode).toBe("resume");
  });

  it("duplicate freeze events drive exactly one recovery", async () => {
    const agent = makeAgent({ recoveryPolicy: "auto", recoveryMaxAttempts: 3 });
    const platform = stubPlatform(agent);
    platform.get.set(STATUS, () => ({ run_status: "ready" }));
    platform.get.set(RESUMABLE, () => [networkCheckpointWire()]);
    const requests: ChatRequest[] = [];
    patchStream(
      agent,
      scripted(
        [working(), freeze(), networkCheckpoint(), freeze(), networkCheckpoint(), finished()],
        [finished()],
      ),
      requests,
    );
    const session = agent.createSession({ sessionId: "session-1" });

    await collect(session.chat("hello"));

    expect(session.state).toBe(SessionState.DONE);
    expect(requests).toHaveLength(2);
    expect(platform.getCalls(RESUMABLE)).toBe(1);
  });

  it("keeps a user pause above the freeze", async () => {
    const agent = makeAgent({ recoveryPolicy: "auto", recoveryMaxAttempts: 3 });
    stubPlatform(agent);
    const requests: ChatRequest[] = [];
    patchStream(agent, scripted([working(), freeze(), userPause(), finished()]), requests);
    const session = agent.createSession({ sessionId: "session-1" });

    await collect(session.chat("hello"));

    expect(session.state).toBe(SessionState.PAUSED);
    expect(requests).toHaveLength(1);
  });

  it("still fails on a license error that follows a freeze", async () => {
    const agent = makeAgent({ recoveryPolicy: "auto", recoveryMaxAttempts: 5 });
    const platform = stubPlatform(agent);
    platform.get.set(RESUMABLE, () => [networkCheckpointWire()]);
    const requests: ChatRequest[] = [];
    patchStream(agent, scripted([working(), freeze(), licenseError(), finished()]), requests);
    const session = agent.createSession({ sessionId: "session-1" });

    await expect(collect(session.chat("hello"))).rejects.toBeInstanceOf(LicenseExpiredError);

    expect(session.state).toBe(SessionState.ERROR);
    expect(requests).toHaveLength(1);
    expect(platform.getCalls(RESUMABLE)).toBe(0);
  });

  it("stops the recovery ladder on a terminal error frame", async () => {
    const agent = makeAgent({ recoveryPolicy: "auto", recoveryMaxAttempts: 5 });
    const platform = stubPlatform(agent);
    platform.get.set(STATUS, () => ({ run_status: "ready" }));
    platform.get.set(RESUMABLE, () => [networkCheckpointWire()]);
    const requests: ChatRequest[] = [];
    patchStream(
      agent,
      scripted(FREEZE_CLOSE, FREEZE_CLOSE, [
        event("error", {
          error: "模型连续失败次数已达上限，任务终止",
          type: "model_failure_limit",
        }),
        finished(),
      ]),
      requests,
    );
    const session = agent.createSession({ sessionId: "session-1" });

    await expect(collect(session.chat("hello"))).rejects.toThrow(/已达上限/);

    expect(session.state).toBe(SessionState.ERROR);
    expect(requests).toHaveLength(3);
    for (const resume of requests.slice(1)) {
      expect(resume.executionMode).toBe("resume");
      expect(resume.runId).toBe("run-1");
      expect(resume.inputValue).toBe("");
    }
  });

  it("settles DISCONNECTED on a service-restart close under MANUAL", async () => {
    const agent = makeAgent();
    stubPlatform(agent);
    const requests: ChatRequest[] = [];
    patchStream(
      agent,
      async function* () {
        yield working();
        throw new StreamClosedError(describeClose(1012, "server draining"), 1012);
      },
      requests,
    );
    const session = agent.createSession({ sessionId: "session-1" });

    await collect(session.chat("hello"));

    expect(session.state).toBe(SessionState.DISCONNECTED);
    expect(requests).toHaveLength(1);
  });

  it("uses the retry_after hint of a draining probe as the backoff floor", async () => {
    const agent = makeAgent({
      recoveryPolicy: "auto",
      recoveryMaxAttempts: 3,
      recoveryMaxBackoffMs: 200,
    });
    const platform = stubPlatform(agent);
    platform.get.set(STATUS, () => ({ run_status: "ready" }));
    platform.get.set(RESUMABLE, cycle(draining(1), [networkCheckpointWire()]));
    const requests: ChatRequest[] = [];
    patchStream(
      agent,
      scripted([working(), freeze(), networkCheckpoint()], [finished()]),
      requests,
    );
    const session = agent.createSession({ sessionId: "session-1" });

    const started = performance.now();
    await collect(session.chat("hello"));
    const elapsed = performance.now() - started;

    expect(session.state).toBe(SessionState.DONE);
    // retry_after=1 floors the (zero) backoff but stays capped by recoveryMaxBackoffMs.
    expect(elapsed).toBeGreaterThanOrEqual(150);
    expect(elapsed).toBeLessThan(900);
    expect(platform.getCalls(RESUMABLE)).toBe(2);
    expect(requests).toHaveLength(2);
    expect(at(requests, 1).executionMode).toBe("resume");
  });

  it("uses the retry_after hint of the freeze event as the backoff floor", async () => {
    const agent = makeAgent({ recoveryPolicy: "auto", recoveryMaxBackoffMs: 200 });
    const platform = stubPlatform(agent);
    platform.get.set(STATUS, () => ({ run_status: "ready" }));
    platform.get.set(RESUMABLE, () => [networkCheckpointWire()]);
    const requests: ChatRequest[] = [];
    patchStream(
      agent,
      scripted([working(), freeze({ retry_after: 1000 }), networkCheckpoint()], [finished()]),
      requests,
    );
    const session = agent.createSession({ sessionId: "session-1" });

    const started = performance.now();
    await collect(session.chat("hello"));

    expect(session.state).toBe(SessionState.DONE);
    expect(performance.now() - started).toBeGreaterThanOrEqual(150);
    expect(platform.getCalls(RESUMABLE)).toBe(1);
  });

  it("fails after exhausting a draining platform without replaying the start", async () => {
    const agent = makeAgent({ recoveryPolicy: "auto", recoveryMaxAttempts: 2 });
    const platform = stubPlatform(agent);
    platform.get.set(RESUMABLE, cycle(draining(0)));
    const requests: ChatRequest[] = [];
    patchStream(agent, scripted([working(), freeze(), networkCheckpoint()]), requests);
    const session = agent.createSession({ sessionId: "session-1" });

    await expect(collect(session.chat("hello"))).rejects.toBeInstanceOf(RecoveryError);

    expect(session.state).toBe(SessionState.ERROR);
    expect(requests).toHaveLength(1);
    expect(platform.getCalls(RESUMABLE)).toBe(2);
  });

  it("lets an in-flight tool finish before settling DISCONNECTED on a freeze", async () => {
    const agent = makeAgent();
    const platform = stubPlatform(agent);
    platform.get.set(METADATA, () => ({ features: [] }));
    platform.post.set(RESULT, () => ({}));
    const started = deferred();
    const release = deferred();
    agent.registerTool(
      "slow_tool",
      async (_context, call) => {
        started.resolve();
        await release.promise;
        return ToolResult.ok(call.id, { ok: true });
      },
      { definition: toolDefinition("slow_tool", "Slow tool", { type: "object" }) },
    );
    const requests: ChatRequest[] = [];
    patchStream(
      agent,
      async function* () {
        yield working();
        yield clientTool("slow_tool");
        await started.promise;
        yield freeze();
        yield networkCheckpoint();
        yield finished();
      },
      requests,
    );
    const session = agent.createSession({ sessionId: "session-1" });

    const consumer = collect(session.chat("hello"));
    await until(() => session.state === SessionState.TOOL_CALLING);
    await delay(50);
    expect(session.state).toBe(SessionState.TOOL_CALLING);

    release.resolve();
    await consumer;

    expect(session.state).toBe(SessionState.DISCONNECTED);
    expect(platform.postCalls(RESULT)).toBe(1);
    expect(requests).toHaveLength(1);
  });
});

describe("pause and suspension settlement (test_suspend_session)", () => {
  const pauseCheckpoint = (): StreamEvent =>
    event("message", {
      name: "agent_loop_checkpoint_created",
      run_id: "run-1",
      checkpoint_id: "checkpoint-1",
      checkpoint_status: "paused",
      pause_reason: "user",
      requires_user_resume: true,
    });
  const waitingCheckpoint = (): StreamEvent =>
    event("message", {
      name: "agent_loop_checkpoint_created",
      run_id: "run-1",
      checkpoint_id: "checkpoint-1",
      checkpoint_status: "waiting",
      pause_reason: "tool_suspend",
      requires_user_resume: false,
    });

  it("finalizes PAUSED when the checkpoint of an accepted local pause arrives", async () => {
    const agent = makeAgent();
    const platform = stubPlatform(agent);
    platform.post.set(PAUSE, () => ({ ...PAUSED_CONTROL, status: "pause_requested" }));
    const gate = deferred();
    patchStream(agent, async function* () {
      yield event("message", { run_id: "run-1", event_id: "event-1", chunk: "第一段" });
      await gate.promise;
      yield pauseCheckpoint();
      yield finished();
    });
    const session = agent.createSession({ sessionId: "session-1" });

    const received: StreamEvent[] = [];
    for await (const item of session.chat("hello")) {
      received.push(item);
      if (item.messageText) {
        expect((await session.pause()).status).toBe("pause_requested");
        expect(session.state).toBe(SessionState.PAUSING);
        gate.resolve();
      }
    }

    expect(session.state).toBe(SessionState.PAUSED);
    expect(at(received, received.length - 1).messageName).toBe("agent_loop_checkpoint_created");
  });

  it("finalizes PAUSED when the pause checkpoint event was lost", async () => {
    const agent = makeAgent();
    const platform = stubPlatform(agent);
    platform.post.set(PAUSE, () => ({ ...PAUSED_CONTROL, status: "pause_requested" }));
    const gate = deferred();
    patchStream(agent, async function* () {
      yield event("message", { run_id: "run-1", event_id: "event-1", chunk: "第一段" });
      await gate.promise;
      yield finished();
    });
    const session = agent.createSession({ sessionId: "session-1" });

    for await (const item of session.chat("hello")) {
      if (item.messageText) {
        await session.pause();
        gate.resolve();
      }
    }

    expect(session.state).toBe(SessionState.PAUSED);
  });

  it("lets a suspended session be cancelled", async () => {
    const agent = makeAgent();
    const platform = stubPlatform(agent);
    platform.post.set(CANCEL, () => CANCEL_CONTROL);
    patchStream(agent, () => play([waitingCheckpoint(), finished()]));
    const session = agent.createSession({ sessionId: "session-1" });
    await collect(session.chat("hello"));
    expect(session.state).toBe(SessionState.SUSPENDED);

    const result = await session.cancel();

    expect(result.status).toBe("cancel_requested");
    expect(session.state).toBe(SessionState.CANCELLED);
  });

  it("ends AUTO recovery SUSPENDED on a waiting run instead of restarting", async () => {
    const agent = makeAgent({ recoveryPolicy: "auto", autoRestartOnExecutionLoss: true });
    const platform = stubPlatform(agent);
    platform.get.set(RESUMABLE, () => []);
    platform.get.set(STATUS, () => ({
      run_status: "waiting",
      executing: false,
      executing_run_id: "run-1",
    }));
    const requests: ChatRequest[] = [];
    patchStream(agent, initialEof, requests);
    const session = agent.createSession({ sessionId: "session-1" });

    const received = await collect(session.chat("hello"));

    expect(received.map((item) => item.event)).toEqual(["message"]);
    expect(session.state).toBe(SessionState.SUSPENDED);
    expect(requests).toHaveLength(1);
  });

  it("refuses to resume a checkpoint that waits for external tool results", async () => {
    const agent = makeAgent();
    stubPlatform(agent);
    patchStream(agent, () => play([waitingCheckpoint(), finished()]));
    const session = agent.createSession({ sessionId: "session-1" });
    await collect(session.chat("hello"));

    await expect(
      session.resume(
        ResumableCheckpoint.fromWire(checkpointWire("waiting", { pause_reason: "tool_suspend" })),
      ),
    ).rejects.toBeInstanceOf(RecoveryError);
  });

  it("adopts a platform-confirmed waiting run on a fresh session", async () => {
    const agent = makeAgent();
    const platform = stubPlatform(agent);
    platform.post.set(CANCEL, () => CANCEL_CONTROL);
    const session = agent.createSession({ sessionId: "session-1" });

    expect(session.attachWaiting("run-1")).toBe(session);
    expect(session.state).toBe(SessionState.SUSPENDED);
    expect(agent.sessions.get("session-1")).toBe(session);
    expect(() => session.attachWaiting("run-2")).toThrow(SessionConflictError);

    await session.cancel();
    expect(session.state).toBe(SessionState.CANCELLED);
  });
});

describe("resume lease (test_resume_lease)", () => {
  const ready = (): ResumableCheckpoint => ResumableCheckpoint.fromWire(checkpointWire("ready"));

  function holding(gate: Promise<void>): (request: ChatRequest) => AsyncIterable<StreamEvent> {
    return () =>
      (async function* () {
        yield event("message", { chunk: "x", run_id: "run-1", event_id: "e1" });
        await gate;
        yield finished();
      })();
  }

  it("acquires, renews and releases exclusively", () => {
    const registry = new ResumeLeaseRegistry();
    expect(registry.tryAcquire("s/c", "owner-1")).toBe(true);
    expect(registry.tryAcquire("s/c", "owner-2")).toBe(false);
    expect(registry.tryAcquire("s/c", "owner-1")).toBe(true);
    registry.release("s/c", "owner-2");
    expect(registry.tryAcquire("s/c", "owner-2")).toBe(false);
    registry.release("s/c", "owner-1");
    expect(registry.tryAcquire("s/c", "owner-2")).toBe(true);
    expect(() => new ResumeLeaseRegistry(0)).toThrow(RangeError);
  });

  it("takes over an expired lease and clamps a zero TTL", async () => {
    const registry = new ResumeLeaseRegistry();
    expect(registry.tryAcquire("s/c", "owner-1", 10)).toBe(true);
    expect(registry.tryAcquire("s/d", "owner-1", 0)).toBe(true);
    await delay(30);
    expect(registry.tryAcquire("s/c", "owner-2")).toBe(true);
    expect(registry.tryAcquire("s/d", "owner-2")).toBe(true);
  });

  it("spans the resumed execution and blocks a concurrent resume", async () => {
    const agent = makeAgent();
    stubPlatform(agent);
    const gate = deferred();
    patchStream(agent, holding(gate.promise));
    const session = agent.createSession({ sessionId: "session-1" });

    const stream = await session.resume(ready());
    expect((await firstEvent(stream)).event).toBe("message");
    expect(agent.sessions.resumeLeases.tryAcquire("session-1/checkpoint-1", "other")).toBe(false);

    const rival = new AgentSession(agent, "session-1");
    await expect(rival.resume(ready())).rejects.toThrow(/Resume lease/);
    expect(rival.state).toBe(SessionState.IDLE);

    gate.resolve();
    expect((await collect(stream)).map((item) => item.event)).toEqual(["close"]);
    expect(session.state).toBe(SessionState.DONE);
    expect(agent.sessions.resumeLeases.tryAcquire("session-1/checkpoint-1", "other")).toBe(true);
  });

  it("renews the lease on stream activity until the run is terminal", async () => {
    const agent = makeAgent();
    stubPlatform(agent);
    // A shorter TTL is the only way to observe a renewal inside a test.
    (agent.sessions as unknown as { resumeLeases: ResumeLeaseRegistry }).resumeLeases =
      new ResumeLeaseRegistry(400);
    patchStream(agent, () =>
      (async function* () {
        yield event("message", { chunk: "x", run_id: "run-1", event_id: "e1" });
        await delay(250);
        yield event("message", { chunk: "y", run_id: "run-1", event_id: "e2" });
        await delay(400);
        yield finished();
      })(),
    );
    const session = agent.createSession({ sessionId: "session-1" });

    const stream = await session.resume(ready());
    const iterator = stream[Symbol.asyncIterator]();
    expect((await iterator.next()).value?.event).toBe("message");
    expect((await iterator.next()).value?.event).toBe("message");
    // 450ms after the acquisition: only the renewal on the second event keeps it held.
    await delay(200);
    expect(agent.sessions.resumeLeases.tryAcquire("session-1/checkpoint-1", "other")).toBe(false);
    expect((await collect(stream)).map((item) => item.event)).toEqual(["close"]);
    expect(agent.sessions.resumeLeases.tryAcquire("session-1/checkpoint-1", "other")).toBe(true);
  });

  it("lets an idle lease expire and be taken over", async () => {
    const agent = makeAgent();
    stubPlatform(agent);
    (agent.sessions as unknown as { resumeLeases: ResumeLeaseRegistry }).resumeLeases =
      new ResumeLeaseRegistry(40);
    const gate = deferred();
    patchStream(agent, holding(gate.promise));
    const session = agent.createSession({ sessionId: "session-1" });

    const stream = await session.resume(ready());
    expect((await firstEvent(stream)).event).toBe("message");
    await delay(100);
    expect(agent.sessions.resumeLeases.tryAcquire("session-1/checkpoint-1", "other")).toBe(true);
    gate.resolve();
    await collect(stream);
  });

  it("releases the lease on interrupt and on disconnect", async () => {
    const agent = makeAgent();
    stubPlatform(agent);
    const gate = deferred();
    patchStream(agent, holding(gate.promise));
    const session = agent.createSession({ sessionId: "session-1" });

    const stream = await session.resume(ready());
    await firstEvent(stream);
    await session.interrupt();
    expect(session.state).toBe(SessionState.INTERRUPTED);
    expect(agent.sessions.resumeLeases.tryAcquire("session-1/checkpoint-1", "other")).toBe(true);
    gate.resolve();
    await collect(stream);

    const dropped = agent.createSession({ sessionId: "session-2" });
    patchStream(agent, () =>
      play([event("message", { chunk: "x", run_id: "run-1", event_id: "e1" })]),
    );
    expect((await collect(dropped.chat("hello"))).map((item) => item.event)).toEqual(["message"]);
    expect(dropped.state).toBe(SessionState.DISCONNECTED);
  });

  it("attaches without acquiring a lease", async () => {
    const agent = makeAgent();
    stubPlatform(agent);
    patchStream(agent, () =>
      play([event("message", { chunk: "x", run_id: "run-1", event_id: "e1" })]),
    );
    const session = agent.createSession({ sessionId: "session-1" });
    await collect(session.chat("hello"));
    expect(session.state).toBe(SessionState.DISCONNECTED);

    patchStream(agent, () => play([finished()]));
    await collect(session.attach());
    expect(agent.sessions.resumeLeases.tryAcquire("session-1/checkpoint-1", "other")).toBe(true);
  });

  it("retries a lease conflict and then fails the AUTO recovery", async () => {
    const agent = makeAgent({ recoveryPolicy: "auto", recoveryMaxAttempts: 2 });
    const platform = stubPlatform(agent);
    platform.get.set(RESUMABLE, () => [checkpointWire("ready")]);
    platform.get.set(STATUS, () => ({ run_status: "paused", executing: false }));
    expect(agent.sessions.resumeLeases.tryAcquire("session-1/checkpoint-1", "other")).toBe(true);
    patchStream(agent, async function* () {
      yield event("message", { chunk: "x", run_id: "run-1", event_id: "e1" });
      throw new Error("stream dropped");
    });
    const session = agent.createSession({ sessionId: "session-1" });

    await expect(collect(session.chat("hello"))).rejects.toThrow(/Recovery attempts exhausted/);

    expect(session.state).toBe(SessionState.ERROR);
    expect(platform.getCalls(RESUMABLE)).toBe(2);
    expect(agent.sessions.resumeLeases.tryAcquire("session-1/checkpoint-1", "intruder")).toBe(
      false,
    );
  });

  it("holds the lease through an AUTO recovery and releases it on completion", async () => {
    const agent = makeAgent({ recoveryPolicy: "auto" });
    const platform = stubPlatform(agent);
    platform.get.set(RESUMABLE, () => [checkpointWire("ready")]);
    platform.get.set(STATUS, () => ({ run_status: "paused", executing: false }));
    const modes: (string | undefined)[] = [];
    patchStream(agent, (request) => {
      modes.push(request.executionMode);
      return request.executionMode === "start"
        ? play([event("message", { chunk: "x", run_id: "run-1", event_id: "e1" })])
        : play([finished()]);
    });
    const session = agent.createSession({ sessionId: "session-1" });

    const received = await collect(session.chat("hello"));

    expect(received.map((item) => item.event)).toEqual(["message", "close"]);
    expect(modes).toEqual(["start", "resume"]);
    expect(session.state).toBe(SessionState.DONE);
    expect(agent.sessions.resumeLeases.tryAcquire("session-1/checkpoint-1", "other")).toBe(true);
  });

  function silent(): AsyncIterable<StreamEvent> {
    return neverStream();
  }

  it("fails a MANUAL resume whose stream never establishes", async () => {
    const agent = makeAgent({ resumeEstablishTimeoutMs: 50 });
    stubPlatform(agent);
    patchStream(agent, silent);
    const session = agent.createSession({ sessionId: "session-1" });

    const stream = await session.resume(ready());
    await expect(collect(stream)).rejects.toThrow(
      "Resume stream establishment timed out after 0.05s",
    );
    expect(session.state).toBe(SessionState.ERROR);
    expect(agent.sessions.resumeLeases.tryAcquire("session-1/checkpoint-1", "other")).toBe(true);
  });

  it("retries an AUTO resume whose stream never established", async () => {
    const agent = makeAgent({ recoveryPolicy: "auto", resumeEstablishTimeoutMs: 50 });
    const platform = stubPlatform(agent);
    platform.get.set(STATUS, () => ({ run_status: "paused", executing: false }));
    platform.get.set(RESUMABLE, () => [checkpointWire("ready")]);
    const errors: unknown[] = [];
    agent.streamHooks.push({ onError: (_sessionId, error) => void errors.push(error) });
    let opens = 0;
    patchStream(agent, () => {
      opens += 1;
      return opens === 1 ? silent() : play([finished()]);
    });
    const session = agent.createSession({ sessionId: "session-1" });

    const stream = await session.resume(ready());
    expect((await collect(stream)).map((item) => item.event)).toEqual(["close"]);
    expect(session.state).toBe(SessionState.DONE);
    expect(opens).toBe(2);
    expect(
      errors.some((error) => String(error).includes("Resume stream establishment timed out")),
    ).toBe(true);
  });

  it("disables the establish timeout once the first event arrived", async () => {
    const agent = makeAgent({ resumeEstablishTimeoutMs: 50 });
    stubPlatform(agent);
    patchStream(agent, () =>
      (async function* () {
        yield event("message", { chunk: "x", run_id: "run-1", event_id: "e1" });
        await delay(100);
        yield finished();
      })(),
    );
    const session = agent.createSession({ sessionId: "session-1" });

    const stream = await session.resume(ready());
    expect((await collect(stream)).map((item) => item.event)).toEqual(["message", "close"]);
    expect(session.state).toBe(SessionState.DONE);
  });

  it("skips the establish check when the timeout is zero", async () => {
    const agent = makeAgent({ resumeEstablishTimeoutMs: 0 });
    stubPlatform(agent);
    patchStream(agent, () =>
      (async function* () {
        await delay(60);
        yield finished();
      })(),
    );
    const session = agent.createSession({ sessionId: "session-1" });

    const stream = await session.resume(ready());
    expect((await collect(stream)).map((item) => item.event)).toEqual(["close"]);
    expect(session.state).toBe(SessionState.DONE);
  });

  function storedEntry(submissionId = "submission-1") {
    return checkpointResultsEntry({
      flowId: "flow-1",
      sessionId: "session-1",
      runId: "run-1",
      checkpointId: "checkpoint-1",
      checkpointVersion: 3,
      submissionId,
      payload: [
        {
          flow_id: "flow-1",
          session_id: "session-1",
          run_id: "run-1",
          message_id: "message-1",
          call_id: "call-1",
          success: true,
          result: { ok: true },
          error_message: null,
        },
      ],
    });
  }

  it("resumes stored checkpoint results after a restart", async () => {
    const agent = makeAgent();
    const platform = stubPlatform(agent);
    platform.get.set(RESUMABLE, () => [
      checkpointWire("waiting", { waiting_call_ids: ["call-1"] }),
    ]);
    platform.get.set(RECORDS, () => ({
      total: 1,
      offset: 0,
      data: [
        {
          call_id: "call-1",
          status: "waiting",
          message_id: "message-1",
          run_id: "run-1",
          via_client: true,
        },
      ],
    }));
    const requests: ChatRequest[] = [];
    patchStream(agent, () => play([finished()]), requests);
    const entry = agent.outbox.put(storedEntry());

    await agent.flushResumeReports();
    await until(() => agent.sessions.get("session-1") === undefined);

    const results = wire(at(requests, 0))["tool_results"] as Record<string, unknown>[];
    expect(at(requests, 0).executionMode).toBe("resume");
    expect(at(results, 0)["call_id"]).toBe("call-1");
    expect(agent.outbox.find(entry.id)).toBeUndefined();
  });

  it("keeps a stored report for its registered session and reconciles dead letters", async () => {
    const agent = makeAgent();
    const platform = stubPlatform(agent);
    platform.get.set(RECORDS, () => ({
      total: 1,
      offset: 0,
      data: [
        {
          call_id: "call-1",
          status: "success",
          message_id: "message-1",
          run_id: "run-1",
          via_client: true,
        },
      ],
    }));
    const requests: ChatRequest[] = [];
    patchStream(agent, () => play([finished()]), requests);
    const registered = agent.createSession({ sessionId: "session-1" });
    agent.sessions.register(registered);
    const entry = agent.outbox.put(storedEntry());

    await agent.flushResumeReports();
    expect(requests).toEqual([]);
    expect(agent.outbox.find(entry.id)).toBeDefined();

    agent.sessions.remove(registered);
    agent.outbox.markDeadLetter(entry.id, "http-404");
    await agent.flushResumeReports();
    expect(agent.outbox.find(entry.id)).toBeUndefined();
    expect(requests).toEqual([]);
  });
});
