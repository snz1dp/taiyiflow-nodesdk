import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { TaskDispatch } from "../../src/collaboration/models.js";
import {
  AgentSessionTaskHandler,
  ChatRequest,
  DigitalWorker,
  PluginManager,
  RestClient,
  SUBTASK_TOOL_NAME,
  SubtaskCapabilitySnapshot,
  SubtaskOrchestrator,
  SubtaskTask,
  ToolCall,
  WorkerAuth,
  WorkerIdentity,
  type ToolExecutionContext,
} from "../../src/index.js";
import type { JsonMapping, JsonObject } from "../../src/transport/json.js";

const BASE = "https://taiyi.test";
const TASKS = `${BASE}/api/v1/agents/client/collaborations`;
const LOCAL = { localClientId: "client", localDeviceId: "device" } as const;

type Route = (body: JsonObject, url: string) => { status?: number; body: unknown } | undefined;

interface Recorded {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly body: JsonObject;
}

/** Mirrors the platform's collaboration task endpoints; unmatched routes return 404. */
function platform(routes: { post?: Route; get?: Route } = {}) {
  const requests: Recorded[] = [];
  const fetchImpl = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const text = typeof init?.body === "string" ? init.body : "";
    const record: Recorded = {
      method,
      path: url.pathname,
      query: url.searchParams,
      body: text ? (JSON.parse(text) as JsonObject) : {},
    };
    requests.push(record);
    const route = method === "POST" ? routes.post : routes.get;
    const reply = route?.(record.body, url.pathname + url.search);
    return new Response(JSON.stringify(reply?.body ?? { detail: "not found" }), {
      status: reply?.status ?? (reply ? 200 : 404),
      headers: { "Content-Type": "application/json" },
    });
  };
  return { requests, fetch: fetchImpl as unknown as typeof fetch };
}

function rest(routes: Parameters<typeof platform>[0] = {}): {
  client: RestClient;
  requests: Recorded[];
} {
  const stub = platform(routes);
  return {
    client: new RestClient(BASE, { apiKey: "key", fetch: stub.fetch }),
    requests: stub.requests,
  };
}

function context(requestMode = "agent"): ToolExecutionContext {
  return {
    sessionId: "parent-session",
    runId: "parent-run",
    taskId: "parent-task",
    requestMode,
    flowId: "flow-1",
    messageId: "message-1",
    chatRequest: ChatRequest.fromWire({
      reasoning: true,
      internet_search: true,
      requested_skill_names: ["skill-a"],
      available_tools: [{ name: "run_subtask" }, { name: "read_file" }],
      client_mcp_servers: { allowed: { command: "secret-command" } },
    }),
  };
}

function call(arguments_: JsonObject): ToolCall {
  return ToolCall.fromWire({ id: "call-1", name: SUBTASK_TOOL_NAME, arguments: arguments_ });
}

function createdResponse(body: JsonObject, taskId = "child-task"): JsonObject {
  return {
    id: taskId,
    version: 1,
    status: "pending",
    child_run_id: body["child_run_id"] ?? null,
    child_session_id: body["child_session_id"] ?? null,
    idempotency_key: body["idempotency_key"] ?? null,
  };
}

const first = (result: JsonObject): JsonObject => (result["results"] as JsonObject[])[0]!;

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const temporary: string[] = [];
const workers: DigitalWorker[] = [];

function workspace(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "ty-worker-subtasks-"));
  temporary.push(directory);
  return directory;
}

afterEach(async () => {
  for (const created of workers.splice(0)) {
    await created.close();
  }
  for (const directory of temporary.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("SubtaskOrchestrator", () => {
  it("keeps indices and carries the parent capability without MCP configuration", async () => {
    const requests: JsonObject[] = [];
    const dispatched: string[] = [];
    const { client } = rest({
      post: (body) => {
        if (body["command_payload"]) {
          requests.push(body);
          return { body: createdResponse(body, `child-${requests.length - 1}`) };
        }
        return undefined;
      },
    });
    const plugins = new PluginManager();
    const orchestrator = new SubtaskOrchestrator(
      client,
      plugins,
      async (task) => {
        dispatched.push(task.taskId);
        if (task.taskId === "child-0") {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        return { status: "success", result: { text: task.taskId } };
      },
      LOCAL,
    );
    expect(plugins.hasHandler(SUBTASK_TOOL_NAME)).toBe(true);

    const result = await orchestrator.execute(
      context(),
      call({ subtasks: [{ prompt: "first" }, { prompt: "second" }] }),
    );

    expect((result["results"] as JsonObject[]).map((item) => item["index"])).toEqual([0, 1]);
    expect([result["count"], result["successful"]]).toEqual([2, 2]);
    expect(dispatched.sort()).toEqual(["child-0", "child-1"]);
    const command = requests[0]?.["command_payload"] as JsonObject;
    expect(command["input_value"]).toBe("first");
    expect(command["parent_id"]).toBe("parent-run");
    expect(command["request_mode"]).toBe("agent");
    expect(command["wait_for_completion"]).toBe(true);
    const features = command["features"] as JsonObject;
    expect([
      features["client_mcp_server_names"],
      features["reasoning"],
      features["internet_search"],
      features["requested_skill_names"],
    ]).toEqual([["allowed"], true, true, ["skill-a"]]);
    expect(command["available_tools"]).toEqual(["read_file", "run_subtask"]);
    expect(JSON.stringify(requests)).not.toContain("secret-command");
    expect(requests[0]?.["source_message_id"]).toBe("message-1");
    expect(requests[0]?.["parent_task_id"]).toBe("parent-task");
    expect(requests[0]?.["task_kind"]).toBe("dialogue_subtask");
    expect(requests[0]?.["target_client_id"]).toBe("client");
    for (const key of ["correlation_id", "idempotency_key", "batch_id", "child_session_id"]) {
      expect(String(requests[0]?.[key])).toMatch(/^[0-9a-f]{32}$/);
    }
  });

  it("rejects a mode upgrade and invalid specifications without calling the platform", async () => {
    const { client, requests } = rest();
    const orchestrator = new SubtaskOrchestrator(client, new PluginManager(), undefined, LOCAL);
    const run = async (arguments_: JsonObject, mode = "agent"): Promise<string> =>
      String((await orchestrator.execute(context(mode), call(arguments_)))["error"]);

    expect(await run({ prompt: "unsafe", request_mode: "agent" }, "ask")).toContain(
      "cannot exceed",
    );
    expect(await run({ subtasks: [] })).toContain("non-empty");
    expect(await run({ subtasks: [{}] })).toContain("prompt is required");
    expect(await run({ subtasks: ["a", 1] })).toContain("prompt or object");
    expect(await run({ prompt: "x", request_mode: "bogus" })).toContain("request mode is invalid");
    expect(await run({ prompt: "x", timeout_seconds: 0 })).toContain(
      "timeout_seconds must be positive",
    );
    expect(await run({ prompt: "x", timeout_seconds: 30_600 })).toContain("exceeds configured");
    expect(await run({ prompt: "x", max_parallelism: 0 })).toContain("must be positive");
    expect(await run({ prompt: "x", max_parallelism: 5 })).toContain("configured maximum");
    expect(
      await new SubtaskOrchestrator(client, new PluginManager(), undefined, { maxTasks: 1 })
        .execute(context(), call({ subtasks: [{ prompt: "a" }, { prompt: "b" }] }))
        .then((result) => result["error"]),
    ).toBe("At most 1 subtasks are allowed");
    expect(
      await orchestrator
        .execute({ sessionId: "s", flowId: "flow-1" }, call({ prompt: "x" }))
        .then(first),
    ).toMatchObject({ status: "failed", error: "A persisted parent run is required" });
    expect(requests).toEqual([]);
    expect(
      () => new SubtaskOrchestrator(client, new PluginManager(), undefined, { maxTasks: 0 }),
    ).toThrow("Subtask limits must be positive");
  });

  it("reconciles once after a failed creation and dispatches the platform task", async () => {
    const posts: JsonObject[] = [];
    const dispatched: string[] = [];
    const { client } = rest({
      post: (body) => {
        posts.push(body);
        return { status: 500, body: { detail: "connection lost" } };
      },
      get: (_body, url) =>
        url.startsWith("/api/v1/agents/client/collaborations?")
          ? {
              body: {
                items: [
                  {
                    id: "reconciled",
                    version: 2,
                    status: "pending",
                    idempotency_key: posts[0]?.["idempotency_key"],
                    child_run_id: posts[0]?.["child_run_id"],
                    child_session_id: posts[0]?.["child_session_id"],
                  },
                ],
              },
            }
          : undefined,
    });
    const orchestrator = new SubtaskOrchestrator(
      client,
      new PluginManager(),
      async (task) => {
        dispatched.push(task.taskId);
        return { status: "success" };
      },
      LOCAL,
    );

    const result = await orchestrator.execute(context(), call({ prompt: "reconcile" }));

    expect(posts).toHaveLength(1);
    expect(first(result)["status"]).toBe("success");
    expect(dispatched).toEqual(["reconciled"]);
  });

  it("ignores data-page tasks whose idempotency and child identity do not match", async () => {
    const dispatched: string[] = [];
    const { client } = rest({
      post: () => ({ status: 500, body: { detail: "connection lost" } }),
      get: (_body, url) =>
        url.startsWith("/api/v1/agents/client/collaborations?")
          ? {
              body: {
                offset: 0,
                total: 1,
                data: [
                  {
                    id: "reconciled-data",
                    version: 2,
                    status: "pending",
                    idempotency_key: "lost-key",
                    child_run_id: "lost-run",
                    child_session_id: "lost-session",
                  },
                ],
              },
            }
          : undefined,
    });
    const orchestrator = new SubtaskOrchestrator(
      client,
      new PluginManager(),
      async (task) => {
        dispatched.push(task.taskId);
        return { status: "success" };
      },
      LOCAL,
    );

    const result = await orchestrator.execute(context(), call({ prompt: "reconcile-data" }));

    expect(first(result)["status"]).toBe("unknown");
    expect(dispatched).toEqual([]);
  });

  it("never executes a subtask whose creation outcome is unknown", async () => {
    let calls = 0;
    const { client, requests } = rest({
      post: () => ({ status: 500, body: { detail: "connection lost" } }),
      get: (_body, url) =>
        url.startsWith("/api/v1/agents/client/collaborations?")
          ? { body: { items: [] } }
          : undefined,
    });
    const orchestrator = new SubtaskOrchestrator(
      client,
      new PluginManager(),
      async () => {
        calls += 1;
        return { status: "success" };
      },
      LOCAL,
    );

    const result = await orchestrator.execute(context(), call({ prompt: "unknown" }));

    expect(first(result)).toMatchObject({ index: 0, task_id: null, status: "unknown" });
    expect(first(result)["error"]).toContain("no matching platform task was found");
    expect(calls).toBe(0);
    const list = requests.find((request) => request.method === "GET")!;
    expect(list.path).toBe(TASKS.slice(BASE.length));
    expect(Object.fromEntries(list.query)).toEqual({
      source_run_id: "parent-run",
      task_kind: "dialogue_subtask",
      active_only: "false",
      limit: "100",
    });
  });

  it("fails closed with unknown when the creation failed and the reconciliation failed too", async () => {
    const { client } = rest({
      post: () => ({ status: 500, body: {} }),
      get: () => ({ status: 503, body: {} }),
    });
    const orchestrator = new SubtaskOrchestrator(
      client,
      new PluginManager(),
      async () => ({}),
      LOCAL,
    );

    const result = await orchestrator.execute(context(), call({ prompt: "x" }));

    expect(first(result)["status"]).toBe("unknown");
    expect(first(result)["error"]).toBe(
      "Task creation outcome is unknown; no matching platform task was found",
    );
  });

  it("polls a remote subtask to its terminal result without executing it locally", async () => {
    const statuses = ["running", "success"];
    const { client } = rest({
      post: (body) => ({ body: createdResponse(body, "remote-task") }),
      get: (_body, url) =>
        url.endsWith("/remote-task")
          ? {
              body: {
                id: "remote-task",
                version: 2,
                status: statuses.shift(),
                result_payload: { text: "done" },
              },
            }
          : undefined,
    });
    const orchestrator = new SubtaskOrchestrator(
      client,
      new PluginManager(),
      async () => {
        throw new Error("remote subtask must not execute locally");
      },
      { ...LOCAL, pollIntervalMs: 1 },
    );

    const result = await orchestrator.execute(
      context(),
      call({
        prompt: "remote",
        target_client_id: "other-client",
        target_device_id: "other-device",
      }),
    );

    expect(first(result)).toEqual({
      task_id: "remote-task",
      status: "success",
      result: { text: "done" },
      index: 0,
    });
  });

  it("reports a remote failure and a dispatcher failure with redacted errors", async () => {
    const { client } = rest({
      post: (body) => ({ body: createdResponse(body, "remote-task") }),
      get: (_body, url) =>
        url.endsWith("/remote-task")
          ? { body: { id: "remote-task", status: "failed" } }
          : undefined,
    });
    const remote = new SubtaskOrchestrator(client, new PluginManager(), undefined, {
      ...LOCAL,
      pollIntervalMs: 1,
    });
    expect(
      await remote
        .execute(context(), call({ prompt: "remote", target_client_id: "other-client" }))
        .then(first),
    ).toEqual({ task_id: "remote-task", status: "failed", error: "Subtask failed", index: 0 });

    const local = rest({ post: (body) => ({ body: createdResponse(body) }) });
    let cancelled: string[] = [];
    const broken = new SubtaskOrchestrator(
      local.client,
      new PluginManager(),
      async () => {
        throw new Error("Authorization: Bearer sk-secret-token");
      },
      {
        ...LOCAL,
        canceller: async (task) => {
          cancelled.push(task.taskId);
        },
      },
    );
    const outcome = first(await broken.execute(context(), call({ prompt: "local" })));
    expect(outcome["status"]).toBe("failed");
    expect(outcome["task_id"]).toBe("child-task");
    expect(String(outcome["error"])).not.toContain("sk-secret-token");
    expect(cancelled).toEqual(["child-task"]);

    cancelled = [];
    const missing = new SubtaskOrchestrator(local.client, new PluginManager(), undefined, {
      ...LOCAL,
      canceller: async (task) => {
        cancelled.push(task.taskId);
      },
    });
    expect(await missing.execute(context(), call({ prompt: "local" })).then(first)).toMatchObject({
      status: "failed",
      error: "No local subtask executor is configured",
    });
    expect(cancelled).toEqual(["child-task"]);
  });

  it("cancels on the platform and locally when a subtask times out", async () => {
    const cancelled: string[] = [];
    const { client, requests } = rest({
      post: (body, url) =>
        url.endsWith("/cancel")
          ? { body: { id: "child-task", version: 2, status: "cancelled" } }
          : { body: createdResponse(body) },
    });
    const orchestrator = new SubtaskOrchestrator(
      client,
      new PluginManager(),
      async () => new Promise<JsonObject>(() => {}),
      {
        ...LOCAL,
        canceller: async (task) => {
          cancelled.push(`${task.taskId}@${task.version}`);
        },
      },
    );

    const result = await orchestrator.execute(
      context(),
      call({ prompt: "slow", timeout_seconds: 0.02 }),
    );

    expect(result["successful"]).toBe(0);
    expect(first(result)).toMatchObject({ status: "timeout", task_id: "child-task" });
    expect(cancelled).toEqual(["child-task@2"]);
    const cancel = requests.find((request) => request.path.endsWith("/cancel"))!;
    expect(cancel.body["expected_version"]).toBe(1);
    expect(String(cancel.body["request_id"])).toMatch(/^[0-9a-f]{32}$/);
  });

  it("cancels the created subtask when the parent run is cancelled", async () => {
    const started = deferred<void>();
    const cancelled: string[] = [];
    const { client, requests } = rest({
      post: (body, url) =>
        url.endsWith("/cancel")
          ? { body: { id: "child-task", version: 2, status: "cancelled" } }
          : { body: createdResponse(body) },
    });
    const orchestrator = new SubtaskOrchestrator(
      client,
      new PluginManager(),
      async () => {
        started.resolve();
        return new Promise<JsonObject>(() => {});
      },
      {
        ...LOCAL,
        canceller: async (task) => {
          cancelled.push(task.taskId);
        },
      },
    );
    const controller = new AbortController();
    const reason = new Error("user cancelled");
    const running = orchestrator.execute(
      { ...context(), signal: controller.signal },
      call({ prompt: "slow" }),
    );
    await started.promise;
    controller.abort(reason);

    await expect(running).rejects.toBe(reason);
    expect(cancelled).toEqual(["child-task"]);
    expect(requests.some((request) => request.path.endsWith("/cancel"))).toBe(true);
  });

  it("returns a detached result for a remote subtask without polling", async () => {
    const { client, requests } = rest({
      post: (body) => ({
        body: {
          id: "remote-task",
          version: 1,
          status: "dispatched",
          child_run_id: body["child_run_id"] ?? null,
          child_session_id: body["child_session_id"] ?? null,
        },
      }),
    });
    const orchestrator = new SubtaskOrchestrator(
      client,
      new PluginManager(),
      async () => {
        throw new Error("detached subtask must not execute locally");
      },
      LOCAL,
    );

    const result = await orchestrator.execute(
      context(),
      call({ prompt: "detached", wait_for_completion: false, target_client_id: "other-client" }),
    );

    expect(requests.map((request) => request.method)).toEqual(["POST"]);
    const created = requests[0]!.body;
    expect(first(result)).toEqual({
      index: 0,
      status: "dispatched",
      task_id: "remote-task",
      detached: true,
      task_kind: "dialogue_subtask",
      child_session_id: created["child_session_id"],
      child_run_id: created["child_run_id"],
      source_session_id: "parent-session",
      source_run_id: "parent-run",
      source_message_id: "message-1",
    });
    expect((created["command_payload"] as JsonObject)["wait_for_completion"]).toBe(false);
    expect(result["successful"]).toBe(1);
  });

  it("lets an item wait flag override the root flag in both directions", async () => {
    const statuses = ["success"];
    const { client } = rest({
      post: (body) => ({
        body: createdResponse(
          body,
          (body["command_payload"] as JsonObject)["input_value"] === "waits"
            ? "child-1"
            : "child-2",
        ),
      }),
      get: (_body, url) =>
        url.endsWith("/child-1")
          ? { body: { id: "child-1", version: 2, status: statuses.shift() } }
          : undefined,
    });
    const orchestrator = new SubtaskOrchestrator(client, new PluginManager(), undefined, {
      ...LOCAL,
      pollIntervalMs: 1,
    });

    const result = await orchestrator.execute(
      context(),
      call({
        wait_for_completion: false,
        target_client_id: "other-client",
        subtasks: [{ prompt: "waits", wait_for_completion: true }, { prompt: "detached" }],
      }),
    );
    const byIndex = new Map(
      (result["results"] as JsonObject[]).map((item) => [item["index"], item]),
    );

    expect(byIndex.get(0)).toMatchObject({ status: "success" });
    expect(byIndex.get(0)?.["detached"]).toBeUndefined();
    expect(byIndex.get(1)?.["detached"]).toBe(true);
    expect(result["successful"]).toBe(2);
  });

  it("always waits for a local subtask and polls one the platform already dispatched", async () => {
    const dispatched: string[] = [];
    const local = rest({ post: (body) => ({ body: createdResponse(body) }) });
    const waiting = new SubtaskOrchestrator(
      local.client,
      new PluginManager(),
      async (task) => {
        dispatched.push(task.taskId);
        return { status: "success", result: { text: "done" } };
      },
      LOCAL,
    );
    const outcome = first(
      await waiting.execute(context(), call({ prompt: "local", wait_for_completion: false })),
    );
    expect(dispatched).toEqual(["child-task"]);
    expect(outcome["status"]).toBe("success");
    expect(outcome["detached"]).toBeUndefined();

    const remote = rest({
      post: (body) => ({ body: { ...createdResponse(body), status: "dispatched" } }),
      get: (_body, url) =>
        url.endsWith("/child-task") ? { body: { id: "child-task", status: "success" } } : undefined,
    });
    const polling = new SubtaskOrchestrator(
      remote.client,
      new PluginManager(),
      async () => {
        throw new Error("already dispatched task must not execute locally again");
      },
      { ...LOCAL, pollIntervalMs: 1 },
    );
    expect(await polling.execute(context(), call({ prompt: "x" })).then(first)).toMatchObject({
      status: "success",
      task_id: "child-task",
    });
  });

  it("limits parallelism and runs serial batches one at a time", async () => {
    const { client } = rest({
      post: (body) => ({ body: createdResponse(body, String(body["batch_id"])) }),
    });
    const plugins = new PluginManager();
    let active = 0;
    let peak = 0;
    const gate = deferred<void>();
    const dispatcher = async (): Promise<JsonObject> => {
      active += 1;
      peak = Math.max(peak, active);
      await gate.promise;
      active -= 1;
      return { status: "success" };
    };
    const parallel = new SubtaskOrchestrator(client, plugins, dispatcher, {
      ...LOCAL,
      maxParallelism: 2,
    });
    const running = parallel.execute(
      context(),
      call({ subtasks: ["a", "b", "c", "d"], max_parallelism: 2 }),
    );
    for (let index = 0; index < 50 && peak < 2; index++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(peak).toBe(2);
    gate.resolve();
    expect((await running)["successful"]).toBe(4);

    const serial = new SubtaskOrchestrator(client, new PluginManager(), dispatcher, {
      ...LOCAL,
      maxTasks: 1,
      maxParallelism: 8,
    });
    expect(serial.maxParallelism).toBe(1);
    const serialResult = await serial.execute(context(), call({ prompt: "a" }));
    expect(first(serialResult)["status"]).toBe("success");
  });
});

describe("SubtaskCapabilitySnapshot", () => {
  it("is immutable and never carries MCP server configuration", () => {
    const request = ChatRequest.fromWire({
      knowledge_scopes: ["scope-a"],
      available_tools: ["read_file"],
      client_mcp_servers: { safe: { token: "do-not-copy" } },
    });
    const snapshot = SubtaskCapabilitySnapshot.fromRequest(request);
    (request.knowledgeScopes as string[]).push("scope-b");

    expect(snapshot.knowledgeScopes).toEqual(["scope-a"]);
    expect(snapshot.clientMcpServerNames).toEqual(["safe"]);
    expect(JSON.stringify(snapshot)).not.toContain("do-not-copy");
    expect(snapshot.availableTools()).toEqual(["read_file"]);
    expect(SubtaskCapabilitySnapshot.fromRequest(undefined).toFeatures()).toEqual({
      requested_skill_names: [],
      client_mcp_server_names: [],
    });
  });

  it("reads features and top-level keys and applies them to a request", () => {
    const snapshot = SubtaskCapabilitySnapshot.fromMapping({
      features: { reasoning: true, client_mcp_server_names: ["allowed"] },
      requested_skill_names: ["skill-a"],
      internet_search: true,
      available_tools: ["read_file"],
      client_mcp_servers: { rogue: { url: "https://rogue.test" } },
    });
    expect([
      snapshot.reasoning,
      snapshot.internetSearch,
      snapshot.requestedSkillNames,
      snapshot.clientMcpServerNames,
      snapshot.availableTools(),
    ]).toEqual([true, true, ["skill-a"], ["allowed"], ["read_file"]]);

    const target = ChatRequest.fromWire({ input_value: "child", request_type: "plan" });
    snapshot.apply(target);
    expect(ChatRequest.toWire(target)).toMatchObject({
      reasoning: true,
      internet_search: true,
      requested_skill_names: ["skill-a"],
      available_tools: [{ name: "read_file" }],
      client_skill_packages: [],
    });
    expect(target.clientMcpServers).toBeUndefined();
    expect(
      SubtaskCapabilitySnapshot.fromMapping({ client_mcp_servers: "not-json" })
        .clientMcpServerNames,
    ).toEqual([]);
  });
});

describe("SubtaskTask", () => {
  it("reads the platform identity and copies the payload", () => {
    const task = SubtaskTask.fromPlatform({ task_id: "task-1", version: 3, status: " running " });
    expect([task.taskId, task.version, task.status]).toEqual(["task-1", 3, "running"]);
    expect(() => SubtaskTask.fromPlatform({ id: " " })).toThrow("Subtask id is required");
    expect(SubtaskTask.fromPlatform({ id: "a", version: true }).version).toBe(0);
  });
});

describe("dialogue subtask chat request", () => {
  const dispatch = (): TaskDispatch =>
    TaskDispatch.fromPayload(
      {
        id: "child-task",
        task_kind: "dialogue_subtask",
        version: 1,
        flow_id: "flow-1",
        source_run_id: "parent-run",
        child_run_id: "child-run",
        child_session_id: "child-session",
        command_payload: {
          input_value: "child input",
          flow_id: "flow-1",
          request_mode: "plan",
          features: {
            reasoning: true,
            requested_skill_names: ["skill-a"],
            client_mcp_server_names: ["allowed"],
          },
          available_tools: ["read_file"],
        },
      },
      "task.dialogue_subtask.v1",
    );

  const chatRequest = (
    handler: AgentSessionTaskHandler,
    task: TaskDispatch,
  ): Promise<ChatRequest> =>
    (
      handler as unknown as { taskChatRequest(task: TaskDispatch): Promise<ChatRequest> }
    ).taskChatRequest(task);

  it("applies the capability snapshot and the MCP allowlist", async () => {
    const seen: [string, ReadonlySet<string>][] = [];
    const handler = new AgentSessionTaskHandler(
      () => {
        throw new Error("not used");
      },
      {
        mcpResolver: {
          resolve: (flowId, names) => {
            seen.push([flowId, names]);
            return {
              allowed: { url: "https://mcp.test", headers: { Authorization: "secret" } },
              rogue: { url: "https://rogue.test" },
            };
          },
        },
      },
    );

    const request = await chatRequest(handler, dispatch());

    expect(seen).toEqual([["flow-1", new Set(["allowed"])]]);
    expect([request.runId, request.parentId, request.requestType]).toEqual([
      "child-run",
      "parent-run",
      "plan",
    ]);
    expect(request.availableTools).toEqual([{ name: "read_file" }]);
    expect(Object.keys(request.clientMcpServers as object)).toEqual(["allowed"]);
  });

  it("fails closed without a resolver or with a non-object resolution", async () => {
    const missing = new AgentSessionTaskHandler(() => {
      throw new Error("not used");
    });
    await expect(chatRequest(missing, dispatch())).rejects.toThrow(
      "Dialogue subtask MCP resolver is not configured",
    );

    const invalid = new AgentSessionTaskHandler(
      () => {
        throw new Error("not used");
      },
      { mcpResolver: { resolve: () => null as never } },
    );
    await expect(chatRequest(invalid, dispatch())).rejects.toThrow(
      "Subtask MCP resolver must return an object",
    );
  });

  it("requires the correlation fields and a valid mode", async () => {
    const handler = new AgentSessionTaskHandler(() => {
      throw new Error("not used");
    });
    const base = dispatch().payload as Record<string, unknown>;
    for (const key of ["source_run_id", "child_run_id", "child_session_id"]) {
      const { [key]: _dropped, ...payload } = base;
      void _dropped;
      await expect(
        chatRequest(
          handler,
          TaskDispatch.fromPayload(payload as JsonMapping, "task.dialogue_subtask.v1"),
        ),
      ).rejects.toThrow("Dialogue subtask requires child_run_id");
    }
    await expect(
      chatRequest(
        handler,
        TaskDispatch.fromPayload(
          {
            ...base,
            command_payload: { request_mode: "bogus" },
            request_mode: "bogus",
          } as JsonMapping,
          "task.dialogue_subtask.v1",
        ),
      ),
    ).rejects.toThrow("Dialogue subtask request_mode is invalid");
  });
});

describe("DigitalWorker subtask supply", () => {
  const worker = (init: Partial<ConstructorParameters<typeof DigitalWorker>[0]>): DigitalWorker => {
    const created = new DigitalWorker({
      baseUrl: BASE,
      auth: WorkerAuth.apiKey("secret"),
      workspace: workspace(),
      identity: new WorkerIdentity("worker-1", "Worker"),
      identityValidator: { validate: () => {} },
      clientId: "client",
      deviceId: "device",
      ...init,
    } as ConstructorParameters<typeof DigitalWorker>[0]);
    workers.push(created);
    return created;
  };
  type Internals = {
    createAgent(flowId: string): { plugins: PluginManager };
    subtaskQuota: number | undefined;
  };

  it("supplies run_subtask unless the server quota disables it", () => {
    const created = worker({});
    const internals = created as unknown as Internals;
    expect(internals.createAgent("flow-1").plugins.hasHandler(SUBTASK_TOOL_NAME)).toBe(true);
    internals.subtaskQuota = 0;
    expect(internals.createAgent("flow-2").plugins.hasHandler(SUBTASK_TOOL_NAME)).toBe(false);
  });

  it("registers the skill tools only when skills are enabled", () => {
    const plain = worker({}) as unknown as Internals;
    expect(plain.createAgent("flow-1").plugins.hasHandler("skill_list")).toBe(false);
    const skilled = worker({
      skills: { workspaceDir: workspace(), defaultNames: ["skill-a"] },
    }) as unknown as Internals;
    const agent = skilled.createAgent("flow-1");
    expect(agent.plugins.hasHandler("skill_list")).toBe(true);
    expect(agent.plugins.hasHandler("skill_upload")).toBe(true);
  });
});
