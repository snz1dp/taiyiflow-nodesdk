import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { WebSocketServer } from "ws";
import { afterEach, describe, expect, it } from "vitest";

import type { CollaborationPlugin } from "../../src/collaboration/client.js";
import { type Logger, NOOP_LOGGER } from "../../src/logger.js";
import {
  AgentSessionTaskHandler,
  ChatRequest,
  clientResultEntry,
  SESSION_OWNERS_FILE,
  ConfigurationError,
  DigitalWorker,
  FileReportOutbox,
  ResumableCheckpoint,
  ResumeRequest,
  SessionState,
  StreamEvent,
  TaiyiAgent,
  TaskDetachedError,
  TaskDispatch,
  TaskExecutionState,
  TaskExecutor,
  WorkerAuth,
  WorkerEventKind,
  WorkerIdentity,
  WORKER_OWNED_SESSION_OWNER,
  sessionWorkspaceOwner,
  SessionOwnerStore,
  type ScheduleAgent,
  type StreamHook,
  type TaskControl,
  type TaskReporter,
  type WorkerEvent,
  NoticeCreate,
  NotificationPolicy,
  TodoCreate,
  WaitingToolCall,
  type WorkerHook,
} from "../../src/index.js";
import { SERVER_DEFAULT_FLOW } from "../../src/worker/session-tasks.js";
import { startApi, replyJson, type Api } from "../support/api.js";
import { startServer, type TestServer } from "../support/server.js";

// Ported from Python test_worker_default_flow.py, test_worker_events.py and
// test_worker_suspend_adopt.py.
type Step = StreamEvent | SessionState;

const event = (name: string, data: Record<string, unknown> = {}): StreamEvent =>
  new StreamEvent({ event: name, data });
const chunk = (text: string): StreamEvent => event("message", { chunk: text });
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) {
    await delay(5);
  }
  expect(condition()).toBe(true);
}

const temporary: string[] = [];
const open: Api[] = [];
const servers: TestServer[] = [];
const workers: DigitalWorker[] = [];
const agents: TaiyiAgent[] = [];

function directory(prefix: string): string {
  const created = mkdtempSync(path.join(tmpdir(), prefix));
  temporary.push(created);
  return created;
}

afterEach(async () => {
  for (const worker of workers.splice(0)) {
    await worker.close();
  }
  for (const agent of agents.splice(0)) {
    await agent.close();
  }
  for (const api of open.splice(0)) {
    await api.close();
  }
  for (const server of servers.splice(0)) {
    await server.close();
  }
  for (const dir of temporary.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

class FakeStream implements AsyncIterable<StreamEvent> {
  private closed = false;

  constructor(
    private readonly session: FakeSession,
    private readonly steps: readonly Step[],
  ) {}

  [Symbol.asyncIterator](): AsyncIterator<StreamEvent> {
    return this.generate();
  }

  async *generate(): AsyncGenerator<StreamEvent> {
    for (const step of this.steps) {
      await delay(1);
      if (this.closed) {
        return;
      }
      if (typeof step === "string") {
        this.session.state = step;
        return;
      }
      for (const hook of this.session.hooks) {
        await hook.onEvent?.(this.session.sessionId, step);
      }
      yield step;
    }
    if (this.session.agent.hang && !this.closed) {
      await new Promise<void>((resolve) => {
        this.session.release = resolve;
      });
    }
    if (!this.closed) {
      this.session.state = SessionState.DONE;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

class FakeSession {
  state: string = SessionState.IDLE;
  readonly chats: ChatRequest[] = [];
  readonly resumes: (ResumableCheckpoint | undefined)[] = [];
  readonly attached: string[] = [];
  interrupts = 0;
  cancels = 0;
  release: (() => void) | undefined;
  readonly runContext = {
    runId: "run-1" as string | undefined,
    waitingCallIds: [] as string[],
    hasOutstandingSuspensions: false,
  };

  constructor(
    readonly sessionId: string,
    readonly agent: FakeAgent,
    readonly hooks: readonly StreamHook[],
  ) {}

  chat(request: ChatRequest): FakeStream {
    this.chats.push(request);
    this.state = SessionState.STREAMING;
    return new FakeStream(this, this.agent.chat);
  }

  async resume(checkpoint?: ResumableCheckpoint): Promise<FakeStream> {
    this.resumes.push(checkpoint);
    this.state = SessionState.RESUMING;
    const steps = typeof this.agent.resume === "function" ? this.agent.resume() : this.agent.resume;
    return new FakeStream(this, steps);
  }

  attachWaiting(runId: string): void {
    this.attached.push(runId);
    this.runContext.runId = runId;
    this.state = SessionState.SUSPENDED;
  }

  interrupt(): void {
    this.interrupts += 1;
    this.state = SessionState.INTERRUPTED;
  }

  async cancel(): Promise<void> {
    this.cancels += 1;
    this.state = SessionState.CANCELLED;
  }
}

class FakeAgent {
  readonly sessions: FakeSession[] = [];
  readonly resolveCalls: string[] = [];
  readonly waitingCalls: number[] = [];
  readonly workspace = directory("ty-session-task-");
  chat: readonly Step[] = [chunk("answer")];
  resume: readonly Step[] | (() => readonly Step[]) = [chunk("done")];
  hang = false;
  resolvedFlowId: string | Error = "flow-platform";
  waiting: unknown[] | Error = [];
  closed = false;

  /** Session id -> owner key; mirrors TaiyiAgent.bindSessionOwner for workspace derivation. */
  readonly bindings = new Map<string, string>();

  bindSessionOwner(flowId: string, sessionId: string, owner: string): void {
    if (sessionId.trim() && owner.trim()) {
      this.bindings.set(`${flowId}\0${sessionId}`, owner.trim());
    }
  }

  createSession(init?: { sessionId?: string; streamHooks?: readonly StreamHook[] }): FakeSession {
    const session = new FakeSession(
      init?.sessionId ?? "generated-1",
      this,
      init?.streamHooks ?? [],
    );
    this.sessions.push(session);
    return session;
  }

  async resolveFlowId(): Promise<string> {
    this.resolveCalls.push("");
    if (this.resolvedFlowId instanceof Error) {
      throw this.resolvedFlowId;
    }
    return this.resolvedFlowId;
  }

  readonly execution = {
    listResumable: async (): Promise<ResumableCheckpoint[]> => [
      ResumableCheckpoint.fromWire({
        id: "checkpoint-1",
        flow_id: "flow-1",
        session_id: "session-1",
        run_id: "run-1",
        status: "ready",
        version: 3,
        pause_reason: "tool_results",
        requires_user_resume: false,
      }),
    ],
  };

  readonly suspendedTools = {
    listWaiting: async (init?: { limit?: number }): Promise<unknown[]> => {
      this.waitingCalls.push(init?.limit ?? 0);
      if (this.waiting instanceof Error) {
        throw this.waiting;
      }
      return this.waiting;
    },
  };

  readonly toolReporter = { flush: async () => [] };
  reconcileDeadLetters = async (): Promise<unknown> => undefined;
  flushResumeReports = async (): Promise<void> => {};
  schedules = {};
  tools = {};

  async close(): Promise<void> {
    this.closed = true;
  }
}

const asAgent = (agent: FakeAgent): ScheduleAgent => agent as unknown as ScheduleAgent;

function task(extra: Record<string, unknown> = {}): TaskDispatch {
  return TaskDispatch.fromPayload(
    {
      task_id: "task-1",
      task_kind: "remote_task",
      task_type: "task",
      version: 1,
      flow_id: "flow-1",
      input_value: "hello",
      session_id: "session-1",
      request_mode: "agent",
      payload: {},
      ...extra,
    },
    "task",
  );
}

function resumeRequest(): ResumeRequest {
  return ResumeRequest.fromPayload({
    notification_id: "checkpoint-1:3",
    checkpoint_id: "checkpoint-1",
    checkpoint_version: 3,
    session_id: "session-1",
    run_id: "run-1",
    flow_id: "flow-1",
    resume_stage: "tool_results",
    reason: "tool_results_ready",
  });
}

const waitingWire = (callId: string): Record<string, unknown> => ({
  call_id: callId,
  status: "waiting",
  run_id: "run-1",
  session_id: "session-1",
  flow_id: "flow-1",
  tool_name: "expense_approval",
});

const waitingCall = (callId: string): WaitingToolCall =>
  WaitingToolCall.fromWire(waitingWire(callId));

describe("AgentSessionTaskHandler default flow", () => {
  it("fills a missing flow_id from the configured default", async () => {
    const agent = new FakeAgent();
    const flows: string[] = [];
    const handler = new AgentSessionTaskHandler(
      (flowId) => {
        flows.push(flowId);
        return asAgent(agent);
      },
      { defaultFlowId: "flow-default", recoveryDelaysMs: [5, 5, 5] },
    );

    const result = (await handler.execute(
      task({ flow_id: "" }),
      () => Promise.resolve(),
      new AbortController().signal,
    )) as Record<string, unknown>;

    expect(result["text"]).toBe("answer");
    expect(flows).toEqual(["flow-default"]);
    expect(agent.resolveCalls).toEqual([]);
  });

  it("resolves the SERVER_DEFAULT sentinel through one lazily created agent", async () => {
    const agents: FakeAgent[] = [];
    const flows: string[] = [];
    const handler = new AgentSessionTaskHandler(
      (flowId) => {
        flows.push(flowId);
        const agent = new FakeAgent();
        agents.push(agent);
        return asAgent(agent);
      },
      { defaultFlowId: SERVER_DEFAULT_FLOW, recoveryDelaysMs: [5, 5, 5] },
    );
    const signal = new AbortController().signal;

    await handler.execute(task({ flow_id: "" }), () => Promise.resolve(), signal);
    await handler.execute(task({ flow_id: "" }), () => Promise.resolve(), signal);

    expect(flows).toEqual(["", "flow-platform"]);
    // The run agent is bound to the resolved flow and never loads /config itself.
    expect(agents[1]!.resolveCalls).toEqual([]);
    // The same session is reused for the second dispatch of the same run queue.
    expect(agents[1]!.sessions).toHaveLength(1);
    expect(agents[1]!.sessions[0]!.chats).toHaveLength(2);

    await handler.close();
    expect(agents.map((agent) => agent.closed)).toEqual([true, true]);
  });

  it("fails fast without any default and never builds an agent", async () => {
    const flows: string[] = [];
    const handler = new AgentSessionTaskHandler((flowId) => {
      flows.push(flowId);
      return asAgent(new FakeAgent());
    });

    await expect(
      handler.execute(task({ flow_id: "" }), () => Promise.resolve(), new AbortController().signal),
    ).rejects.toThrow(ConfigurationError);
    await expect(
      handler.execute(task({ flow_id: "" }), () => Promise.resolve(), new AbortController().signal),
    ).rejects.toThrow(/no default flow is configured/);
    expect(flows).toEqual([]);
  });

  it("never rewrites an explicit payload flow_id", async () => {
    const agent = new FakeAgent();
    const flows: string[] = [];
    const handler = new AgentSessionTaskHandler(
      (flowId) => {
        flows.push(flowId);
        return asAgent(agent);
      },
      { defaultFlowId: "flow-default", recoveryDelaysMs: [5, 5, 5] },
    );

    await handler.execute(task(), () => Promise.resolve(), new AbortController().signal);

    expect(flows).toEqual(["flow-1"]);
  });

  it("fails before any run when the platform config has no default_flow_id", async () => {
    const api = await startApi({
      "GET /api/v1/config": replyJson({ stream_protocol: "sse" }),
    });
    open.push(api);
    const handler = new AgentSessionTaskHandler(
      (flowId) =>
        new TaiyiAgent({
          baseUrl: api.url,
          flowId: flowId || undefined,
          apiKey: "secret",
        }) as unknown as ScheduleAgent,
      { defaultFlowId: SERVER_DEFAULT_FLOW, recoveryDelaysMs: [5, 5, 5] },
    );

    try {
      await expect(
        handler.execute(
          task({ flow_id: "" }),
          () => Promise.resolve(),
          new AbortController().signal,
        ),
      ).rejects.toThrow(/default_flow_id/);
      expect(api.calls.map((call) => `${call.method} ${call.url.pathname}`)).toEqual([
        "GET /api/v1/config",
      ]);
    } finally {
      await handler.close();
    }
  });
});

describe("AgentSessionTaskHandler suspend adoption", () => {
  it("adopts a waiting run passively and notifies the observer", async () => {
    const agent = new FakeAgent();
    agent.waiting = [waitingCall("call-1"), waitingCall("call-2")];
    const waiting: [string, readonly string[]][] = [];
    const handler = new AgentSessionTaskHandler(() => asAgent(agent), {
      onTaskWaiting: (taskId, callIds) => {
        waiting.push([taskId, callIds]);
      },
    });

    await handler.adoptWaitingTask(task());

    expect(waiting).toEqual([["task-1", ["call-1", "call-2"]]]);
    expect(agent.waitingCalls).toEqual([200]);
    const session = agent.sessions[0]!;
    expect(session.attached).toEqual(["run-1"]);
    expect(session.state).toBe(SessionState.SUSPENDED);
    expect(session.runContext.waitingCallIds).toEqual([]);
    expect(session.chats).toEqual([]);
    await handler.close();
  });

  it("stays a noop without waiting calls and pending on a failed probe", async () => {
    const agent = new FakeAgent();
    const waiting: [string, readonly string[]][] = [];
    const handler = new AgentSessionTaskHandler(() => asAgent(agent), {
      onTaskWaiting: (taskId, callIds) => {
        waiting.push([taskId, callIds]);
      },
    });

    await handler.adoptWaitingTask(task());
    expect(agent.sessions).toEqual([]);

    agent.waiting = new Error("boom");
    await expect(handler.adoptWaitingTask(task())).resolves.toBeUndefined();
    expect(agent.sessions).toEqual([]);
    expect(waiting).toEqual([]);
    await handler.close();
  });

  it("acknowledges the resume and reports an adopted success exactly once", async () => {
    const agent = new FakeAgent();
    agent.waiting = [waitingCall("call-1")];
    agent.resume = [chunk("<think>hidden</think>final "), chunk("answer")];
    const acks: string[] = [];
    const successes: [string, Record<string, unknown>][] = [];
    const failures: [string, string][] = [];
    const handler = new AgentSessionTaskHandler(() => asAgent(agent), {
      onAdoptedSuccess: (dispatch, result) => {
        successes.push([dispatch.taskId, result]);
      },
      onAdoptedFailure: (dispatch, error) => {
        failures.push([dispatch.taskId, error]);
      },
    });
    await handler.adoptWaitingTask(task());

    await handler.resumeAgentLoop(resumeRequest(), async (result) => {
      acks.push(result);
    });
    await until(() => successes.length > 0);
    await delay(600);

    expect(acks).toEqual(["accepted"]);
    expect(agent.sessions[0]!.resumes).toHaveLength(1);
    expect(agent.sessions[0]!.resumes[0]?.id).toBe("checkpoint-1");
    expect(successes).toEqual([
      ["task-1", { session_id: "session-1", run_id: "run-1", text: "final answer" }],
    ]);
    expect(failures).toEqual([]);
    await handler.close();
  });

  it("reports an adopted failure once when the resumed stream errors", async () => {
    const agent = new FakeAgent();
    agent.waiting = [waitingCall("call-1")];
    agent.resume = [event("error", { error: "platform exploded", run_id: "run-1" })];
    const successes: unknown[] = [];
    const failures: [string, string][] = [];
    const handler = new AgentSessionTaskHandler(() => asAgent(agent), {
      onAdoptedSuccess: () => {
        successes.push(1);
      },
      onAdoptedFailure: (dispatch, error) => {
        failures.push([dispatch.taskId, error]);
      },
    });
    await handler.adoptWaitingTask(task());

    await handler.resumeAgentLoop(resumeRequest(), () => Promise.resolve());
    await until(() => failures.length > 0);

    expect(successes).toEqual([]);
    expect(failures.map(([taskId]) => taskId)).toEqual(["task-1"]);
    expect(failures[0]![1]).toContain("platform exploded");
    await handler.close();
  });

  it("ignores a resume whose checkpoint no longer exists", async () => {
    const agent = new FakeAgent();
    const acks: string[] = [];
    const handler = new AgentSessionTaskHandler(() => asAgent(agent));
    const request = ResumeRequest.fromPayload({
      notification_id: "checkpoint-9:3",
      checkpoint_id: "checkpoint-9",
      checkpoint_version: 3,
      session_id: "session-1",
      run_id: "run-1",
      flow_id: "flow-1",
      resume_stage: "tool_results",
      reason: "tool_results_ready",
    });

    await handler.resumeAgentLoop(request, async (result) => {
      acks.push(result);
    });

    expect(acks).toEqual(["ignored_stale"]);
    expect(agent.sessions).toEqual([]);
    await handler.close();
  });

  it("parks a resume that arrives before the frozen origin stream settles", async () => {
    const agent = new FakeAgent();
    agent.waiting = [waitingCall("call-1")];
    const acks: string[] = [];
    const handler = new AgentSessionTaskHandler(() => asAgent(agent));
    await handler.adoptWaitingTask(task());
    const session = agent.sessions[0]!;
    session.state = SessionState.STREAMING;
    session.runContext.hasOutstandingSuspensions = true;

    await handler.resumeAgentLoop(resumeRequest(), async (result) => {
      acks.push(result);
    });
    await handler.resumeAgentLoop(resumeRequest(), async (result) => {
      acks.push(result);
    });
    expect(acks).toEqual([]);
    expect(session.resumes).toEqual([]);

    session.state = SessionState.SUSPENDED;
    await until(() => acks.length > 0);
    expect(acks).toEqual(["accepted"]);
    expect(session.resumes).toHaveLength(1);
    await handler.close();
  });

  it("answers already_running when no suspension was observed", async () => {
    const agent = new FakeAgent();
    const acks: string[] = [];
    const handler = new AgentSessionTaskHandler(() => asAgent(agent));
    agent.hang = true;
    const execution = handler.execute(
      task(),
      () => Promise.resolve(),
      new AbortController().signal,
    );
    await until(() => {
      const session = agent.sessions[0];
      return session?.state === SessionState.STREAMING && session.chats.length === 1;
    });
    const session = agent.sessions[0]!;

    await handler.resumeAgentLoop(resumeRequest(), async (result) => {
      acks.push(result);
    });

    expect(acks).toEqual(["already_running"]);
    expect(session.resumes).toEqual([]);
    session.release?.();
    await execution;
    await handler.close();
  });

  it("answers ignored_stale for a parked resume when the run ends without it", async () => {
    const agent = new FakeAgent();
    agent.waiting = [waitingCall("call-1")];
    const acks: string[] = [];
    const handler = new AgentSessionTaskHandler(() => asAgent(agent));
    await handler.adoptWaitingTask(task());
    const session = agent.sessions[0]!;
    session.state = SessionState.STREAMING;
    session.runContext.hasOutstandingSuspensions = true;

    await handler.resumeAgentLoop(resumeRequest(), async (result) => {
      acks.push(result);
    });
    session.state = SessionState.DONE;

    await until(() => acks.length > 0);
    expect(acks).toEqual(["ignored_stale"]);
    expect(session.resumes).toEqual([]);
    await handler.close();
  });

  it("close cancels a parked resume without acknowledging it", async () => {
    const agent = new FakeAgent();
    agent.waiting = [waitingCall("call-1")];
    const acks: string[] = [];
    const handler = new AgentSessionTaskHandler(() => asAgent(agent));
    await handler.adoptWaitingTask(task());
    const session = agent.sessions[0]!;
    session.state = SessionState.STREAMING;
    session.runContext.hasOutstandingSuspensions = true;
    await handler.resumeAgentLoop(resumeRequest(), async (result) => {
      acks.push(result);
    });

    await handler.close();
    await delay(250);

    expect(acks).toEqual([]);
    expect(agent.closed).toBe(true);
  });

  it("detach leaves a frozen run frozen: no cancel, no resume, one interrupt", async () => {
    const agent = new FakeAgent();
    agent.chat = [chunk("working"), SessionState.SUSPENDED];
    const controls: TaskControl[] = [];
    const handler = new AgentSessionTaskHandler(() => asAgent(agent), {
      recoveryDelaysMs: [5, 5, 5],
      onControl: (_task, control, registered) => {
        if (registered) {
          controls.push(control);
        }
      },
    });

    const running = handler.execute(task(), () => Promise.resolve(), new AbortController().signal);
    const rejection = expect(running).rejects.toThrow(TaskDetachedError);
    await until(() => controls.length > 0);
    await controls[0]!.detach?.();
    await rejection;

    const session = agent.sessions[0]!;
    expect(session.state).toBe(SessionState.SUSPENDED);
    expect(session.cancels).toBe(0);
    expect(session.resumes).toEqual([]);
    expect(session.interrupts).toBe(1);
    await handler.close();
  });

  it("completeAdopted reports once and never re-executes", async () => {
    const reports: string[] = [];
    const reporter: TaskReporter = {
      running: async () => {
        reports.push("running");
      },
      success: async () => {
        reports.push("success");
      },
      failure: async () => {
        reports.push("failure");
      },
      cancelled: async () => {
        reports.push("cancelled");
      },
    };
    const executor = new TaskExecutor(
      {
        execute: () => {
          throw new Error("adopted tasks must never re-execute");
        },
      },
      reporter,
    );

    expect(await executor.completeAdopted(task(), { text: "finished" })).toBe(
      TaskExecutionState.SUCCESS,
    );
    expect(await executor.completeAdopted(task(), null, "late failure")).toBe(
      TaskExecutionState.SUCCESS,
    );
    expect(reports).toEqual(["success"]);
  });
});

type Callback = (...args: never[]) => unknown;

class FakeCollaboration {
  readonly handlers = new Map<string, Callback>();

  on(name: string, handler: Callback): this {
    this.handlers.set(name, handler);
    return this;
  }
  onTaskDispatch(handler: Callback): this {
    return this.on("dispatch", handler);
  }
  onTaskSnapshot(handler: Callback): this {
    return this.on("snapshot", handler);
  }
  onTaskCancel(handler: Callback): this {
    return this.on("cancel", handler);
  }
  onScheduleCancel(handler: Callback): this {
    return this.on("scheduleCancel", handler);
  }
  onResumeRequested(handler: Callback): this {
    return this.on("resume", handler);
  }
  onConnectionReady(handler: Callback): this {
    return this.on("ready", handler);
  }
  onConnectionLost(handler: Callback): this {
    return this.on("lost", handler);
  }
  onConnectionError(handler: Callback): this {
    return this.on("refused", handler);
  }
  onKicked(handler: Callback): this {
    return this.on("kicked", handler);
  }
  onNotification(handler: Callback): this {
    return this.on("notification", handler);
  }

  fire(name: string, ...args: unknown[]): Promise<unknown> {
    return Promise.resolve(
      (this.handlers.get(name) as ((...values: unknown[]) => unknown) | undefined)?.(...args),
    );
  }

  async start(): Promise<void> {
    await this.fire("ready", {});
  }
  async close(): Promise<void> {}
  async dispatch(): Promise<boolean> {
    return true;
  }
  fetchCalls = 0;

  async fetchRecentNotifications(): Promise<boolean> {
    this.fetchCalls += 1;
    return true;
  }
  async sendTaskStatus(): Promise<boolean> {
    return true;
  }
}

class RecordingHook implements WorkerHook {
  readonly events: WorkerEvent[] = [];
  readonly errors: [string, unknown][] = [];
  readonly calls: string[] = [];

  async onReady(): Promise<void> {
    this.calls.push("onReady");
  }
  async onStop(): Promise<void> {
    this.calls.push("onStop");
  }
  async onTaskStart(): Promise<void> {
    this.calls.push("onTaskStart");
  }
  async onTaskFinish(): Promise<void> {
    this.calls.push("onTaskFinish");
  }
  async onTaskWaiting(taskId: string, callIds: readonly string[]): Promise<void> {
    this.calls.push(`onTaskWaiting:${taskId}:${callIds.join(",")}`);
  }
  async onEvent(event: WorkerEvent): Promise<void> {
    this.events.push(event);
  }
  async onError(stage: string, error: unknown): Promise<void> {
    this.errors.push([stage, error]);
  }

  of(kind: string, action: string): WorkerEvent[] {
    return this.events.filter((entry) => entry.kind === kind && entry.action === action);
  }
}

function worker(init: Record<string, unknown> = {}): DigitalWorker {
  const created = new DigitalWorker({
    baseUrl: "https://example.test",
    auth: WorkerAuth.apiKey("secret"),
    workspace: directory("ty-worker-events-"),
    identity: new WorkerIdentity("worker-1", "Worker"),
    identityValidator: { validate: () => {} },
    collaboration: new FakeCollaboration() as unknown as CollaborationPlugin,
    ...init,
  } as ConstructorParameters<typeof DigitalWorker>[0]);
  workers.push(created);
  return created;
}

describe("DigitalWorker observation hooks", () => {
  it("emits connected on start and on every reconnect, then onStop", async () => {
    const collaboration = new FakeCollaboration();
    const hook = new RecordingHook();
    const created = worker({ collaboration, workerHooks: [hook] });

    await created.start();
    expect(hook.of(WorkerEventKind.CONNECTION, "connected")).toHaveLength(1);
    expect(hook.calls).toEqual(["onReady"]);

    await collaboration.fire("ready", {});
    expect(hook.of(WorkerEventKind.CONNECTION, "connected")).toHaveLength(2);

    await created.close();
    expect(hook.calls).toEqual(["onReady", "onStop"]);
  });

  it("reports connection state and redacts secrets in event details", async () => {
    const collaboration = new FakeCollaboration();
    const hook = new RecordingHook();
    const created = worker({ collaboration, workerHooks: [hook] });
    await created.start();

    await collaboration.fire("lost");
    await collaboration.fire("refused", new Error("refused __TOKEN__=abc123"));
    await collaboration.fire("kicked", "duplicate __TOKEN__=abc123");

    expect(hook.of(WorkerEventKind.CONNECTION, "disconnected")).toHaveLength(1);
    const refused = hook.of(WorkerEventKind.CONNECTION, "refused");
    expect(refused).toHaveLength(1);
    expect(refused[0]!.detail["error"]).toBe("Error");
    const kicked = hook.of(WorkerEventKind.CONNECTION, "kicked");
    expect(kicked).toHaveLength(1);
    expect(JSON.stringify([refused[0]!.detail, kicked[0]!.detail])).not.toContain("abc123");
  });

  it("emits task started and finished with the lifecycle hooks", async () => {
    const collaboration = new FakeCollaboration();
    const hook = new RecordingHook();
    const created = worker({
      collaboration,
      workerHooks: [hook],
      taskHandler: { execute: () => ({ ok: true }) },
      taskReporter: new NoopReporter(),
    });
    await created.start();

    await collaboration.fire("dispatch", task());
    await until(() => hook.of(WorkerEventKind.TASK, "finished").length > 0);

    const started = hook.of(WorkerEventKind.TASK, "started");
    const finished = hook.of(WorkerEventKind.TASK, "finished");
    expect(started[0]!.detail).toEqual({ task_id: "task-1", task_kind: "remote_task" });
    expect(finished[0]!.detail["state"]).toBe(TaskExecutionState.SUCCESS);
    expect(hook.calls.filter((call) => call.startsWith("onTask"))).toEqual([
      "onTaskStart",
      "onTaskFinish",
    ]);
  });

  it("keeps a broken observer from affecting execution or the other hooks", async () => {
    const collaboration = new FakeCollaboration();
    const broken: WorkerHook = {
      onEvent: () => {
        throw new Error("observer exploded");
      },
    };
    const sync: WorkerEvent[] = [];
    const recorder = new RecordingHook();
    const created = worker({
      collaboration,
      workerHooks: [
        broken,
        {
          onEvent: (event: WorkerEvent) => void sync.push(event),
        },
        recorder,
      ],
      taskHandler: { execute: () => ({ ok: true }) },
      taskReporter: new NoopReporter(),
    });
    await created.start();

    await collaboration.fire("dispatch", task());
    await until(() => recorder.of(WorkerEventKind.TASK, "finished").length > 0);

    expect(recorder.of(WorkerEventKind.CONNECTION, "connected")).toHaveLength(1);
    expect(sync.length).toBeGreaterThan(0);
    // Observer failures never recurse into on_error.
    expect(recorder.of(WorkerEventKind.ERROR, "hook")).toEqual([]);
    expect(recorder.errors).toEqual([]);
    expect(created.taskState(task())).toBe(TaskExecutionState.SUCCESS);
  });

  it("counts the outbox flush on connect", async () => {
    const api = await startApi({
      "POST /api/v1/agents/client/call/result": replyJson({ code: 200 }),
      "GET /api/v1/config": replyJson({}),
    });
    open.push(api);
    const stateDir = directory("ty-worker-outbox-");
    new FileReportOutbox(stateDir).put(
      clientResultEntry({
        flow_id: "flow-1",
        session_id: "session-1",
        message_id: "m-1",
        run_id: "run-1",
        call_id: "call-1",
        success: true,
        result: { ok: true },
        error_message: null,
      }),
    );
    const hook = new RecordingHook();
    const created = worker({ baseUrl: api.url, stateDir, workerHooks: [hook] });

    await created.start();

    const flushed = hook.of(WorkerEventKind.OUTBOX, "flushed");
    expect(flushed).toHaveLength(1);
    expect(flushed[0]!.detail).toEqual({
      reported: 1,
      pending: 0,
      dead_letter: 0,
      reconciled: 0,
    });
    expect(api.calls.map((call) => `${call.method} ${call.url.pathname}`)).toContain(
      "POST /api/v1/agents/client/call/result",
    );
  });

  it("adopts a waiting session from a RUNNING snapshot and never re-executes", async () => {
    const api = await startApi({
      "GET /api/v1/config": replyJson({}),
      "GET /api/v1/run/tool-calls/waiting": replyJson([waitingWire("call-1")]),
    });
    open.push(api);
    const collaboration = new FakeCollaboration();
    const hook = new RecordingHook();
    const created = worker({
      baseUrl: api.url,
      collaboration,
      workerHooks: [hook],
      taskHandler: {
        execute: () => {
          throw new Error("adopted tasks must never re-execute");
        },
      },
      taskReporter: new NoopReporter(),
    });
    await created.start();

    await collaboration.fire("snapshot", {
      task_id: "task-1",
      task_kind: "remote_task",
      task_type: "task",
      version: 1,
      flow_id: "flow-1",
      session_id: "session-1",
      input_value: "hello",
      status: "running",
    });

    await until(() => hook.calls.some((call) => call.startsWith("onTaskWaiting")));
    expect(hook.calls).toEqual(["onReady", "onTaskWaiting:task-1:call-1"]);
    expect(api.calls.map((call) => `${call.method} ${call.url.pathname}`)).toEqual([
      "GET /api/v1/config",
      "GET /api/v1/run/tool-calls/waiting",
    ]);
    expect(hook.of(WorkerEventKind.TASK, "finished")).toEqual([]);
  });

  it("does not probe the platform for a snapshot that is not RUNNING", async () => {
    const api = await startApi({
      "GET /api/v1/config": replyJson({}),
      "GET /api/v1/run/tool-calls/waiting": replyJson([waitingWire("call-1")]),
    });
    open.push(api);
    const collaboration = new FakeCollaboration();
    const hook = new RecordingHook();
    const created = worker({ baseUrl: api.url, collaboration, workerHooks: [hook] });
    await created.start();

    await collaboration.fire("snapshot", {
      task_id: "task-1",
      task_kind: "remote_task",
      version: 1,
      flow_id: "flow-1",
      session_id: "session-1",
      status: "success",
    });
    await delay(50);

    expect(api.calls.map((call) => call.url.pathname)).toEqual(["/api/v1/config"]);
    expect(hook.calls).toEqual(["onReady"]);
  });
});

describe("DigitalWorker platform quotas and principal REST", () => {
  it("caps the local subtask parallelism with the server quota", async () => {
    const api = await startApi({
      "GET /api/v1/config": replyJson({ max_parallelism_subtask: 2 }),
    });
    open.push(api);
    const created = worker({ baseUrl: api.url });
    await created.start();

    const internals = created as unknown as { subtaskQuota: number | undefined };
    expect(internals.subtaskQuota).toBe(2);
  });

  it("keeps the local subtask limits when the quota cannot be loaded", async () => {
    const api = await startApi({ "GET /api/v1/config": replyJson({ detail: "boom" }, 500) });
    open.push(api);
    const hook = new RecordingHook();
    const created = worker({ baseUrl: api.url, workerHooks: [hook] });
    await created.start();

    const internals = created as unknown as { subtaskQuota: number | undefined };
    expect(internals.subtaskQuota).toBeUndefined();
    expect(hook.errors).toEqual([]);
    expect(hook.of(WorkerEventKind.CONNECTION, "connected")).toHaveLength(1);
  });

  it("reports an expired license through the error hook without blocking start", async () => {
    const api = await startApi({
      "GET /api/v1/config": replyJson({ license: { expired: true } }),
    });
    open.push(api);
    const hook = new RecordingHook();
    const created = worker({ baseUrl: api.url, workerHooks: [hook] });
    await created.start();

    expect(
      hook.errors.map(([stage, error]) => [stage, error instanceof Error ? error.name : ""]),
    ).toEqual([["license", "LicenseExpiredError"]]);
    expect(hook.calls).toEqual(["onReady"]);
    expect(hook.of(WorkerEventKind.CONNECTION, "connected")).toHaveLength(1);
  });

  it("requests missed notifications once per ready", async () => {
    const collaboration = new FakeCollaboration();
    const created = worker({ collaboration });
    await created.start();
    expect(collaboration.fetchCalls).toBe(1);

    await collaboration.fire("ready", {});
    expect(collaboration.fetchCalls).toBe(2);
  });

  it("tells the operator to replace a rejected principal credential", async () => {
    const collaboration = new FakeCollaboration();
    const hook = new RecordingHook();
    const created = worker({
      collaboration,
      workerHooks: [hook],
      auth: WorkerAuth.apiKey("secret").withPrincipalCredential("tyac-abc123"),
    });
    await created.start();

    await collaboration.fire("kicked", "principal 凭证 invalid");
    expect(hook.errors.map(([stage]) => stage)).toEqual(["credential"]);
    expect(JSON.stringify(hook.of(WorkerEventKind.CONNECTION, "kicked"))).not.toContain("abc123");
  });

  it("sends todos, notices and notification policies through the principals API", async () => {
    const api = await startApi({ default: replyJson({ id: "todo-1" }) });
    open.push(api);
    const created = worker({ baseUrl: api.url });
    await created.start();

    const todo = await created.dispatchTodo(
      new TodoCreate({ targetPrincipalId: "p-1", prompt: "hi" }),
    );
    expect(todo).toEqual({ id: "todo-1" });
    await created.sendNotice(new NoticeCreate({ targetPrincipalId: "p-1", text: "done" }));
    await created.notificationPolicy("p-1");
    await created.updateNotificationPolicy(
      "p-1",
      new NotificationPolicy({ channels: ["inbox"], preferredChannel: "inbox" }),
    );

    expect(api.calls.map((call) => `${call.method} ${call.url.pathname}`)).toEqual([
      "GET /api/v1/config",
      "POST /api/v1/agents/client/principals/todos",
      "POST /api/v1/agents/client/principals/notices",
      "GET /api/v1/agents/client/principals/p-1/notification-policy",
      "PUT /api/v1/agents/client/principals/p-1/notification-policy",
    ]);
  });
});

class NoopReporter implements TaskReporter {
  async running(): Promise<void> {}
  async success(): Promise<void> {}
  async failure(): Promise<void> {}
  async cancelled(): Promise<void> {}
}

describe("session workspace ownership", () => {
  it.each([
    ["user", "user-a", "user\0user-a"],
    ["agent", "principal-1", "agent\0principal-1"],
    ["worker", "worker-1", WORKER_OWNED_SESSION_OWNER],
    ["", "user-a", WORKER_OWNED_SESSION_OWNER],
    ["user", "", WORKER_OWNED_SESSION_OWNER],
  ])("keys %s/%s as %j", (type, id, owner) => {
    expect(
      sessionWorkspaceOwner(task({ source_principal_type: type, source_principal_id: id })),
    ).toBe(owner);
  });

  it("binds every task session to its source principal", async () => {
    const agent = new FakeAgent();
    const handler = new AgentSessionTaskHandler(() => asAgent(agent), {
      sessionOwner: sessionWorkspaceOwner,
      recoveryDelaysMs: [5, 5, 5],
    });
    const signal = new AbortController().signal;

    await handler.execute(
      task({
        task_id: "t-1",
        session_id: "session-1",
        source_principal_type: "user",
        source_principal_id: "user-a",
      }),
      () => Promise.resolve(),
      signal,
    );
    await handler.execute(
      task({
        task_id: "t-2",
        session_id: "session-2",
        source_principal_type: "user",
        source_principal_id: "user-a",
      }),
      () => Promise.resolve(),
      signal,
    );
    await handler.execute(
      task({
        task_id: "t-3",
        session_id: "session-3",
        source_principal_type: "user",
        source_principal_id: "user-b",
      }),
      () => Promise.resolve(),
      signal,
    );
    await handler.execute(
      task({
        task_id: "t-4",
        task_kind: "todo",
        child_session_id: "child-1",
        source_principal_type: "agent",
        source_principal_id: "principal-1",
      }),
      () => Promise.resolve(),
      signal,
    );
    await handler.execute(
      task({ task_id: "t-5", session_id: "" }),
      () => Promise.resolve(),
      signal,
    );
    await handler.execute(
      task({ task_id: "t-6", session_id: "schedule-1", task_type: "schedule" }),
      () => Promise.resolve(),
      signal,
    );

    expect([...agent.bindings]).toEqual([
      ["flow-1\0session-1", "user\0user-a"],
      ["flow-1\0session-2", "user\0user-a"],
      ["flow-1\0session-3", "user\0user-b"],
      ["flow-1\0child-1", "agent\0principal-1"],
      ["flow-1\0generated-1", WORKER_OWNED_SESSION_OWNER],
      ["flow-1\0schedule-1", WORKER_OWNED_SESSION_OWNER],
    ]);
    await handler.close();
  });

  it("keeps one workspace per session without an owner function", async () => {
    const agent = new FakeAgent();
    const handler = new AgentSessionTaskHandler(() => asAgent(agent), {
      recoveryDelaysMs: [5, 5, 5],
    });
    await handler.execute(task(), () => Promise.resolve(), new AbortController().signal);
    expect(agent.bindings.size).toBe(0);
    await handler.close();
  });

  it("shares one workspace between the sessions of one source user", () => {
    const root = directory("ty-session-owner-");
    const agent = new TaiyiAgent({
      baseUrl: "https://example.invalid",
      flowId: "flow-1",
      apiKey: "test-key",
      workspace: root,
      enableBuiltinTools: false,
    });
    agents.push(agent);
    agent.bindSessionOwner("flow-1", "session-1", "user\0user-a");
    agent.bindSessionOwner("flow-1", "session-2", "user\0user-a");
    agent.bindSessionOwner("flow-1", "session-3", "user\0user-b");
    const first = agent.workspaceFor("flow-1", "session-1");
    expect(agent.workspaceFor("flow-1", "session-2")).toBe(first);
    expect(agent.workspaceFor("flow-1", "session-3")).not.toBe(first);
    // 归属只作用于同一流程下的会话；未绑定的会话仍各用各的目录
    expect(agent.workspaceFor("flow-2", "session-1")).not.toBe(first);
    expect(agent.workspaceFor("flow-1", "session-9")).not.toBe(first);
    expect(first.startsWith(realpathSync(root))).toBe(true);
    // 目录名不出现来源标识，仍是 UUID 形式
    expect(path.basename(first)).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  });

  it("restores the session owners persisted in the state directory after a restart", async () => {
    const root = directory("ty-session-owner-");
    const stateDir = directory("ty-session-owner-state-");
    // A local platform: REST answers the checkpoint lookup, WebSocket the chat and resume streams.
    const socket = new WebSocketServer({ noServer: true });
    const server = await startServer((request, response) => {
      if (request.headers.upgrade?.toLowerCase() === "websocket") {
        socket.handleUpgrade(request, request.socket, Buffer.alloc(0), (client) =>
          socket.emit("connection", client, request),
        );
        return;
      }
      const body = request.url?.startsWith("/api/v1/run/checkpoints/resumable")
        ? [
            {
              id: "checkpoint-1",
              flow_id: "flow-1",
              session_id: "session-1",
              run_id: "run-1",
              status: "ready",
              version: 3,
              pause_reason: "tool_results",
              requires_user_resume: false,
            },
          ]
        : {};
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify(body));
    });
    servers.push(server);
    const firstFrames: string[] = [];
    let resumedClosed = false;
    socket.on("connection", (client) => {
      client.once("message", (data) => {
        firstFrames.push(data.toString());
        client.send(JSON.stringify({ event: "message", data: { chunk: "done" } }));
        client.send(JSON.stringify({ event: "close", data: { reason: "done" } }));
        client.close(1000);
      });
      client.on("close", () => {
        resumedClosed = firstFrames.length === 4;
      });
    });
    const agentOptions = {
      baseUrl: server.url,
      flowId: "flow-1",
      apiKey: "test-key",
      workspace: root,
      enableBuiltinTools: false,
    };
    const handlerInit = {
      sessionOwner: sessionWorkspaceOwner,
      sessionOwnerStore: new SessionOwnerStore(stateDir),
      recoveryDelaysMs: [5, 5, 5],
    };
    const signal = new AbortController().signal;
    const run = (
      handler: AgentSessionTaskHandler,
      taskId: string,
      sessionId: string,
      userId: string,
    ) =>
      handler.execute(
        task({
          task_id: taskId,
          session_id: sessionId,
          source_principal_type: "user",
          source_principal_id: userId,
        }),
        () => Promise.resolve(),
        signal,
      );

    const before = new TaiyiAgent(agentOptions);
    agents.push(before);
    const first = new AgentSessionTaskHandler(() => before, handlerInit);
    await run(first, "t-1", "session-1", "user-a");
    await run(first, "t-2", "session-2", "user-a");
    await run(first, "t-3", "session-3", "user-b");
    await first.close();

    const shared = before.workspaceFor("flow-1", "session-1");
    expect(before.workspaceFor("flow-1", "session-2")).toBe(shared);
    const isolated = before.workspaceFor("flow-1", "session-3");
    expect(isolated).not.toBe(shared);
    expect(JSON.parse(readFileSync(path.join(stateDir, SESSION_OWNERS_FILE), "utf8"))).toEqual({
      "flow-1\0session-1": "user\0user-a",
      "flow-1\0session-2": "user\0user-a",
      "flow-1\0session-3": "user\0user-b",
    });

    // After a restart nothing is bound in memory; the agent for the flow loads the persisted owners.
    const after = new TaiyiAgent(agentOptions);
    agents.push(after);
    const restarted = new AgentSessionTaskHandler(() => after, handlerInit);
    const acks: string[] = [];
    await restarted.resumeAgentLoop(resumeRequest(), async (result) => {
      acks.push(result);
    });
    await until(() => resumedClosed);
    expect(acks).toEqual(["accepted"]);
    expect(JSON.parse(firstFrames.at(-1) ?? "{}")).toMatchObject({ execution_mode: "resume" });
    expect(after.workspaceFor("flow-1", "session-1")).toBe(shared);
    expect(after.workspaceFor("flow-1", "session-9")).not.toBe(shared);

    await run(restarted, "t-4", "session-3", "user-b");
    expect(after.workspaceFor("flow-1", "session-3")).toBe(isolated);
    expect(after.workspaceFor("flow-1", "session-3")).not.toBe(shared);
    await restarted.close();
    socket.close();
  });

  it("keeps the owner bindings in memory and writes nothing without a state directory", async () => {
    const stateless = new SessionOwnerStore(undefined);
    expect(stateless.save("flow-1", "session-1", "user\0user-a")).toBeUndefined();
    expect(stateless.load("flow-1").size).toBe(0);

    const agent = new FakeAgent();
    const handler = new AgentSessionTaskHandler(() => asAgent(agent), {
      sessionOwner: sessionWorkspaceOwner,
      recoveryDelaysMs: [5, 5, 5],
    });
    await handler.execute(
      task({ source_principal_type: "user", source_principal_id: "user-a" }),
      () => Promise.resolve(),
      new AbortController().signal,
    );
    expect([...agent.bindings]).toEqual([["flow-1\0session-1", "user\0user-a"]]);
    await handler.close();
  });

  it("ignores an unreadable bindings file until the next successful save", () => {
    const stateDir = path.join(directory("ty-session-owner-unreadable-"), "state");
    mkdirSync(stateDir);
    const file = path.join(stateDir, SESSION_OWNERS_FILE);
    const warnings: string[] = [];
    const logger: Logger = {
      ...NOOP_LOGGER,
      warn: (message) => warnings.push(message),
    };

    writeFileSync(file, "not json");
    expect(new SessionOwnerStore(stateDir, logger).load("flow-1").size).toBe(0);
    expect(warnings).toEqual(["Unable to read session owner bindings"]);

    // Valid JSON whose entries are not strings is ignored without a warning.
    warnings.length = 0;
    writeFileSync(file, JSON.stringify(["flow-1\0session-1"]));
    expect(new SessionOwnerStore(stateDir, logger).load("flow-1").size).toBe(0);
    expect(warnings).toEqual([]);

    // Only bindings of the requested flow are restored.
    const store = new SessionOwnerStore(stateDir, logger);
    store.save("flow-1", "session-1", "user\0user-a");
    store.save("flow-2", "session-2", "user\0user-b");
    store.save("flow-2", "session-3", "user\0user-b");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      "flow-1\0session-1": "user\0user-a",
      "flow-2\0session-2": "user\0user-b",
      "flow-2\0session-3": "user\0user-b",
    });
    const restored = new SessionOwnerStore(stateDir, logger);
    expect(restored.load("flow-1")).toEqual(new Map([["session-1", "user\0user-a"]]));
    expect(restored.load("flow-2")).toEqual(
      new Map([
        ["session-2", "user\0user-b"],
        ["session-3", "user\0user-b"],
      ]),
    );
    expect(restored.load("flow-3").size).toBe(0);
  });

  it("warns and continues when the state directory cannot be written", () => {
    // A regular file in place of the state directory makes every write fail.
    const blocked = path.join(directory("ty-session-owner-blocked-"), "state");
    writeFileSync(blocked, "");
    const warnings: string[] = [];
    const store = new SessionOwnerStore(blocked, {
      ...NOOP_LOGGER,
      warn: (message) => warnings.push(message),
    });

    expect(store.save("flow-1", "session-1", "user\0user-a")).toBeUndefined();

    expect(warnings).toContain("Unable to persist session owner bindings");
    expect(store.load("flow-1").size).toBe(0);
    expect(readFileSync(blocked, "utf8")).toBe("");
  });

  it("skips blank session ids and owners without creating the state directory", () => {
    const stateDir = path.join(directory("ty-session-owner-blank-"), "state");
    const store = new SessionOwnerStore(stateDir);

    store.save("flow-1", "  ", "user\0user-a");
    store.save("flow-1", "session-1", "  ");

    expect(existsSync(stateDir)).toBe(false);
  });
});
