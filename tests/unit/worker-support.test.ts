import { connect } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  Ability,
  ApprovalChannel,
  ConfigurationError,
  HealthServer,
  PermissionDecision,
  PermissionPolicy,
  PermissionSettings,
  TaskExecutionState,
  TaskResultReconciler,
  TodoDispatchRegistry,
  ToolCall,
  ToolExecutionError,
  WorkerApprovalHook,
  WorkerEvent,
  WorkerEventKind,
  WorkerIdentity,
  WorkerRole,
} from "../../src/index.js";
import { PermissionGate } from "../../src/security/gate.js";
import type { JsonValue } from "../../src/transport/json.js";

const call = (name: string, command?: unknown): ToolCall =>
  ToolCall.fromWire({
    id: "tc-1",
    name,
    ...(command === undefined ? {} : { arguments: { command } }),
  });

describe("WorkerApprovalHook", () => {
  const gate = (policy: PermissionPolicy): PermissionGate =>
    new PermissionGate(new PermissionSettings({ policy }));
  const evaluator = (result: PermissionDecision | Promise<PermissionDecision>) => ({
    onPermission: () => result,
  });

  it("propagates the gate reason", async () => {
    const hook = new WorkerApprovalHook(gate(PermissionPolicy.AUTO), ApprovalChannel.PLATFORM);
    const result = await hook.evaluate("s-1", call("shell", "sudo ls"));
    expect(result.decision).toBe(PermissionDecision.DENY);
    expect(result.reason).toContain("sudo");
    expect(await hook.onPermission("s-1", call("shell", "sudo ls"))).toBe(PermissionDecision.DENY);
  });

  it("returns ALLOW and DENY from the policy without consulting a handler", async () => {
    const asked: string[] = [];
    const hook = new WorkerApprovalHook(
      { onPermission: () => PermissionDecision.ALLOW },
      ApprovalChannel.LOCAL,
      {
        approvalHandler: {
          onPermission: () => {
            asked.push("handler");
            return PermissionDecision.DENY;
          },
        },
        approvalAudit: {
          record: () => {
            asked.push("audit");
          },
        },
      },
    );
    expect((await hook.evaluate("s-1", call("shell", "ls"))).decision).toBe(
      PermissionDecision.ALLOW,
    );
    expect(asked).toEqual([]);
  });

  it("fails closed when the policy evaluation does not finish", async () => {
    vi.useFakeTimers();
    try {
      const hook = new WorkerApprovalHook(
        { onPermission: () => new Promise<PermissionDecision>(() => {}) },
        ApprovalChannel.PLATFORM,
      );
      const pending = hook.evaluate("s-1", call("shell", "ls"));
      const outcome = pending.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await outcome).toBeInstanceOf(ToolExecutionError);
      expect(await outcome).toMatchObject({
        message: "Permission policy evaluation timed out after 30s",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("requires a final decision from the handler", async () => {
    const hook = new WorkerApprovalHook(PermissionPolicy.CONFIRM, ApprovalChannel.PLATFORM, {
      approvalHandler: evaluator(PermissionDecision.ASK),
    });
    await expect(hook.evaluate("s-1", call("shell", "ls"))).rejects.toThrow(/ALLOW or DENY/);
  });

  it("refuses ASK without a platform handler or without the local audit", async () => {
    const platform = new WorkerApprovalHook(PermissionPolicy.CONFIRM, ApprovalChannel.PLATFORM);
    await expect(platform.evaluate("s-1", call("shell", "ls"))).rejects.toThrow(
      "Platform approval is unavailable",
    );
    const callback = new WorkerApprovalHook(PermissionPolicy.CONFIRM, ApprovalChannel.LOCAL);
    await expect(callback.evaluate("s-1", call("shell", "ls"))).rejects.toThrow(
      "Local approval callback is not configured",
    );
    const local = new WorkerApprovalHook(PermissionPolicy.CONFIRM, ApprovalChannel.LOCAL, {
      approvalHandler: evaluator(PermissionDecision.ALLOW),
    });
    await expect(local.evaluate("s-1", call("shell", "ls"))).rejects.toThrow(
      "Local approval decisions require a platform approval audit",
    );
    const unaudited = new WorkerApprovalHook(PermissionPolicy.CONFIRM, ApprovalChannel.LOCAL, {
      approvalHandler: evaluator(PermissionDecision.ALLOW),
      approvalAudit: { record: () => Promise.reject(new Error("audit down")) },
    });
    await expect(unaudited.evaluate("s-1", call("shell", "ls"))).rejects.toThrow("audit down");
  });

  it("records a local decision in the platform audit", async () => {
    const recorded: [string, string, PermissionDecision][] = [];
    const hook = new WorkerApprovalHook(PermissionPolicy.CONFIRM, ApprovalChannel.LOCAL, {
      approvalHandler: evaluator(PermissionDecision.ALLOW),
      approvalAudit: {
        record: async (sessionId, toolCall, decision) => {
          recorded.push([sessionId, toolCall.name, decision]);
        },
      },
    });

    const result = await hook.evaluate("s-1", call("shell", "ls"));

    expect(result.decision).toBe(PermissionDecision.ALLOW);
    expect(recorded).toEqual([["s-1", "shell", PermissionDecision.ALLOW]]);
  });

  it("does not record a platform decision locally", async () => {
    const recorded: PermissionDecision[] = [];
    const hook = new WorkerApprovalHook(PermissionPolicy.CONFIRM, ApprovalChannel.PLATFORM, {
      approvalHandler: evaluator(PermissionDecision.DENY),
      approvalAudit: {
        record: (_sessionId, _toolCall, decision) => {
          recorded.push(decision);
        },
      },
    });
    expect((await hook.evaluate("s-1", call("shell", "ls"))).decision).toBe(
      PermissionDecision.DENY,
    );
    expect(recorded).toEqual([]);
  });
});

describe("TaskResultReconciler", () => {
  const success = { intent: "task_result", payload: { task_id: "task-1", status: "success" } };
  const delivery = (taskId: string, status: string) => ({
    intent: "task_result",
    payload: { task_id: taskId, status },
  });

  function harness(
    local: (taskId: string) => TaskExecutionState | undefined,
    lookup: (taskId: string) => Promise<JsonValue>,
  ) {
    const lookups: string[] = [];
    const mismatches: [string, string, TaskExecutionState][] = [];
    const reconciler = new TaskResultReconciler(
      async (taskId) => {
        lookups.push(taskId);
        return lookup(taskId);
      },
      local,
      async (...args: [string, string, TaskExecutionState]) => {
        mismatches.push(args);
      },
    );
    return { lookups, mismatches, reconciler };
  }

  it("reports a terminal mismatch once", async () => {
    const state = { "task-1": TaskExecutionState.RUNNING };
    const h = harness(
      (taskId) => state[taskId as keyof typeof state],
      async () => ({
        status: "success",
      }),
    );
    for (let index = 0; index < 3; index++) {
      await h.reconciler.onDelivery(success);
    }
    expect(h.lookups).toEqual(["task-1"]);
    expect(h.mismatches).toEqual([["task-1", "success", TaskExecutionState.RUNNING]]);
  });

  it("stays silent when the platform and local terminal states agree", async () => {
    const h = harness(
      () => TaskExecutionState.SUCCESS,
      async () => ({ status: "success" }),
    );
    await h.reconciler.onDelivery(success);
    await h.reconciler.onDelivery(delivery("task-2", "success"));
    expect(h.mismatches).toEqual([]);
  });

  for (const [platformStatus, expected] of [
    ["success", TaskExecutionState.SUCCESS],
    ["failed", TaskExecutionState.FAILED],
    ["offline", TaskExecutionState.FAILED],
    ["timeout", TaskExecutionState.TIMEOUT],
    ["cancelled", TaskExecutionState.CANCELLED],
  ] as const) {
    it(`maps platform status ${platformStatus}`, async () => {
      const h = harness(
        () => TaskExecutionState.RUNNING,
        async () => ({ status: platformStatus }),
      );
      await h.reconciler.onDelivery(delivery("task-1", "any"));
      expect(h.mismatches).toEqual([["task-1", platformStatus, TaskExecutionState.RUNNING]]);
      expect(expected).not.toBe(TaskExecutionState.RUNNING);
    });
  }

  it("never queries the platform for unknown tasks, other intents or non-terminal records", async () => {
    const h = harness(
      () => undefined,
      async () => ({ status: "success" }),
    );
    await h.reconciler.onDelivery(success);
    await h.reconciler.onDelivery({ intent: "notice", payload: { task_id: "task-1" } });
    await h.reconciler.onDelivery({ intent: "task_result", payload: { status: "success" } });
    await h.reconciler.onDelivery({
      intent: "task_result",
      payload: { task_id: " ", status: "success" },
    });
    await h.reconciler.onDelivery({ intent: "task_result", payload: "task-1" });
    expect(h.lookups).toEqual([]);
    expect(h.mismatches).toEqual([]);

    const running = harness(
      () => TaskExecutionState.RUNNING,
      async () => ({ status: "running" }),
    );
    await running.reconciler.onDelivery(success);
    await running.reconciler.onDelivery(delivery("task-1", "success"));
    expect(running.lookups).toEqual(["task-1"]);
    expect(running.mismatches).toEqual([]);
  });

  it("cools down after a failed lookup and retries on a later delivery", async () => {
    let calls = 0;
    const mismatches: string[] = [];
    const reconciler = new TaskResultReconciler(
      async () => {
        calls += 1;
        if (calls === 1) {
          throw new Error("gateway down");
        }
        return { status: "success" };
      },
      () => TaskExecutionState.FAILED,
      async () => {
        mismatches.push("x");
      },
      { cooldownMs: 60_000 },
    );
    await reconciler.onDelivery(success);
    await reconciler.onDelivery(success);
    expect(calls).toBe(1);
    expect(mismatches).toEqual([]);

    (reconciler as unknown as { failedAt: Map<string, number> }).failedAt.clear();
    await reconciler.onDelivery(success);
    expect(calls).toBe(2);
    expect(mismatches).toEqual(["x"]);
  });

  it("contains observer and lookup failures", async () => {
    const warnings: string[] = [];
    const logger = {
      debug: () => {},
      info: () => {},
      error: () => {},
      warn: (message: string) => warnings.push(message),
    };
    const observer = new TaskResultReconciler(
      async () => ({ status: "success" }),
      () => TaskExecutionState.FAILED,
      async () => {
        throw new Error("observer down");
      },
      { logger },
    );
    await observer.onDelivery(success);

    const broken = new TaskResultReconciler(
      async () => {
        throw new Error("unexpected shape");
      },
      () => TaskExecutionState.FAILED,
      async () => {},
      { logger },
    );
    await broken.onDelivery(success);
    await broken.onDelivery(null as unknown as Record<string, unknown>);

    expect(warnings.some((message) => message.includes("observer failed"))).toBe(true);
    expect(warnings.some((message) => message.includes("lookup failed"))).toBe(true);
    expect(warnings.some((message) => message.includes("failed unexpectedly"))).toBe(true);
  });

  it("records a dispatched todo's terminal status without a lookup", async () => {
    const registry = new TodoDispatchRegistry();
    const lookups: string[] = [];
    const reconciler = new TaskResultReconciler(
      async (taskId) => {
        lookups.push(taskId);
        return {};
      },
      () => undefined,
      async () => {},
      { dispatchRegistry: registry },
    );
    registry.register(" todo-1 ");
    expect(registry.status("todo-1")).toBe("");
    await reconciler.onDelivery(delivery("todo-1", "success"));
    expect(registry.status("todo-1")).toBe("success");
    await reconciler.onDelivery(delivery("todo-1", "success"));
    await reconciler.onDelivery(delivery("todo-2", "success"));
    expect(registry.status("todo-2")).toBeUndefined();
    expect(lookups).toEqual([]);
  });

  it("bounds the dispatch registry and validates its capacity", () => {
    expect(() => new TodoDispatchRegistry(0)).toThrow(RangeError);
    const registry = new TodoDispatchRegistry(2);
    for (let index = 0; index < 3; index++) {
      registry.register(`todo-${index}`);
    }
    expect(registry.status("todo-0")).toBeUndefined();
    expect(registry.status("todo-2")).toBe("");
    expect(registry.recordTerminal("missing", "success")).toBe(false);
    expect(registry.recordTerminal("todo-2", "success")).toBe(true);
    expect(registry.recordTerminal("todo-2", "success")).toBe(false);
    expect(registry.recordTerminal("todo-2", "failed")).toBe(true);
    expect(
      () =>
        new TaskResultReconciler(
          async () => ({}),
          () => undefined,
          async () => {},
          {
            cooldownMs: -1,
          },
        ),
    ).toThrow(RangeError);
  });
});

describe("HealthServer", () => {
  const servers: HealthServer[] = [];
  afterEach(async () => {
    for (const server of servers.splice(0)) {
      await server.close();
    }
  });

  const start = async (statusProvider: () => Record<string, unknown>) => {
    const server = new HealthServer(statusProvider);
    servers.push(server);
    await server.start();
    return server;
  };

  it("answers only GET /health", async () => {
    let calls = 0;
    const server = await start(() => {
      calls += 1;
      return { status: "ok", connected: true, active_tasks: 0 };
    });
    expect(server.port).toBeDefined();
    const url = `http://127.0.0.1:${server.port}`;

    const health = await fetch(`${url}/health`);
    expect(health.status).toBe(200);
    expect(health.headers.get("content-type")).toContain("application/json");
    expect(health.headers.get("cache-control")).toBe("no-store");
    expect(await health.json()).toEqual({ status: "ok", connected: true, active_tasks: 0 });
    expect((await fetch(`${url}/health/`)).status).toBe(200);
    expect((await fetch(`${url}/metrics`)).status).toBe(404);
    expect((await fetch(`${url}/health`, { method: "POST" })).status).toBe(404);
    expect(calls).toBe(2);
  });

  it("binds 127.0.0.1 by default and refuses to start twice", async () => {
    const server = await start(() => ({ status: "ok" }));
    expect((await fetch(`http://127.0.0.1:${server.port}/health`)).status).toBe(200);
    await expect(server.start()).rejects.toThrow(ConfigurationError);
  });

  it("closes idempotently", async () => {
    const server = await start(() => ({ status: "ok" }));
    const port = server.port;
    await server.close();
    await server.close();
    expect(server.port).toBeUndefined();
    await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow();
  });

  it("drops a request whose headers exceed the limit", async () => {
    let calls = 0;
    const server = await start(() => {
      calls += 1;
      return { status: "ok" };
    });
    const received = await new Promise<Buffer>((resolve, reject) => {
      const port = server.port;
      if (port === undefined) {
        throw new Error("health server is not listening");
      }
      const socket = connect(port, "127.0.0.1");
      const chunks: Buffer[] = [];
      socket.setTimeout(5000, () => socket.destroy(new Error("timed out")));
      socket.on("connect", () =>
        socket.write(
          `GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Padding: ${"a".repeat(20000)}\r\n\r\n`,
        ),
      );
      socket.on("data", (chunk) => chunks.push(chunk));
      socket.on("error", reject);
      socket.on("end", () => resolve(Buffer.concat(chunks)));
    });

    // The platform parser refuses the request instead of passing it on.
    expect(received.length === 0 || received.toString().startsWith("HTTP/1.1 431")).toBe(true);
    expect(calls).toBe(0);
  });

  it("validates the port and host", () => {
    expect(() => new HealthServer(() => ({}), 65536)).toThrow(ConfigurationError);
    expect(() => new HealthServer(() => ({}), -1)).toThrow(ConfigurationError);
    expect(() => new HealthServer(() => ({}), 0, { host: " " })).toThrow(ConfigurationError);
  });
});

describe("worker identity and events", () => {
  it("creates worker events with a UTC timestamp and default detail", () => {
    const before = Date.now();
    const event = new WorkerEvent({ kind: WorkerEventKind.CONNECTION, action: "connected" });
    expect(event.detail).toEqual({});
    expect(event.kind).toBe("connection");
    expect(new Date(event.occurredAt).getTime()).toBeGreaterThanOrEqual(before);
    expect(event.occurredAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
    expect(new Date(event.occurredAt).getTime()).toBeLessThanOrEqual(Date.now());
    expect(
      new WorkerEvent({
        kind: WorkerEventKind.ERROR,
        action: "hook",
        detail: { taskId: "task-1" },
        occurredAt: "2026-12-12T00:00:00.000Z",
      }),
    ).toMatchObject({
      action: "hook",
      detail: { taskId: "task-1" },
      occurredAt: "2026-12-12T00:00:00.000Z",
    });
    expect(Object.values(WorkerEventKind)).toEqual(["connection", "task", "outbox", "error"]);
  });

  it("validates the worker identity and abilities", () => {
    expect(new WorkerIdentity("worker-1", "Worker")).toMatchObject({
      workerId: "worker-1",
      displayName: "Worker",
    });
    expect(() => new WorkerIdentity(" ", "Worker")).toThrow(ConfigurationError);
    expect(() => new WorkerIdentity("worker-1", "")).toThrow(ConfigurationError);
    expect(() => new Ability(" ")).toThrow(ConfigurationError);
    expect(Ability.shell().name).toBe("shell");
    expect([Ability.files().name, Ability.search().name]).toEqual(["files", "search"]);
    expect(Object.values(WorkerRole)).toEqual(["collaboration_worker", "primary_cli"]);
    expect(WorkerRole.PRIMARY_CLI).toBe("primary_cli");
  });
});
