import { WebSocketServer, type WebSocket as ServerSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import {
  CollaborationPlugin,
  ConfigurationError,
  ResumeRequest,
  ScheduleCancel,
  SchedulePlugin,
  TaskDispatch,
  TransportError,
  WORKER_CAPABILITIES,
  connectionErrorSummary,
} from "../../src/index.js";
import { startServer, type TestServer } from "../support/server.js";

interface Envelope {
  readonly type: string;
  readonly event: string;
  readonly payload: Record<string, unknown>;
}

type Handshake = (
  request: import("node:http").IncomingMessage,
  response: import("node:http").ServerResponse,
) => boolean;

/** A loopback collaboration endpoint that records every client envelope. */
class FakePlatform {
  readonly sockets: ServerSocket[] = [];
  readonly sent: Envelope[] = [];
  readonly auths: (string | undefined)[] = [];
  readonly urls: string[] = [];
  readonly headers: import("node:http").IncomingHttpHeaders[] = [];
  readonly closeCodes: [number, string][] = [];
  private constructor(
    readonly server: TestServer,
    private readonly wss: WebSocketServer,
  ) {}

  static async create(handshake?: Handshake, greet = false): Promise<FakePlatform> {
    const wss = new WebSocketServer({ noServer: true });
    const server = await startServer((request, response) => {
      if (handshake?.(request, response)) {
        return;
      }
      wss.handleUpgrade(request, request.socket, Buffer.alloc(0), (client) =>
        wss.emit("connection", client, request),
      );
    });
    const platform = new FakePlatform(server, wss);
    wss.on("connection", (client, request) => {
      platform.sockets.push(client);
      platform.urls.push(request.url ?? "");
      platform.auths.push(request.headers.authorization);
      platform.headers.push(request.headers);
      client.on("message", (data) => {
        platform.sent.push(JSON.parse(data.toString()) as Envelope);
      });
      if (greet) {
        client.send(
          JSON.stringify({
            type: "collaboration",
            event: "connection.ready",
            payload: { client_id: "client-1", principal_id: "principal-1" },
          }),
        );
      }
      client.on("close", (code, reason) => platform.closeCodes.push([code, reason.toString()]));
    });
    return platform;
  }

  get current(): ServerSocket {
    const socket = this.sockets[this.sockets.length - 1];
    if (!socket) {
      throw new Error("no collaboration socket yet");
    }
    return socket;
  }

  feed(event: string, payload: Record<string, unknown> = {}, socket = this.current): void {
    socket.send(JSON.stringify({ type: "collaboration", event, payload }));
  }

  events(): string[] {
    return this.sent.map((item) => item.event);
  }

  fetches(event: string): Record<string, unknown>[] {
    return this.sent.filter((item) => item.event === event).map((item) => item.payload);
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) {
      socket.terminate();
    }
    await new Promise((resolve) => this.wss.close(() => resolve(undefined)));
    await this.server.close();
  }
}

const plugins: CollaborationPlugin[] = [];
const platforms: FakePlatform[] = [];

afterEach(async () => {
  for (const plugin of plugins.splice(0)) {
    await plugin.close();
  }
  for (const platform of platforms.splice(0)) {
    await platform.close();
  }
});

async function platform(handshake?: Handshake, greet = false): Promise<FakePlatform> {
  const created = await FakePlatform.create(handshake, greet);
  platforms.push(created);
  return created;
}

function plugin(baseUrl: string, init: Record<string, unknown> = {}): CollaborationPlugin {
  const created = new CollaborationPlugin(`${baseUrl}/root`, {
    restPoster: async () => {
      throw new TransportError("REST unavailable in this test");
    },
    apiKey: "token-1",
    clientId: "client-1",
    heartbeatIntervalMs: 10_000,
    inboundSilenceTimeoutMs: 30_000,
    reconnectDelayMs: 10,
    maxReconnectDelayMs: 20,
    ...init,
  });
  plugins.push(created);
  return created;
}

async function started(
  target: FakePlatform,
  init: Record<string, unknown> = {},
): Promise<CollaborationPlugin> {
  const created = plugin(target.server.url, init);
  await created.start();
  await until(() => target.sockets.length >= 1 && created.lastHeartbeatAt !== undefined);
  return created;
}

async function until(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error("condition was not met in time");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Waits long enough for a late envelope to show up before the caller asserts its absence. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 60));

async function ready(target: FakePlatform, init: Record<string, unknown> = {}) {
  const instance = await started(target, init);
  target.feed("connection.ready", { client_id: "client-1" });
  // connection.ready replays the backlog; the tests below only assert their own traffic.
  await until(() => target.fetches("schedule_runs.fetch_recent").length === 1);
  target.sent.length = 0;
  return instance;
}

describe("CollaborationPlugin handshake", () => {
  it("is passive until started", async () => {
    const target = await platform();
    const instance = plugin(target.server.url);

    await settle();
    expect(target.sockets).toHaveLength(0);
    expect(instance.isRunning).toBe(false);
    await instance.close();
  });

  it("waits for connection.ready, replays the session and pulls the backlog without a register frame", async () => {
    const target = await platform();
    const instance = plugin(target.server.url, { credentialHeaders: { "X-Credential": "secret" } });

    expect(await instance.sendSessionUpdate("session-1")).toBe(false);
    await instance.start();
    await until(() => target.sockets.length === 1);
    expect(target.sent).toEqual([]);
    expect(instance.principalId).toBeUndefined();

    target.feed("connection.ready", { client_id: "client-1", principal_id: "principal-1" });
    await until(() => target.sent.length >= 3);

    expect(target.events()).toEqual([
      "session.update",
      "tasks.fetch_recent",
      "schedule_runs.fetch_recent",
    ]);
    expect(target.sent[0]?.payload).toEqual({ session_id: "session-1" });
    expect(target.sent.every((item) => item.type === "collaboration")).toBe(true);
    expect(instance.principalId).toBe("principal-1");
    expect(instance.lastHeartbeatAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*\.\d{3}Z$/);

    const url = new URL(target.urls[0] ?? "", "http://127.0.0.1");
    expect(url.pathname).toBe("/root/api/v1/agents/client/websocket");
    const query = Object.fromEntries(url.searchParams);
    expect(query).not.toHaveProperty("__TOKEN__");
    expect(query).toMatchObject({
      "client-id": "client-1",
      "device-type": "node",
      "connection-role": "collaboration_worker",
      "client-type": "text",
      capabilities: WORKER_CAPABILITIES,
    });
    expect(query["capabilities"]).toContain("agent_loop.resume.v1");
    expect(target.headers[0]?.authorization).toBe("Bearer token-1");
    expect(target.headers[0]?.["x-credential"]).toBe("secret");
  });

  it("puts device-name and instance-id in the handshake only when configured", () => {
    const build = (init: Record<string, unknown>): URL =>
      new URL(
        (
          plugin("https://platform.example.test", init) as unknown as {
            buildWebSocketUrl(): string;
          }
        ).buildWebSocketUrl(),
      );

    const plain = build({}).search;
    expect(plain).not.toContain("device-name=");
    expect(plain).not.toContain("instance-id=");
    expect(build({ deviceName: "my worker" }).searchParams.get("device-name")).toBe("my worker");
    const tunnel = build({ deviceName: "my worker", instanceId: "inst-1" }).search;
    expect(tunnel.indexOf("instance-id=")).toBeLessThan(tunnel.indexOf("device-name=my+worker"));
    expect(tunnel.indexOf("device-name=my+worker")).toBeLessThan(tunnel.indexOf("capabilities="));
    expect(
      build({ role: "primary_cli", instanceId: "inst-1" }).searchParams.get("connection-role"),
    ).toBe("primary_cli");
    expect(() => plugin("https://platform.example.test", { deviceName: "  " })).toThrow(
      /device_name must not be blank/,
    );
  });

  it("rejects incomplete or contradictory configuration", () => {
    const base = { clientId: "client-1" };
    const make = (init: Record<string, unknown>): void => {
      plugin("https://platform.example.test", { ...base, ...init });
    };
    expect(() => plugin("https://platform.example.test", { ...base, apiKey: undefined })).toThrow(
      /api_key or access_token is required/,
    );
    expect(() => make({ clientType: "device" })).toThrow(/Unsupported collaboration client_type/);
    expect(() => make({ role: "agent" })).toThrow(/Unsupported collaboration role/);
    expect(() => make({ clientId: " " })).toThrow(/client_id or device_id is required/);
    expect(() => make({ role: "primary_cli" })).toThrow(/instance_id is required for primary_cli/);
    expect(() => make({ heartbeatIntervalMs: 100, inboundSilenceTimeoutMs: 100 })).toThrow(
      /Inbound silence timeout must be greater than heartbeat interval/,
    );
    expect(() => make({ reconnectDelayMs: 0 })).toThrow(/Collaboration timeouts must be positive/);
    expect(() => make({ maxDispatchVersions: 0 })).toThrow(
      /max_dispatch_versions must be positive/,
    );
    expect(() => make({ base_url: "ftp://x" })).not.toThrow();
    expect(() =>
      (
        plugin("ftp://platform.example.test", base) as unknown as { buildWebSocketUrl(): string }
      ).buildWebSocketUrl(),
    ).toThrow(/base_url must use HTTP\(S\) or WS\(S\)/);
  });

  it("keeps a frame the platform sends together with the handshake", async () => {
    const target = await platform(undefined, true);
    const instance = plugin(target.server.url);

    await instance.start();
    await until(() => instance.isConnected && target.fetches("tasks.fetch_recent").length === 1);

    expect(instance.principalId).toBe("principal-1");
    expect(target.events()).toEqual(["tasks.fetch_recent", "schedule_runs.fetch_recent"]);
  });

  it("records a credential-free summary when the handshake is refused", async () => {
    const target = await platform((_request, response) => {
      response.writeHead(401, { "Content-Type": "text/plain" });
      response.end("refused for token-1");
      return true;
    });
    const instance = plugin(target.server.url, { apiKey: "token-1" });

    await instance.start();
    await until(() => instance.lastConnectionError !== undefined);

    expect(instance.lastConnectionError).toBe("TransportError (HTTP 401)");
    expect(instance.isConnected).toBe(false);
  });

  it("refreshes the credential after a 401 handshake before reconnecting", async () => {
    const target = await platform((request, response) => {
      if (request.headers.authorization === "Bearer token-2") return false;
      response.writeHead(401, { "Content-Type": "text/plain" });
      response.end("refused");
      return true;
    });
    let token = "token-1";
    let refreshes = 0;
    const instance = plugin(target.server.url, {
      apiKey: undefined,
      accessToken: () => token,
      onUnauthorized: async () => {
        refreshes += 1;
        token = "token-2";
      },
    });

    await instance.start();
    await until(() => target.sockets.length >= 1);

    expect(refreshes).toBe(1);
    expect(target.auths).toEqual(["Bearer token-2"]);
  });

  it("keeps retrying a 401 handshake when no refresh hook is configured", async () => {
    const target = await platform((_request, response) => {
      response.writeHead(401, { "Content-Type": "text/plain" });
      response.end("refused");
      return true;
    });
    const instance = plugin(target.server.url, { apiKey: "token-1" });

    await instance.start();
    await until(() => instance.lastConnectionError !== undefined);
    await settle();

    expect(instance.lastConnectionError).toBe("TransportError (HTTP 401)");
    expect(instance.isConnected).toBe(false);
  });

  it("stops reconnecting after a license terminal limit refusal", async () => {
    const target = await platform();
    const instance = await started(target);
    const errors: TransportError[] = [];
    instance.onConnectionError((error) => {
      errors.push(error);
    });

    target.feed("connection.error", {
      error_code: "license_terminal_limit",
      message: "terminal limit reached",
    });
    await until(() => errors.length === 1);

    expect(errors[0]).toMatchObject({
      name: "LicenseTerminalLimitError",
      detail: { error_code: "license_terminal_limit", message: "terminal limit reached" },
    });
    expect(instance.isRunning).toBe(false);
    await instance.close();
    await expect(instance.start()).rejects.toThrow(/closed/);
  });
});

describe("CollaborationPlugin tasks", () => {
  it("acks an accepted dispatch with its version and retries one that was rejected", async () => {
    const target = await platform();
    const accepted: TaskDispatch[] = [];
    let allow = false;
    const instance = await started(target);
    instance.onTaskDispatch(async (task) => {
      accepted.push(task);
      return allow;
    });
    const payload = {
      task_id: "task-1",
      task_kind: "remote_task",
      version: 2,
      source_principal_type: "system",
      command_payload: { flow_id: "flow-1", input_value: "run" },
    };

    target.feed("task.dispatch", payload);
    await until(() => accepted.length === 1);
    expect(target.sent).toEqual([]);

    allow = true;
    target.feed("task.dispatch", payload);
    target.feed("task.dispatch", payload);
    await until(() => target.sent.length === 1);
    expect(accepted).toHaveLength(2);
    expect(target.sent[0]?.event).toBe("task.ack");
    expect(target.sent[0]?.payload).toEqual({ task_id: "task-1", expected_version: 2 });

    target.feed("task.dispatch", { ...payload, version: 3, source_principal_type: "user" });
    await until(() => target.sent.length === 2);
    expect(target.sent[1]?.payload).toEqual({ task_id: "task-1" });
  });

  it("maps the dispatch payload onto typed fields", () => {
    const dispatch = TaskDispatch.fromPayload(
      {
        task_id: "task-1",
        task_kind: "dialogue_subtask",
        version: 4,
        session_id: "parent",
        schedule_id: "schedule-1",
        source_principal_type: "agent",
        command_payload: {
          flow_id: "flow-1",
          child_session_id: "child",
          input: "hello",
          files: [" a.txt ", "", 7],
          target_principal_id: "principal-1",
        },
      },
      "task",
    );

    expect(dispatch).toMatchObject({
      taskId: "task-1",
      taskKind: "dialogue_subtask",
      taskType: "task",
      version: 4,
      flowId: "flow-1",
      inputValue: "hello",
      sessionId: "child",
      childSessionId: "child",
      scheduleId: "schedule-1",
      requestMode: "",
      sourcePrincipalType: "agent",
      sourcePrincipalId: "",
      targetPrincipalId: "principal-1",
      files: ["a.txt"],
    });
    expect(dispatch.payload["task_id"]).toBe("task-1");
    expect(TaskDispatch.fromPayload({ id: "fallback" }, "primary").taskId).toBe("fallback");
    expect(TaskDispatch.fromPayload({}, "task").files).toBeUndefined();
    expect(TaskDispatch.fromPayload({ version: true }, "task").version).toBe(0);
    expect(ScheduleCancel.fromPayload({ run_record_id: "run-1" }).runRecordId).toBe("run-1");
    expect(ResumeRequest.fromPayload({ expires_at: "" }).expiresAt).toBeUndefined();
  });

  it("runs accepted tasks in the background until the plugin closes", async () => {
    const target = await platform();
    const instance = await started(target);
    let aborted: AbortSignal | undefined;
    instance.onTask((_task, signal) => {
      return new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => {
          aborted = signal;
          resolve();
        });
      });
    });

    target.feed("task.dispatch", { task_id: "task-1", version: 1 });
    await until(() => instance.taskCount === 1);
    expect(target.events()).toEqual(["task.ack"]);

    await instance.close();
    expect(aborted?.aborted).toBe(true);
    expect(instance.taskCount).toBe(0);
  });

  it("executes only pending, uncancelled tasks from the reconnect backlog", async () => {
    const target = await platform();
    const accepted: string[] = [];
    const snapshots: string[] = [];
    const instance = await started(target);
    instance.onTaskDispatch((task) => {
      accepted.push(task.taskId);
      return true;
    });
    instance.onTaskSnapshot((task) => {
      snapshots.push(String(task["task_id"]));
    });

    target.feed("connection.ready", { client_id: "client-1" });
    await until(() => target.sent.length === 2);
    expect(target.sent.map((item) => [item.event, item.payload])).toEqual([
      ["tasks.fetch_recent", { limit: 20, offset: 0 }],
      ["schedule_runs.fetch_recent", { limit: 20, offset: 0 }],
    ]);

    target.feed("tasks.recent", {
      offset: 0,
      limit: 20,
      total: 3,
      tasks: [
        { task_id: "pending", status: "pending", version: 1 },
        { task_id: "running", status: "running", version: 1 },
        {
          task_id: "cancelled",
          status: "pending",
          cancel_requested_at: "2026-11-14T00:00:00Z",
        },
      ],
    });
    await until(() => accepted.length === 1 && snapshots.length === 3);
    // offset + size reached total, so only the dispatch ack follows.
    await settle();
    expect(accepted).toEqual(["pending"]);
    expect(snapshots).toEqual(["pending", "running", "cancelled"]);
    expect(target.events()).toEqual([
      "tasks.fetch_recent",
      "schedule_runs.fetch_recent",
      "task.ack",
    ]);
  });

  it("pages the backlog by offset and stops on a complete, short, empty or endless reply", async () => {
    const target = await platform();
    await ready(target);
    const fetches = (): Record<string, unknown>[] => target.fetches("tasks.fetch_recent");
    const page = (offset: number, size: number, extra: Record<string, unknown> = {}): void => {
      const tasks = Array.from({ length: size }, (_, index) => ({
        task_id: `t${offset}-${index}`,
      }));
      target.feed("tasks.recent", { offset, limit: 20, tasks, ...extra });
    };

    page(0, 20, { total: 50 });
    await until(() => fetches().length === 1);
    expect(fetches()[0]).toEqual({ limit: 20, offset: 20 });
    page(20, 20, { total: 50 });
    await until(() => fetches().length === 2);
    page(40, 10, { total: 50 });
    await settle();
    expect(fetches()).toHaveLength(2);

    // Without total: a full page means more, a short page means the end.
    page(0, 20);
    await until(() => fetches().length === 3);
    page(20, 5);
    await settle();
    expect(fetches()).toHaveLength(3);

    // An empty page stops even when total claims there is more.
    page(0, 0, { total: 99 });
    await settle();
    expect(fetches()).toHaveLength(3);

    // A backend that always reports more is cut off after the page-round cap:
    // five replies were already counted, so 44 more pages fit under the cap of 50.
    for (let round = 0; round < 45; round += 1) {
      if (round < 44) {
        await until(() => target.sent.length >= round + 3);
      }
      page(0, 20, { total: 1_000_000_000 });
    }
    await until(() => fetches().length === 47);
    await settle();
    expect(fetches()).toHaveLength(47);
  });

  it("delivers a schedule cancel by run record and drops redelivered cancel requests", async () => {
    const target = await platform();
    const cancels: ScheduleCancel[] = [];
    const instance = await started(target);
    instance.onScheduleCancel((cancel) => {
      cancels.push(cancel);
    });

    target.feed("connection.ready", { client_id: "client-1" });
    await until(() => target.sent.length === 2);
    const cancel = {
      schedule_id: "schedule-1",
      run_record_id: "run-1",
      cancel_request_id: "cancel-1",
      cancel_requested_at: "2026-12-11T00:00:00Z",
    };

    target.feed("schedule_task.cancel", cancel);
    target.feed("schedule_task.cancel", { schedule_id: "schedule-2" });
    await until(() => cancels.length === 1);
    expect(cancels[0]).toMatchObject({
      scheduleId: "schedule-1",
      runRecordId: "run-1",
      cancelRequestId: "cancel-1",
      cancelRequestedAt: "2026-12-11T00:00:00Z",
    });

    target.feed("schedule_runs.recent", {
      offset: 0,
      limit: 20,
      total: 4,
      runs: [
        cancel,
        // A run without a cancel is not part of the cancel backlog.
        { schedule_id: "schedule-3", run_record_id: "run-3" },
        { schedule_id: "schedule-4", run_record_id: "run-4", cancel_request_id: "cancel-2" },
      ],
    });
    // A live push is not claimed by the redelivery set.
    await until(() => cancels.length === 3 && target.sent.length === 3);
    expect(target.sent[2]).toEqual({
      type: "collaboration",
      event: "schedule_runs.fetch_recent",
      payload: { limit: 20, offset: 3 },
    });

    // The next page repeats cancel-1.
    target.feed("schedule_runs.recent", { offset: 3, limit: 20, total: 4, runs: [cancel] });
    await settle();
    expect(cancels.map((item) => item.cancelRequestId)).toEqual([
      "cancel-1",
      "cancel-1",
      "cancel-2",
    ]);
    expect(target.sent).toHaveLength(3);
  });

  it("repeats run_record_id as task_id on every schedule envelope", async () => {
    const target = await platform();
    const instance = await started(target);
    const envelope = {
      schedule_id: "schedule-1",
      run_record_id: "run-1",
      task_type: "schedule",
      task_id: "run-1",
    };

    expect(await instance.sendScheduleAck("schedule-1", "run-1")).toBe(true);
    expect(await instance.sendScheduleStatus("schedule-1", "run-1", "running")).toBe(true);
    expect(
      await instance.sendScheduleStatus("schedule-1", "run-1", "timeout", { durationMs: 1_500 }),
    ).toBe(true);
    // A non-positive duration and an empty cancel id stay off the wire.
    expect(
      await instance.sendScheduleStatus("schedule-1", "run-1", "running", { durationMs: 0 }),
    ).toBe(true);
    expect(await instance.sendScheduleResult("schedule-1", "run-1", { text: "done" })).toBe(true);
    expect(await instance.sendScheduleError("schedule-1", "run-1", "boom __TOKEN__=leaked")).toBe(
      true,
    );
    expect(
      await instance.sendScheduleStatus("schedule-1", "run-1", "cancelled", {
        cancelRequestId: "cancel-1",
      }),
    ).toBe(true);
    await until(() => target.sent.length === 7);

    const sent = target.sent.map((item) => [item.event, item.payload] as const);
    expect(sent.map(([event]) => event)).toEqual([
      "task.ack",
      "task.status",
      "task.status",
      "task.status",
      "task.result",
      "task.error",
      "task.status",
    ]);
    for (const [, payload] of sent) {
      expect(payload).toMatchObject(envelope);
    }
    expect(sent[1]?.[1]).toEqual({ ...envelope, status: "running" });
    expect(sent[2]?.[1]).toEqual({ ...envelope, status: "timeout", duration_ms: 1500 });
    expect(sent[3]?.[1]).toEqual({ ...envelope, status: "running" });
    expect(sent[4]?.[1]).toEqual({ ...envelope, result: { text: "done" } });
    expect(JSON.stringify(sent[5]?.[1])).not.toContain("leaked");
    expect(sent[6]?.[1]).toEqual({
      ...envelope,
      status: "cancelled",
      cancel_request_id: "cancel-1",
    });
  });

  it("handles schedule dispatch, release push, cancel, ping and a kick", async () => {
    const target = await platform();
    const tasks: TaskDispatch[] = [];
    const cancels: string[] = [];
    const releases: string[] = [];
    const reasons: string[] = [];
    const instance = await started(target);
    instance.onTaskDispatch((task) => {
      tasks.push(task);
      return true;
    });
    instance.onTaskCancel((cancel) => {
      cancels.push(cancel.taskId);
    });
    instance.onRelease((release) => {
      releases.push(release.version);
    });
    instance.onKicked((reason) => {
      reasons.push(reason);
    });

    const schedule = { schedule_id: "schedule-1", run_record_id: "run-1" };
    target.feed("schedule_task.dispatch", schedule);
    target.feed("schedule_task.dispatch", schedule);
    target.feed("primary_task.dispatch", { task_id: "primary-1" });
    target.feed("connection.ping");
    target.feed("release.push", { version: "v2" });
    target.feed("task.cancel", { task_id: "task-1" });
    target.feed("connection.kicked", { reason: "replaced" });
    await until(() => reasons.length === 1 && target.sent.length === 2);

    // A schedule dispatch carries no task_id; run_record_id is its anchor.
    // The same run record is dispatched once per connection.
    // A primary dispatch is only submitted: the primary CLI owns its acknowledgement.
    expect(tasks.map((task) => [task.taskId, task.taskType, task.runRecordId])).toEqual([
      ["", "schedule", "run-1"],
      ["primary-1", "primary", ""],
    ]);
    expect(target.sent.map((item) => [item.event, item.payload])).toEqual([
      ["task.ack", { ...schedule, task_type: "schedule", task_id: "run-1" }],
      ["connection.pong", {}],
    ]);
    expect(releases).toEqual(["v2"]);
    expect(cancels).toEqual(["task-1"]);
    expect(instance.isRunning).toBe(false);
    expect(instance.isConnected).toBe(false);
    // The kicked link is released without waiting for the platform to drop it.
    await until(() => target.closeCodes.length === 1);
    expect(target.closeCodes[0]).toEqual([1005, ""]);
  });

  it("sends task.status with its payload and version, or rejects when no socket exists", async () => {
    const target = await platform();
    const instance = await ready(target);

    expect(
      await instance.sendTaskStatus("task-1", "cancelled", 9, { cancel_request_id: "cancel-1" }),
    ).toBe(true);
    await until(() => target.sent.length === 1);
    expect(target.sent.at(-1)).toEqual({
      type: "collaboration",
      event: "task.status",
      payload: {
        task_id: "task-1",
        status: "cancelled",
        status_payload: { cancel_request_id: "cancel-1" },
        expected_version: 9,
      },
    });

    const idle = plugin(target.server.url);
    await expect(
      idle.sendTaskStatus("task-1", "cancelled", undefined, { cancel_request_id: "c" }),
    ).rejects.toThrow(/undeliverable/);
    expect(await idle.sendTaskAck("task-1")).toBe(false);
  });

  it("sends primary_cli envelopes under their own type", async () => {
    const target = await platform();
    const instance = await started(target, { role: "primary_cli", instanceId: "inst-1" });

    expect(await instance.sendTaskAck("task-1")).toBe(true);
    await until(() => target.sent.length === 1);
    expect(target.sent[0]?.type).toBe("primary_cli");
    expect(new URL(target.urls[0] ?? "", "http://x").searchParams.has("capabilities")).toBe(false);
  });
});

describe("CollaborationPlugin connection lifecycle", () => {
  it("reads a fresh token on every reconnect and aborts running tasks on close", async () => {
    const target = await platform();
    const tokens = ["token-1", "token-2"];
    const instance = plugin(target.server.url, {
      apiKey: undefined,
      accessToken: () => tokens.shift() ?? "token-3",
    });
    instance.onTask(
      (_task, signal) =>
        new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        }),
    );
    await instance.start();
    await until(() => target.sockets.length === 1);

    target.feed("task.dispatch", { task_id: "task-1", version: 1 });
    await until(() => instance.taskCount === 1);
    target.current.close();
    await until(() => target.sockets.length === 2);

    expect(target.auths).toEqual(["Bearer token-1", "Bearer token-2"]);
    expect(target.urls.every((url) => !url.includes("__TOKEN__"))).toBe(true);
    await instance.close();
    expect(instance.taskCount).toBe(0);
  });

  it("pings on the heartbeat interval and closes a silent link with 1012", async () => {
    const target = await platform();
    const instance = await started(target, {
      heartbeatIntervalMs: 10,
      inboundSilenceTimeoutMs: 60,
    });

    target.feed("connection.ready");
    await until(() => target.events().includes("connection.ping"));
    await until(() => target.closeCodes.length === 1, 4_000);
    expect(target.closeCodes[0]).toEqual([1012, "inbound silence"]);
    expect(instance.isConnected).toBe(false);

    // The dropped link is re-established and the backlog is pulled again.
    await until(() => target.sockets.length === 2);
    target.feed("connection.ready");
    await until(() => instance.isConnected);
    expect(target.fetches("tasks.fetch_recent")).toHaveLength(2);
  });

  it("fires connection-lost once per established link", async () => {
    const target = await platform();
    let lost = 0;
    const instance = await started(target);
    instance.onConnectionLost(() => {
      lost += 1;
    });

    // The socket ends before connection.ready: never connected, no lost event.
    target.sockets[0]?.close();
    await until(() => target.sockets.length === 2);
    expect(lost).toBe(0);

    target.feed("connection.ready", {}, target.sockets[1]!);
    await until(() => instance.isConnected);
    target.sockets[1]?.close();
    await until(() => lost === 1);
    // The reconnect wait must not fire additional lost events.
    await settle();
    expect(lost).toBe(1);
  });

  it("keeps reconnecting when the connection-lost observer throws", async () => {
    const target = await platform();
    let lost = 0;
    const instance = await started(target, {
      heartbeatIntervalMs: 10,
      inboundSilenceTimeoutMs: 60,
    });
    instance.onConnectionLost(() => {
      lost += 1;
      throw new Error("observer exploded");
    });

    target.feed("connection.ready");
    await until(() => instance.isConnected);
    await until(() => lost >= 1);
    expect(instance.isRunning).toBe(true);
  });

  it("does not reconnect once closed", async () => {
    const target = await platform();
    const instance = await started(target);

    await instance.close();
    await instance.close();
    await settle();
    expect(target.sockets).toHaveLength(1);
    expect(instance.isRunning).toBe(false);
  });

  it("backs off between half the ceiling and the ceiling", () => {
    const instance = plugin("https://platform.example.test", {
      reconnectDelayMs: 1_000,
      maxReconnectDelayMs: 60_000,
    });
    for (const [attempt, ceiling] of [
      [0, 1_000],
      [1, 2_000],
      [2, 4_000],
      [4, 16_000],
      [9, 16_000],
      [-3, 1_000],
    ] as const) {
      const delay = instance.reconnectDelay(attempt);
      expect(delay, String(attempt)).toBeGreaterThanOrEqual(ceiling / 2);
      expect(delay, String(attempt)).toBeLessThanOrEqual(ceiling);
    }
  });

  it("ignores malformed frames without dropping the link", async () => {
    const target = await platform();
    const instance = await ready(target);

    target.current.send("not json");
    target.current.send(JSON.stringify({ event: "connection.ping" }));
    target.current.send(JSON.stringify({ event: "connection.ping", payload: [] }));
    target.current.send(JSON.stringify([1, 2]));
    target.feed("connection.ping");
    await until(() => target.events().filter((event) => event === "connection.pong").length === 1);

    await settle();
    expect(instance.isConnected).toBe(true);
    expect(target.fetches("connection.pong")).toHaveLength(1);
  });
});

describe("CollaborationPlugin notifications", () => {
  const notification = {
    notification_id: "n-1",
    delivery_id: "d-1",
    intent: "notice",
    title: "审批提醒",
    delivery: { status: "pending", ack_at: null, read_at: null },
  };

  it("acknowledges every delivery, including duplicates and ones without an id", async () => {
    const target = await platform();
    const instance = await ready(target);
    const received: Record<string, unknown>[] = [];
    instance.onNotification((payload) => {
      received.push(payload);
    });

    target.feed("notification.deliver", notification);
    target.feed("notification.deliver", notification);
    await until(() => target.sent.length === 2);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ notification_id: "n-1", title: "审批提醒" });
    expect(target.sent).toEqual([
      { type: "collaboration", event: "notification.ack", payload: { delivery_id: "d-1" } },
      { type: "collaboration", event: "notification.ack", payload: { delivery_id: "d-1" } },
    ]);

    target.feed("notification.deliver", { notification_id: "n-2" });
    await settle();
    expect(target.sent).toHaveLength(2);
    expect(received).toHaveLength(1);
  });

  it("acknowledges only unacked entries of a recent page and chains the cursor", async () => {
    const target = await platform();
    const instance = await ready(target);
    const received: Record<string, unknown>[] = [];
    instance.onNotification((payload) => {
      received.push(payload);
    });

    expect(await instance.fetchRecentNotifications(50)).toBe(true);
    await until(() => target.sent.length === 1);
    expect(target.sent.at(-1)).toEqual({
      type: "collaboration",
      event: "notification.fetch_recent",
      payload: { limit: 50, unread_only: true, unacked_only: true },
    });
    target.feed("notification.recent", {
      notifications: [
        { notification_id: "n-1", delivery_id: "d-1", delivery: { ack_at: null } },
        {
          notification_id: "n-2",
          delivery_id: "d-2",
          delivery: { ack_at: "2026-11-21T10:00:00+00:00" },
        },
        { notification_id: "n-3", delivery_id: "d-3" },
        { notification_id: "n-4" },
        "not-an-object",
      ],
      next_cursor: "cursor-2",
    });
    await until(() => received.length === 3 && target.sent.length >= 4);
    expect(target.sent.slice(1, 3).map((item) => item.payload["delivery_id"])).toEqual([
      "d-1",
      "d-3",
    ]);
    // Pages arrive oldest-first, so the reply is chained along next_cursor.
    expect(target.sent[3]?.payload).toEqual({
      limit: 50,
      unread_only: true,
      unacked_only: true,
      cursor: "cursor-2",
    });

    target.sent.length = 0;
    target.feed("notification.recent", { notifications: [], next_cursor: "cursor-3" });
    await until(() => target.sent.length === 1);
    expect(target.sent[0]?.payload["cursor"]).toBe("cursor-3");

    // A cursor that does not advance stops the chain.
    target.sent.length = 0;
    target.feed("notification.recent", { notifications: [], next_cursor: "cursor-3" });
    await settle();
    expect(target.sent).toEqual([]);

    // A delivery already handled on a recent page is not handed over twice.
    target.sent.length = 0;
    target.feed("notification.deliver", { notification_id: "n-1", delivery_id: "d-1" });
    await until(() => target.sent.length === 1);
    expect(received).toHaveLength(3);
    expect(target.sent[0]).toEqual({
      type: "collaboration",
      event: "notification.ack",
      payload: { delivery_id: "d-1" },
    });
  });

  it("caps the replay per request", async () => {
    const target = await platform();
    const instance = await ready(target);

    expect(await instance.fetchRecentNotifications(50)).toBe(true);
    for (let index = 0; index < 30; index += 1) {
      if (index < 19) {
        await until(() => target.sent.length === index + 1);
      }
      target.feed("notification.recent", { notifications: [], next_cursor: `c${index}` });
    }
    await settle();

    const fetches = target.fetches("notification.fetch_recent");
    expect(fetches).toHaveLength(20);
    expect(fetches.at(-1)?.["cursor"]).toBe("c18");
  });

  it("acknowledges a delivery whose handler failed and does not retry it", async () => {
    const target = await platform();
    let calls = 0;
    const instance = await ready(target);
    instance.onNotification(() => {
      calls += 1;
      throw new Error("notification bootstrap failed");
    });

    target.feed("notification.deliver", { delivery_id: "d-1" });
    target.feed("notification.deliver", { delivery_id: "d-1" });
    await until(() => target.sent.length === 2);
    expect(calls).toBe(1);
    expect(target.events()).toEqual(["notification.ack", "notification.ack"]);
  });

  it("uses the backend fields for read marks and recent fetches", async () => {
    const target = await platform();
    const instance = await ready(target);

    expect(await instance.markNotificationRead("d-1")).toBe(true);
    await until(() => target.sent.length === 1);
    expect(target.sent.at(-1)).toEqual({
      type: "collaboration",
      event: "notification.read",
      payload: { delivery_id: "d-1" },
    });
    await expect(instance.markNotificationRead(" ")).rejects.toThrow(/delivery_id is required/);

    expect(await instance.fetchRecentNotifications(50, "d-2")).toBe(true);
    await until(() => target.sent.length === 2);
    expect(target.sent.at(-1)?.payload).toEqual({
      limit: 50,
      unread_only: true,
      unacked_only: true,
      cursor: "d-2",
    });
    expect(await instance.fetchRecentNotifications(100)).toBe(true);
    await until(() => target.sent.length === 3);
    expect(target.sent.at(-1)?.payload).toEqual({
      limit: 100,
      unread_only: true,
      unacked_only: true,
    });
    expect(await instance.fetchRecentNotifications(10, "  ")).toBe(true);
    await until(() => target.sent.length === 4);
    expect(target.sent.at(-1)?.payload).toEqual({
      limit: 10,
      unread_only: true,
      unacked_only: true,
    });
    await expect(instance.fetchRecentNotifications(0)).rejects.toThrow(/1\.\.100/);
    await expect(instance.fetchRecentNotifications(101)).rejects.toThrow(/1\.\.100/);
  });

  it("forgets the eldest delivery ids once the dedup set is full", async () => {
    const target = await platform();
    const instance = await ready(target);
    const received: string[] = [];
    instance.onNotification((payload) => {
      received.push(String(payload["delivery_id"]));
    });

    for (let index = 0; index < 1_001; index += 1) {
      target.feed("notification.deliver", { delivery_id: `d-${index}` });
    }
    await until(() => received.length === 1_001);
    // d-0 was evicted and is delivered again; d-1000 is still remembered.
    target.feed("notification.deliver", { delivery_id: "d-0" });
    await until(() => received.length === 1_002);
    target.feed("notification.deliver", { delivery_id: "d-1000" });
    await settle();
    expect(received).toHaveLength(1_002);
  });

  it("ignores CLI tunnel events, unknown events and read-sync frames", async () => {
    const target = await platform();
    const records: [string, string][] = [];
    const instance = await started(target, {
      logger: {
        debug: (message: string, context?: unknown) =>
          records.push(["debug", `${message} ${JSON.stringify(context)}`]),
        info: (message: string, context?: unknown) =>
          records.push(["info", `${message} ${JSON.stringify(context)}`]),
        warn: (message: string, context?: unknown) =>
          records.push(["warn", `${message} ${JSON.stringify(context)}`]),
        error: (message: string, context?: unknown) =>
          records.push(["error", `${message} ${JSON.stringify(context)}`]),
      },
    });
    const received: unknown[] = [];
    instance.onNotification((payload) => {
      received.push(payload);
    });

    for (const event of [
      "agent_loop.persistence_activate",
      "agent_loop.persistence_active",
      "agent_loop.event",
      "totally.unknown",
    ]) {
      target.feed(event, { x: 1 });
    }
    target.feed("notification.read_sync", { notification_id: "n-1" });
    target.feed("notification.read_sync", { notification_id: "n-1" });
    await until(() => records.filter(([level]) => level === "info").length === 1);
    await until(() => records.filter(([, message]) => message.includes("read_sync")).length >= 2);
    await settle();

    expect(target.sent).toEqual([]);
    expect(received).toEqual([]);
    expect(
      records.filter(([, message]) => message.includes("Ignoring notification.read_sync")),
    ).toHaveLength(2);
    expect(records.find(([level]) => level === "info")?.[1]).toContain(
      "do not implement multi-terminal read-sync consumption",
    );
    expect(records.map(([, message]) => message)).not.toContain("CLI-tunnel");
    expect(records.some(([level]) => level === "debug")).toBe(true);
    expect(records.filter(([level]) => level === "warn")).toEqual([]);
    expect(records.filter(([, message]) => message.includes('"x"'))).toEqual([]);
  });
});

describe("CollaborationPlugin resume requests", () => {
  const resume = {
    notification_id: "checkpoint-1:4",
    checkpoint_id: "checkpoint-1",
    checkpoint_version: 4,
    session_id: "session-1",
    run_id: "run-1",
    flow_id: "flow-1",
    resume_stage: "tool_results",
    reason: "tool_results_ready",
    expires_at: "2099-01-01T00:00:00+00:00",
  };

  it("delivers typed fields once per receipt and again after an unacknowledged attempt", async () => {
    const target = await platform();
    const instance = await ready(target);
    const received: ResumeRequest[] = [];
    instance.onResumeRequested((request) => {
      received.push(request);
    });

    target.feed("agent_loop.resume_requested", resume);
    target.feed("agent_loop.resume_requested", resume);
    // The handler never acks, so the receipt claim is released and redelivery reaches it again.
    await until(() => received.length === 2);
    await settle();
    expect(received).toHaveLength(2);
    expect(received[0]).toMatchObject({
      notificationId: "checkpoint-1:4",
      checkpointId: "checkpoint-1",
      checkpointVersion: 4,
      sessionId: "session-1",
      runId: "run-1",
      flowId: "flow-1",
      resumeStage: "tool_results",
      reason: "tool_results_ready",
      expiresAt: "2099-01-01T00:00:00+00:00",
    });
    expect(received[0]?.payload).toEqual(resume);
    expect(target.sent).toEqual([]);

    expect(
      await instance.sendResumeNotificationAck("checkpoint-1:4", "checkpoint-1", 4, "accepted"),
    ).toBe(true);
    await until(() => target.sent.length === 1);
    expect(target.sent.at(-1)).toEqual({
      type: "collaboration",
      event: "agent_loop.resume_notification_ack",
      payload: {
        notification_id: "checkpoint-1:4",
        checkpoint_id: "checkpoint-1",
        checkpoint_version: 4,
        result: "accepted",
      },
    });

    // Once the ack settled, the same notification id is suppressed.
    target.feed("agent_loop.resume_requested", resume);
    await settle();
    expect(received).toHaveLength(2);
    expect(target.sent).toHaveLength(1);
  });

  it("acknowledges an unsupported resume request", async () => {
    const target = await platform();
    await ready(target);

    target.feed("agent_loop.resume_requested", {
      notification_id: "n-1",
      checkpoint_id: "checkpoint-1",
      checkpoint_version: 2,
    });
    await until(() => target.sent.length === 1);
    expect(target.sent[0]?.event).toBe("agent_loop.resume_notification_ack");
    expect(target.sent[0]?.payload["result"]).toBe("ignored_unsupported");
  });

  it("acks expired and stale requests and drops invalid ones", async () => {
    const target = await platform();
    const instance = await ready(target);
    const received: ResumeRequest[] = [];
    instance.onResumeRequested((request) => {
      received.push(request);
    });

    target.feed("agent_loop.resume_requested", {
      notification_id: "n-expired",
      checkpoint_id: "checkpoint-1",
      checkpoint_version: 2,
      expires_at: "2000-01-01T00:00:00+00:00",
    });
    target.feed("agent_loop.checkpoint_state", {
      checkpoint_id: "checkpoint-2",
      checkpoint_version: 8,
    });
    target.feed("agent_loop.resume_requested", {
      notification_id: "n-stale",
      checkpoint_id: "checkpoint-2",
      checkpoint_version: 7,
    });
    target.feed("agent_loop.resume_requested", {
      notification_id: "n-equal",
      checkpoint_id: "checkpoint-2",
      checkpoint_version: 8,
    });
    target.feed("agent_loop.resume_requested", {
      notification_id: "n-bad-date",
      checkpoint_id: "checkpoint-9",
      checkpoint_version: 1,
      expires_at: "not-a-date",
    });
    target.feed("agent_loop.resume_requested", {
      notification_id: "n-invalid",
      checkpoint_id: "checkpoint-3",
    });
    target.feed("agent_loop.resume_requested", {
      notification_id: "n-invalid-2",
      checkpoint_id: "checkpoint-3",
      checkpoint_version: 0,
    });
    target.feed("agent_loop.resume_requested", {
      notification_id: " ",
      checkpoint_id: "checkpoint-3",
      checkpoint_version: 1,
    });
    await until(() => received.length >= 2);
    await settle();

    expect(received.map((request) => request.notificationId)).toEqual(["n-equal", "n-bad-date"]);
    expect(
      target.sent
        .filter((item) => item.event === "agent_loop.resume_notification_ack")
        .map((item) => [item.payload["notification_id"], item.payload["result"]]),
    ).toEqual([
      ["n-expired", "ignored_expired"],
      ["n-stale", "ignored_stale"],
    ]);
  });

  it("lets the platform redeliver after the handler failed", async () => {
    const target = await platform();
    let attempts = 0;
    const instance = await ready(target);
    const received: ResumeRequest[] = [];
    instance.onResumeRequested((request) => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("resume bootstrap failed");
      }
      received.push(request);
    });
    const payload = {
      notification_id: "n-redeliver",
      checkpoint_id: "checkpoint-1",
      checkpoint_version: 3,
      session_id: "session-1",
    };

    target.feed("agent_loop.resume_requested", payload);
    target.feed("agent_loop.resume_requested", payload);
    await until(() => received.length === 1);
    expect(attempts).toBe(2);
    expect(target.sent).toEqual([]);
  });

  it("prefers REST for the acknowledgement and sends no frame when it settles", async () => {
    const target = await platform();
    const posted: [string, Record<string, unknown>][] = [];
    const instance = await ready(target, {
      restPoster: async (path: string, body: Record<string, unknown>) => {
        posted.push([path, body]);
        return { acknowledged: true };
      },
    });
    const received: ResumeRequest[] = [];
    instance.onResumeRequested(async (request) => {
      received.push(request);
      await instance.sendResumeNotificationAck(
        request.notificationId,
        request.checkpointId,
        request.checkpointVersion,
        "accepted",
      );
    });
    const payload = {
      notification_id: "checkpoint/1:4",
      checkpoint_id: "checkpoint/1",
      checkpoint_version: 4,
      session_id: "session-1",
    };

    target.feed("agent_loop.resume_requested", payload);
    await until(() => received.length === 1 && posted.length === 1);
    target.feed("agent_loop.resume_requested", payload);
    await settle();

    expect(posted).toEqual([
      [
        "/api/v1/run/checkpoints/checkpoint%2F1/resume-notification-ack",
        { notification_id: "checkpoint/1:4", checkpoint_version: 4, client_id: "client-1" },
      ],
    ]);
    expect(received).toHaveLength(1);
    expect(target.sent).toEqual([]);
  });

  it("releases the receipt claim when neither channel settles", async () => {
    const instance = plugin("https://platform.example.test");
    const received: ResumeRequest[] = [];
    instance.onResumeRequested((request) => {
      received.push(request);
    });
    const payload = {
      notification_id: "checkpoint-1:4",
      checkpoint_id: "checkpoint-1",
      checkpoint_version: 4,
    };

    expect(await instance.sendResumeNotificationAck("checkpoint-1:4", "checkpoint-1", 4)).toBe(
      false,
    );
    const internal = instance as unknown as {
      resumeRequested(p: Record<string, unknown>): Promise<void>;
    };
    await internal.resumeRequested(payload);
    await internal.resumeRequested(payload);
    expect(received).toHaveLength(2);
  });

  it("keeps the highest checkpoint version and passes origin events through", async () => {
    const target = await platform();
    const instance = await ready(target);
    const states: Record<string, unknown>[] = [];
    const origins: Record<string, unknown>[] = [];
    const received: ResumeRequest[] = [];
    instance.onCheckpointState((payload) => {
      states.push(payload);
    });
    instance.onOriginAvailable((payload) => {
      origins.push(payload);
    });
    instance.onResumeRequested((request) => {
      received.push(request);
    });

    target.feed("agent_loop.checkpoint_state", { checkpoint_id: "c-1", checkpoint_version: 5 });
    target.feed("agent_loop.checkpoint_state", { checkpoint_id: "c-1", checkpoint_version: 3 });
    target.feed("agent_loop.checkpoint_state", { checkpoint_id: "c-1", checkpoint_version: 9 });
    target.feed("agent_loop.checkpoint_state", { checkpoint_id: "", checkpoint_version: 5 });
    target.feed("agent_loop.origin_available", { session_id: "session-1" });
    await until(() => states.length === 4 && origins.length === 1);
    expect(origins[0]).toEqual({ session_id: "session-1" });

    target.feed("agent_loop.resume_requested", {
      notification_id: "n-1",
      checkpoint_id: "c-1",
      checkpoint_version: 8,
    });
    await until(() => target.sent.length === 1);
    expect(target.sent[0]?.payload["result"]).toBe("ignored_stale");
    expect(received).toEqual([]);
  });

  it("requires both ids for an acknowledgement and omits a blank result", async () => {
    const target = await platform();
    const instance = await ready(target);

    await expect(instance.sendResumeNotificationAck(" ", "c-1", 1)).rejects.toThrow(
      /notification_id and checkpoint_id are required/,
    );
    await expect(instance.sendResumeNotificationAck("n-1", " ", 1)).rejects.toThrow(
      /notification_id and checkpoint_id are required/,
    );
    expect(await instance.sendResumeNotificationAck("n-1", "c-1", 2)).toBe(true);
    await until(() => target.sent.length === 1);
    expect(target.sent.at(-1)?.payload).toEqual({
      notification_id: "n-1",
      checkpoint_id: "c-1",
      checkpoint_version: 2,
    });
    expect(await instance.sendResumeNotificationAck("n-1", "c-1", 2, "  ")).toBe(true);
    await until(() => target.sent.length === 2);
    expect(target.sent.at(-1)?.payload).not.toHaveProperty("result");
  });
});

describe("connectionErrorSummary", () => {
  it.each([
    [new Error("Unexpected HTTP response status code 401"), "Error (HTTP 401)"],
    [new TypeError("connection reset"), "TypeError"],
    [new Error("handshake failed: timeout"), "Error"],
    [new Error("HTTP/ 503"), "Error (HTTP 503)"],
    [
      new Error("wrapper", { cause: new RangeError("server rejected WebSocket connection") }),
      "Error",
    ],
    ["a string with HTTP 500", "string"],
  ])("summarises %j as %s", (error, expected) => {
    expect(connectionErrorSummary(error)).toBe(expected);
  });

  it("reads a status attribute of the error or its cause and nothing else", () => {
    const error = Object.assign(new Error("secret-key must not appear"), { status: 403 });
    expect(connectionErrorSummary(error)).toBe("Error (HTTP 403)");
    const wrapped = new Error("secret-key", {
      cause: Object.assign(new Error("secret-key"), { statusCode: 502 }),
    });
    expect(connectionErrorSummary(wrapped)).toBe("Error (HTTP 502)");
  });
});

describe("SchedulePlugin", () => {
  it("reports the outcome of one-shot tasks and stops recurring ones", async () => {
    const results: [string, unknown][] = [];
    const errors: [string, string][] = [];
    const collaboration = {
      sendTaskResult: async (taskId: string, result: unknown): Promise<boolean> => {
        results.push([taskId, result]);
        return true;
      },
      sendTaskError: async (taskId: string, error: string): Promise<boolean> => {
        errors.push([taskId, error]);
        return true;
      },
    } as unknown as CollaborationPlugin;
    const schedules = new SchedulePlugin(collaboration);
    let started = 0;

    schedules.scheduleOnce("once", () => undefined, { delayMs: 0 });
    await until(() => results.length === 1);
    expect(results).toEqual([["once", "completed"]]);
    expect(schedules.taskCount).toBe(0);

    schedules.scheduleOnce(
      "failure",
      () => {
        throw new ValueError("bad schedule");
      },
      { delayMs: 0 },
    );
    await until(() => errors.length === 1);
    expect(errors).toEqual([["failure", "bad schedule"]]);

    schedules.schedule(
      "periodic",
      () => {
        started += 1;
      },
      { initialDelayMs: 0, periodMs: 5 },
    );
    await until(() => started >= 1);
    expect(schedules.taskCount).toBe(1);
    expect(schedules.cancel("periodic")).toBe(true);
    expect(schedules.cancel("periodic")).toBe(false);
    const stopped = started;

    schedules.schedule(
      "recurring-failure",
      () => {
        throw new Error("boom __TOKEN__=leaked");
      },
      { initialDelayMs: 0, periodMs: 5 },
    );
    await until(() => errors.length === 2);
    expect(errors[1]?.[0]).toBe("recurring-failure");
    expect(errors[1]?.[1]).not.toContain("leaked");

    await schedules.close();
    await schedules.close();
    expect(schedules.taskCount).toBe(0);
    await settle();
    expect(started).toBe(stopped);
  });

  it("replaces a task id, aborts a running callback and validates its arguments", async () => {
    const results: [string, unknown][] = [];
    const collaboration = {
      sendTaskResult: async (taskId: string, result: unknown): Promise<boolean> => {
        results.push([taskId, result]);
        return true;
      },
    } as unknown as CollaborationPlugin;
    const schedules = new SchedulePlugin(collaboration);

    schedules.scheduleOnce(
      "same",
      () => {
        throw new Error("a replaced task must not report");
      },
      { delayMs: 5 },
    );
    schedules.scheduleOnce("same", () => undefined, { delayMs: 0 });
    await until(() => results.length === 1);
    expect(results).toEqual([["same", "completed"]]);
    expect(schedules.taskCount).toBe(0);

    schedules.schedule(
      "waiting",
      () => {
        throw new Error("must not run");
      },
      { initialDelayMs: 1_000, periodMs: 1_000 },
    );
    schedules.cancel("waiting");
    await settle();
    expect(schedules.taskCount).toBe(0);
    expect(results).toEqual([["same", "completed"]]);

    expect(() =>
      schedules.schedule("x", () => undefined, { initialDelayMs: -1, periodMs: 1 }),
    ).toThrow(ConfigurationError);
    expect(() =>
      schedules.schedule("x", () => undefined, { initialDelayMs: 0, periodMs: 0 }),
    ).toThrow(ConfigurationError);
    expect(() => schedules.scheduleOnce("x", () => undefined, { delayMs: -1 })).toThrow(
      ConfigurationError,
    );
    expect(() =>
      schedules.schedule(" ", () => undefined, { initialDelayMs: 0, periodMs: 1 }),
    ).toThrow(/task_id is required/);
    await schedules.close();
    expect(() => schedules.scheduleOnce("x", () => undefined, { delayMs: 0 })).toThrow(
      /Schedule plugin is closed/,
    );
  });

  it("signals a running callback when its task is cancelled", async () => {
    const collaboration = { sendTaskError: async () => true } as unknown as CollaborationPlugin;
    const schedules = new SchedulePlugin(collaboration);
    let signal: AbortSignal | undefined;

    schedules.schedule(
      "long",
      (current) =>
        new Promise<void>((resolve) => {
          signal = current;
          current.addEventListener("abort", () => resolve(), { once: true });
        }),
      { initialDelayMs: 0, periodMs: 5 },
    );
    await until(() => signal !== undefined);
    expect(schedules.cancel("long")).toBe(true);
    await until(() => schedules.taskCount === 0);
    expect(signal?.aborted).toBe(true);
  });
});

class ValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValueError";
  }
}
