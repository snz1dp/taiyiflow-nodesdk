import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { CollaborationPlugin } from "../../src/collaboration/client.js";
import { ConfiguredIdentityValidator } from "../../src/worker/identity.js";
import { DELIVER_PROMPT_HINT } from "../../src/plugins/delivery.js";
import { TaskDispatch } from "../../src/collaboration/models.js";
import {
  ApiError,
  ChatRequest,
  ConfigurationError,
  DigitalWorker,
  PlatformTaskReporter,
  RequestTimeoutError,
  TaskExecutionState,
  TaiyiAgent,
  TaskExecutor,
  WorkerAuth,
  WorkerIdentity,
  WorkerRuntime,
  WorkerState,
  type TaskReporter,
  type WorkerTaskHandler,
} from "../../src/index.js";
import type { JsonValue } from "../../src/transport/json.js";
import { startApi, replyJson, type Api } from "../support/api.js";

class Handler implements WorkerTaskHandler {
  result: JsonValue;
  calls = 0;
  started = deferred<void>();
  released = deferred<void>();

  constructor(result: JsonValue = null) {
    this.result = result;
  }

  async execute(): Promise<JsonValue> {
    this.calls += 1;
    this.started.resolve();
    await this.released.promise;
    return this.result;
  }
}

class Reporter implements TaskReporter {
  runningCalls = 0;
  successCalls = 0;
  failureCalls = 0;
  cancelCalls = 0;

  async running(): Promise<void> {
    this.runningCalls += 1;
  }
  async success(): Promise<void> {
    this.successCalls += 1;
  }
  async failure(): Promise<void> {
    this.failureCalls += 1;
  }
  async cancelled(): Promise<void> {
    this.cancelCalls += 1;
  }
}

class MemoryStore {
  load() {
    return undefined;
  }
  save() {}
  clear() {}
}

class Registrar {
  async register() {
    return { identity: new WorkerIdentity("registered-worker", "Worker") };
  }
}

type Callback = (...args: never[]) => unknown;

/** Mirrors the plugin surface the worker wires in start(). */
class FakeCollaboration {
  isConnected = false;
  closed = false;
  principalId: string | undefined;
  lastConnectionError: string | undefined;
  fetchedNotifications: number[] = [];
  readonly statuses: unknown[][] = [];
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

  async fire(name: string, ...args: unknown[]): Promise<unknown> {
    return (this.handlers.get(name) as ((...values: unknown[]) => unknown) | undefined)?.(...args);
  }

  async start(): Promise<void> {
    this.isConnected = true;
    await this.fire("ready", {});
  }
  async close(): Promise<void> {
    this.closed = true;
    this.isConnected = false;
  }
  async dispatch(task: TaskDispatch): Promise<boolean> {
    return (await this.fire("dispatch", task)) === true;
  }
  async fetchRecentNotifications(limit: number): Promise<boolean> {
    this.fetchedNotifications.push(limit);
    return true;
  }
  async sendTaskStatus(
    taskId: string,
    status: string,
    expectedVersion?: number,
    statusPayload?: unknown,
  ): Promise<boolean> {
    this.statuses.push([taskId, status, expectedVersion, statusPayload]);
    return true;
  }
}

const task = (taskId = "task-1", kind = "remote_task"): TaskDispatch =>
  TaskDispatch.fromPayload(
    {
      task_id: taskId,
      task_kind: kind,
      task_type: "task",
      version: 1,
      flow_id: "flow-1",
      input_value: "hello",
      session_id: "session-1",
      request_mode: "agent",
      payload: {},
    },
    "task",
  );

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const jsonHeaders = { headers: { "Content-Type": "application/json" } };
const temporary: string[] = [];
const workers: DigitalWorker[] = [];
const apis: Api[] = [];

function workspace(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "ty-worker-runtime-"));
  temporary.push(directory);
  return directory;
}

function worker(init: Partial<ConstructorParameters<typeof DigitalWorker>[0]>): DigitalWorker {
  const created = new DigitalWorker({
    baseUrl: "https://example.test",
    auth: WorkerAuth.apiKey("secret"),
    workspace: workspace(),
    identity: new WorkerIdentity("worker-1", "Worker"),
    identityValidator: { validate: () => {} },
    ...init,
  } as ConstructorParameters<typeof DigitalWorker>[0]);
  workers.push(created);
  return created;
}

async function until(condition: () => boolean): Promise<void> {
  for (let index = 0; index < 200 && !condition(); index++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(condition()).toBe(true);
}

afterEach(async () => {
  for (const created of workers.splice(0)) {
    await created.close();
  }
  for (const api of apis.splice(0)) {
    await api.close();
  }
  for (const directory of temporary.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("WorkerRuntime", () => {
  it("limits active operations and queues excess work", async () => {
    const runtime = new WorkerRuntime({ concurrency: 2, queueCapacity: 2 });
    runtime.online();
    const release = deferred<void>();
    let active = 0;
    let maxActive = 0;
    let started = 0;
    const operation = async (): Promise<void> => {
      started += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await release.promise;
      active -= 1;
    };

    const runners = [
      runtime.submit(operation),
      runtime.submit(operation),
      runtime.submit(operation),
      runtime.submit(operation),
    ];
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(started).toBe(2);
    expect(maxActive).toBe(2);
    expect(runtime.activeTasks).toBe(4);
    expect(runtime.submit(operation)).toBeUndefined();
    release.resolve();
    await Promise.all(runners.map((runner) => runner?.done));
    expect(runtime.activeTasks).toBe(0);
    await runtime.close();
  });

  it("keeps an explicit pause across online() and drain()", async () => {
    const runtime = new WorkerRuntime({ concurrency: 1 });
    const noop = async (): Promise<void> => {};
    expect(runtime.isPaused).toBe(false);
    runtime.online();
    expect(runtime.state).toBe(WorkerState.ONLINE);

    runtime.pause();
    expect(runtime.isPaused).toBe(true);
    runtime.online();
    expect(runtime.state).toBe(WorkerState.PAUSED);
    expect(runtime.submit(noop)).toBeUndefined();

    runtime.resume();
    expect(runtime.state).toBe(WorkerState.ONLINE);
    await runtime.submit(noop)?.done;

    expect(await runtime.drain(1_000)).toBe(true);
    runtime.online();
    expect(runtime.state).toBe(WorkerState.PAUSED);
    await runtime.close();
    runtime.resume();
    expect(runtime.state).toBe(WorkerState.OFFLINE);
    expect(await runtime.wait()).toBeUndefined();
  });

  it("validates concurrency and queue capacity", () => {
    expect(() => new WorkerRuntime({ concurrency: 0 })).toThrow(RangeError);
    expect(() => new WorkerRuntime({ queueCapacity: -1 })).toThrow(RangeError);
  });
});

describe("DigitalWorker", () => {
  it("leads every request with the main workspace AGENTS.md as it reads at request time", async () => {
    const root = workspace();
    // The agent's builtin tools read the flow metadata from the platform; nothing else is fetched.
    const api = await startApi({ default: replyJson({}) });
    apis.push(api);
    const created = worker({ workspace: root, baseUrl: api.url });
    const agents = created as unknown as { createAgent(flowId: string): TaiyiAgent };
    // One flow keeps one cached agent, as the session task handler does.
    const agent = agents.createAgent("flow-1");
    const session = agent.createSession({ sessionId: "session-1" });
    const instructionsOfNextRequest = async (): Promise<unknown> => {
      const request = ChatRequest.fromWire({ input_value: "hello", session_id: "session-1" });
      session.runContext.begin(request);
      await agent.prepareToolSupply(session, request);
      return request.clientInstructions;
    };

    expect(await instructionsOfNextRequest()).toBe(DELIVER_PROMPT_HINT);

    writeFileSync(path.join(root, "AGENTS.md"), "  workspace\n");
    expect(await instructionsOfNextRequest()).toBe(`workspace\n\n${DELIVER_PROMPT_HINT}`);

    // An edit between two requests of the same flow reaches the second request without a restart.
    writeFileSync(path.join(root, "AGENTS.md"), "revised\n");
    expect(await instructionsOfNextRequest()).toBe(`revised\n\n${DELIVER_PROMPT_HINT}`);

    writeFileSync(path.join(root, "AGENTS.md"), "   ");
    expect(await instructionsOfNextRequest()).toBe(DELIVER_PROMPT_HINT);
    await agent.close();
  });

  it("routes a custom handler, validates the identity and finishes online", async () => {
    const collaboration = new FakeCollaboration();
    const handler = new Handler({ custom: true });
    handler.released.resolve();
    const reporter = new Reporter();
    let validated: WorkerIdentity | undefined;
    const created = worker({
      taskHandler: handler,
      taskReporter: reporter,
      collaboration: collaboration as unknown as CollaborationPlugin,
      identityValidator: {
        validate: (identity) => {
          validated = identity;
        },
      },
    });
    await created.start();
    expect(created.state).toBe(WorkerState.ONLINE);
    expect(validated).toEqual(new WorkerIdentity("worker-1", "Worker"));
    expect(collaboration.fetchedNotifications).toEqual([50]);

    expect(await collaboration.dispatch(task())).toBe(true);
    await handler.started.promise;
    await until(() => created.taskState(task()) === TaskExecutionState.SUCCESS);
    expect(handler.calls).toBe(1);
    expect([reporter.runningCalls, reporter.successCalls]).toEqual([1, 1]);

    await created.pause();
    expect(created.state).toBe(WorkerState.PAUSED);
    expect(await collaboration.dispatch(task("paused-task"))).toBe(false);
    await created.resume();
    await created.close();
    expect(collaboration.closed).toBe(true);
    expect(created.state).toBe(WorkerState.OFFLINE);
    expect(created.healthStatus()["status"]).toBe("stopping");
  });

  it("registers the identity before the connection is ready", async () => {
    const collaboration = new FakeCollaboration();
    const validated: WorkerIdentity[] = [];
    const created = worker({
      identity: undefined,
      displayName: "Worker",
      workerRegistrar: new Registrar(),
      taskHandler: new Handler(),
      taskReporter: new Reporter(),
      collaboration: collaboration as unknown as CollaborationPlugin,
      identityValidator: { validate: (identity) => void validated.push(identity) },
    });
    await created.start();
    expect(validated).toEqual([new WorkerIdentity("registered-worker", "Worker")]);
  });

  it("requires an identity or a registrar, and a display name for registration", () => {
    expect(() =>
      worker({
        identity: undefined,
        workerRegistrar: new Registrar(),
      }),
    ).toThrow("display_name is required");
    expect(
      () =>
        new DigitalWorker({
          baseUrl: "https://example.test",
          auth: WorkerAuth.apiKey("secret"),
          workspace: workspace(),
          identityValidator: { validate: () => {} },
        }),
    ).toThrow("identity or worker_registrar is required");
    expect(() => worker({ deviceName: " " })).toThrow("device_name must not be blank");
    expect(() => worker({ toolExecutionTimeoutMs: 0 })).toThrow("must be positive");
  });

  it("wires cancelled confirmations to the collaboration WS instead of REST", async () => {
    const collaboration = new FakeCollaboration();
    const requests: [string, string][] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      requests.push([init?.method ?? "GET", String(input)]);
      return new Response(
        JSON.stringify(
          String(input).includes("/collaborations/task-1") ? { status: "running", version: 9 } : {},
        ),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    const created = worker({
      collaboration: collaboration as unknown as CollaborationPlugin,
      fetch: fetchImpl as unknown as typeof fetch,
    });
    await created.start();
    await (created as unknown as { reporter: PlatformTaskReporter }).reporter.cancelled(
      task(),
      "cancel-1",
    );
    expect(collaboration.statuses).toEqual([
      ["task-1", "cancelled", 9, { cancel_request_id: "cancel-1" }],
    ]);
    const methods = requests.map(([method]) => method);
    expect(methods).not.toContain("PATCH");
    expect(methods.filter((method) => method === "POST")).toHaveLength(1);
    expect(requests.every(([, url]) => !url.includes("/login"))).toBe(true);
  });

  it("refreshes a dynamic credential once and never retries a static 401", async () => {
    const token = { value: "old-token", refreshes: 0 };
    const auth = WorkerAuth.apiKey("old-token");
    vi.spyOn(auth, "supportsRefresh", "get").mockReturnValue(true);
    vi.spyOn(auth, "accessToken").mockImplementation(() => token.value);
    vi.spyOn(auth, "refreshAfterUnauthorized").mockImplementation(async () => {
      token.refreshes += 1;
      token.value = "new-token";
      return true;
    });
    const seen: string[] = [];
    const dynamic = worker({
      auth,
      fetch: (async (input: Request | string, init?: RequestInit) => {
        seen.push(new Headers(init?.headers).get("Authorization") ?? "");
        return seen.at(-1) === "Bearer new-token"
          ? new Response('{"ok":true}', jsonHeaders)
          : new Response('{"detail":"unauthorized"}', { ...jsonHeaders, status: 401 });
      }) as unknown as typeof fetch,
    });
    expect(await dynamic.principals.getNotificationPolicy("principal-1")).toEqual({ ok: true });
    expect([token.refreshes, seen]).toEqual([1, ["Bearer old-token", "Bearer new-token"]]);

    const staticCalls: string[] = [];
    const fixed = worker({
      auth: WorkerAuth.apiKey("static-token"),
      fetch: (async () => {
        staticCalls.push("call");
        return new Response('{"detail":"unauthorized"}', { ...jsonHeaders, status: 401 });
      }) as unknown as typeof fetch,
    });
    await expect(fixed.principals.getNotificationPolicy("principal-1")).rejects.toThrow(ApiError);
    expect(staticCalls).toEqual(["call"]);
  });

  it("keeps an explicit pause across a reconnect ready", async () => {
    const collaboration = new FakeCollaboration();
    const handler = new Handler({ ok: true });
    handler.released.resolve();
    const created = worker({
      taskHandler: handler,
      taskReporter: new Reporter(),
      collaboration: collaboration as unknown as CollaborationPlugin,
    });
    await created.start();
    await created.pause();
    expect(created.state).toBe(WorkerState.PAUSED);

    await collaboration.fire("ready", {});
    expect(created.state).toBe(WorkerState.PAUSED);
    expect(await collaboration.dispatch(task("paused-task"))).toBe(false);
    expect(handler.calls).toBe(0);

    await created.resume();
    expect(created.state).toBe(WorkerState.ONLINE);
    expect(await collaboration.dispatch(task("resumed-task"))).toBe(true);
    await handler.started.promise;
  });

  it("stays paused when an in-flight task finishes", async () => {
    const collaboration = new FakeCollaboration();
    const handler = new Handler({ ok: true });
    const created = worker({
      taskHandler: handler,
      taskReporter: new Reporter(),
      collaboration: collaboration as unknown as CollaborationPlugin,
    });
    await created.start();
    await collaboration.dispatch(task());
    await handler.started.promise;

    await created.pause();
    handler.released.resolve();
    await until(() => created.taskState(task()) === TaskExecutionState.SUCCESS);
    expect(created.state).toBe(WorkerState.PAUSED);
    await collaboration.fire("ready", {});
    expect(created.state).toBe(WorkerState.PAUSED);
    expect(await collaboration.dispatch(task("late-task"))).toBe(false);
  });

  it("refuses late tasks during shutdown and reports a drain timeout without cancelling", async () => {
    const stages: [string, unknown][] = [];
    const collaboration = new FakeCollaboration();
    const created = worker({
      taskHandler: new Handler({ ok: true }),
      taskReporter: new Reporter(),
      collaboration: collaboration as unknown as CollaborationPlugin,
      drainTimeoutMs: 50,
      workerHooks: [{ onError: (stage, error) => void stages.push([stage, error]) }],
    });
    await created.start();

    let stop = false;
    const runtime = (created as unknown as { runtime: WorkerRuntime }).runtime;
    runtime.submit(async () => {
      while (!stop) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    });
    const closing = created.close();
    expect(created.state).toBe(WorkerState.PAUSED);
    expect(await collaboration.dispatch(task("late-task"))).toBe(false);
    await until(() => stages.length > 0);
    expect(stages.map(([stage]) => stage)).toEqual(["drain"]);
    expect(stages[0]?.[1]).toBeInstanceOf(RequestTimeoutError);
    expect(created.healthStatus()["status"]).toBe("stopping");
    stop = true;
    await closing;
  });

  it("closes without a start and reports a ready timeout", async () => {
    const silent = new FakeCollaboration();
    silent.start = async () => {
      silent.isConnected = true;
    };
    const errors: [string, unknown][] = [];
    const created = worker({
      collaboration: silent as unknown as CollaborationPlugin,
      connectTimeoutMs: 50,
      workerHooks: [{ onError: (stage, error) => void errors.push([stage, error]) }],
    });
    await expect(created.start()).rejects.toThrow(
      "Collaboration connection was not ready before timeout",
    );
    expect(errors.map(([stage]) => stage)).toEqual(["start"]);
    await created.close();
    await expect(created.start()).rejects.toThrow(ConfigurationError);
  });

  it("refuses principal REST calls for a tyac- credential", async () => {
    const created = worker({
      auth: WorkerAuth.apiKey("secret").withPrincipalCredential("tyac-abc123"),
    });
    await expect(created.sendNotice({} as never)).rejects.toThrow(
      "Principal-credential (tyac-) auth",
    );
    await expect(created.dispatchTodo({} as never)).rejects.toThrow(/principals\/\*/);
  });

  it("refuses a human account that self-reports as assistant", async () => {
    const persistent = WorkerAuth.persistentToken("persistent", "device", new MemoryStore());
    const collaboration = new FakeCollaboration();
    const created = worker({
      auth: persistent,
      collaborationClientType: "assistant",
      collaboration: collaboration as unknown as CollaborationPlugin,
    });
    await expect(created.start()).rejects.toThrow(/human account and cannot self-report/);
    expect(collaboration.isConnected).toBe(false);
  });

  it("handshakes as assistant when a persistent token is overlaid with a tyac- credential", async () => {
    // Mirrors Java DigitalWorkerPrincipalIdentityTest: the human-account check yields to the
    // principal declaration, so the handshake defaults to assistant without being configured.
    const inits: Record<string, unknown>[] = [];
    const plugin = vi
      .spyOn(await import("../../src/collaboration/client.js"), "CollaborationPlugin")
      .mockImplementation(
        class {
          constructor(_baseUrl: string, init: Record<string, unknown>) {
            inits.push(init);
            return new FakeCollaboration();
          }
        } as never,
      );
    const exchange = (data: Record<string, unknown>) =>
      new Response(JSON.stringify({ code: 0, data }), {
        status: 200,
        headers: jsonHeaders.headers,
      });
    const fetchImpl = (async (url: string | URL) =>
      exchange(
        String(url).includes("/salt")
          ? { value: "salt", ticket: "ticket" }
          : { access_token: "access" },
      )) as unknown as typeof fetch;
    const created = worker({
      auth: WorkerAuth.persistentToken("persistent", "device", new MemoryStore(), {
        fetch: fetchImpl,
      }).withPrincipalCredential("tyac-abc123"),
    });
    await created.start();
    expect(inits).toHaveLength(1);
    expect(inits[0]).toMatchObject({ clientType: "assistant" });
    plugin.mockRestore();
  });
});

describe("ConfiguredIdentityValidator", () => {
  const identity = new WorkerIdentity("worker-1", "Worker");
  const validate = (workerId = "") => new ConfiguredIdentityValidator(workerId).validate(identity);

  it("accepts the configured worker-id and rejects any other identity", () => {
    expect(() => validate("worker-1")).not.toThrow();
    expect(() => validate(" worker-1 ")).not.toThrow();
    expect(() => validate("worker-2")).toThrow(ConfigurationError);
    expect(() => validate("worker-2")).toThrow(/identity\.worker-id/);
  });

  it("allows every identity when no worker-id is configured", () => {
    expect(() => validate()).not.toThrow();
    expect(() => validate("")).not.toThrow();
  });
});

describe("TaskExecutor cancel before start", () => {
  it("never starts the handler for a task cancelled while queued", async () => {
    const handler = new Handler();
    const reporter = new Reporter();
    const executor = new TaskExecutor(handler, reporter);
    const reservation = executor.prepare(task());
    expect(reservation.accepted).toBe(true);
    const running = executor.execute(reservation);
    expect(
      await executor.cancel({ taskId: "task-1", version: 1, cancelRequestId: "cancel-1" }),
    ).toBe(true);
    expect(await running).toBe(TaskExecutionState.CANCELLED);
    expect(reporter.cancelCalls).toBe(1);
    expect(handler.calls).toBe(0);
  });
});
