import { afterEach, describe, expect, it, vi } from "vitest";
import { FlowMetadata, TaiyiAgent, ToolCall, redact } from "../../src/index.js";
import {
  REQUEST_USER_ACTION_UNSUPPORTED_MESSAGE,
  type UserInteractionRequest,
  type UserInteractionResponse,
} from "../../src/index.js";
import type { ToolExecutionContext } from "../../src/plugins/manager.js";
import {
  AskUserPlugin,
  RequestUserActionPlugin,
  SessionContextPlugin,
} from "../../src/plugins/interaction.js";
import { PluginManager } from "../../src/plugins/manager.js";
import { readText, startServer, type TestServer } from "../support/server.js";

const CONTEXT: ToolExecutionContext = {
  sessionId: "session-1",
  flowId: "flow-1",
  runId: "run-1",
  taskId: "task-1",
  messageId: "message-1",
  requestMode: "auto",
  capabilities: { model: "m", client: "cli" },
  allowedTools: new Set(["b", "a"]),
};

const managers: PluginManager[] = [];
const servers: TestServer[] = [];
const agents: TaiyiAgent[] = [];

afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.close()));
  await Promise.all(agents.splice(0).map((agent) => agent.close()));
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

function call(args: Record<string, unknown>, id = "call-1"): ToolCall {
  return ToolCall.fromWire({ id, name: "request_user_action", arguments: args });
}

async function request(
  supportSuspend: boolean | Error = true,
  args: Record<string, unknown> = { title: "登录平台", reason: "之后继续抓取" },
  context: Partial<ToolExecutionContext> = {},
) {
  const manager = new PluginManager();
  managers.push(manager);
  RequestUserActionPlugin.register(manager, async () => {
    if (supportSuspend instanceof Error) {
      throw supportSuspend;
    }
    return supportSuspend;
  });
  return await manager.execute({ ...CONTEXT, ...context }, call(args));
}

describe("RequestUserActionPlugin", () => {
  it("suspends the run with an attention item, a response and a deadline", async () => {
    const before = Date.now();
    const result = await request();
    expect(result.success).toBeUndefined();
    expect(result.suspend?.result).toEqual({
      attention: { kind: "login" },
      correlation_id: "task-1",
    });
    expect(result.suspend?.response).toBe("登录平台\n之后继续抓取");
    const deadline = Date.parse(result.suspend?.deadline ?? "");
    const waited = deadline - before;
    expect(waited).toBeGreaterThanOrEqual(1800_000);
    expect(waited).toBeLessThan(1800_000 + 60_000);
  });

  it("carries an optional url and the requested timeout, and trims the title", async () => {
    const before = Date.now();
    const result = await request(true, {
      title: "  扫码授权  ",
      reason: "授权后才能读取数据",
      url: "https://example.com/login",
      timeout_seconds: 90.7,
    });
    expect(result.suspend?.result).toEqual({
      attention: { kind: "login", url: "https://example.com/login" },
      correlation_id: "task-1",
    });
    expect(result.suspend?.response).toBe("扫码授权\n授权后才能读取数据");
    const waited = Date.parse(result.suspend?.deadline ?? "") - before;
    expect(waited).toBeGreaterThanOrEqual(90_000);
    expect(waited).toBeLessThan(90_000 + 60_000);
  });

  it("omits the correlation id when the context has no task", async () => {
    const result = await request(true, undefined, { taskId: undefined });
    expect(result.suspend?.result).toEqual({ attention: { kind: "login" } });
  });

  it.each([
    ["empty title", { title: "  ", reason: "r" }, "title不能为空"],
    ["long title", { title: "标".repeat(41), reason: "r" }, "title 不能超过 40 字"],
    ["empty reason", { title: "t", reason: "" }, "reason不能为空"],
    [
      "relative url",
      { title: "t", reason: "r", url: "example.com" },
      "url 必须是完整的 http 或 https 地址",
    ],
    [
      "ftp url",
      { title: "t", reason: "r", url: "ftp://example.com" },
      "url 必须是完整的 http 或 https 地址",
    ],
    [
      "url with spaces",
      { title: "t", reason: "r", url: "https://a b.com" },
      "url 必须是完整的 http 或 https 地址",
    ],
    [
      "zero timeout",
      { title: "t", reason: "r", timeout_seconds: 0 },
      "timeout_seconds 须为 1 到 86400 之间的秒数",
    ],
    [
      "large timeout",
      { title: "t", reason: "r", timeout_seconds: 86401 },
      "timeout_seconds 须为 1 到 86400 之间的秒数",
    ],
    [
      "text timeout",
      { title: "t", reason: "r", timeout_seconds: "10" },
      "timeout_seconds 须为 1 到 86400 之间的秒数",
    ],
  ])("rejects an %s as invalid input", async (_name, args, message) => {
    const result = await request(true, args);
    expect(result).toEqual({ toolCallId: "call-1", success: false, error: message });
  });

  it("accepts numbers and booleans where the model sends them as text", async () => {
    const result = await request(true, { title: 123, reason: true, timeout_seconds: 1 });
    expect(result.suspend?.response).toBe("123\ntrue");
  });

  it("fails instead of suspending when the platform cannot resume", async () => {
    for (const gate of [false, new Error("config unreachable")]) {
      const result = await request(gate);
      expect(result).toEqual({
        toolCallId: "call-1",
        success: false,
        error: REQUEST_USER_ACTION_UNSUPPORTED_MESSAGE,
      });
    }
  });

  it("registers a definition that asks for a title and a reason", () => {
    const manager = new PluginManager();
    managers.push(manager);
    RequestUserActionPlugin.register(manager, async () => true);
    const definition = manager.getDefinition("request_user_action");
    expect(definition?.toJSON()).toMatchObject({
      name: "request_user_action",
      input_schema: {
        required: ["title", "reason"],
        properties: {
          title: { type: "string" },
          reason: { type: "string" },
          url: { type: "string" },
          timeout_seconds: { type: "number" },
        },
      },
    });
    expect(definition?.description).toContain("挂起");
  });
});

function recordingHandler(
  respond: (
    request: UserInteractionRequest,
    signal: AbortSignal,
  ) => Promise<UserInteractionResponse>,
): { handler: { ask: typeof respond }; requests: UserInteractionRequest[] } {
  const requests: UserInteractionRequest[] = [];
  return {
    requests,
    handler: {
      ask: async (request, signal) => {
        requests.push(request);
        return respond(request, signal);
      },
    },
  };
}

function askUser(
  handler: ConstructorParameters<typeof AskUserPlugin>[0] | undefined,
  args: Record<string, unknown>,
  context: Partial<ToolExecutionContext> = {},
) {
  const manager = new PluginManager();
  managers.push(manager);
  AskUserPlugin.register(manager, handler);
  return {
    manager,
    run: () =>
      manager.execute(
        { ...CONTEXT, ...context },
        ToolCall.fromWire({ id: "call-1", name: "ask_user", arguments: args }),
      ),
  };
}

describe("AskUserPlugin", () => {
  const QUESTIONS = [
    { id: "q1", prompt: "  选择一个  ", options: ["甲", "乙"], multi_select: true },
    { id: "q2", prompt: "补充说明" },
  ];

  it("passes structured questions and images to the handler and returns the answers", async () => {
    const { handler, requests } = recordingHandler(async () => ({
      answers: { q1: ["甲"], q2: ["说明"] },
    }));
    const { run } = askUser(handler, {
      questions: QUESTIONS,
      images: [{ media_type: "image/png", base64_data: "AAAA" }],
      timeout_seconds: 42,
    });
    expect(await run()).toEqual({
      toolCallId: "call-1",
      success: true,
      result: { cancelled: false, answers: { q1: ["甲"], q2: ["说明"] } },
    });
    expect(requests).toEqual([
      {
        flowId: "flow-1",
        sessionId: "session-1",
        runId: "run-1",
        taskId: "task-1",
        questions: [
          { id: "q1", prompt: "选择一个", options: ["甲", "乙"], multiSelect: true },
          { id: "q2", prompt: "补充说明", options: [], multiSelect: false },
        ],
        images: [{ mediaType: "image/png", base64Data: "AAAA" }],
        timeoutSeconds: 42,
      },
    ]);
  });

  it("reports a cancelled dialog and drops unanswered questions", async () => {
    const { handler } = recordingHandler(async () => ({ answers: { q2: ["x"] }, cancelled: true }));
    const { run } = askUser(handler, { questions: QUESTIONS });
    expect(await run()).toEqual({
      toolCallId: "call-1",
      success: true,
      result: { cancelled: true, answers: { q2: ["x"] } },
    });
  });

  it("fails when the user does not answer in time", async () => {
    vi.useFakeTimers();
    try {
      const { handler } = recordingHandler(
        () => new Promise<UserInteractionResponse>(() => undefined),
      );
      const { run } = askUser(handler, { questions: QUESTIONS, timeout_seconds: 30 });
      const waiting = run();
      await vi.advanceTimersByTimeAsync(29_999);
      let settled = false;
      void waiting.then(() => (settled = true));
      await Promise.resolve();
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await waiting).toEqual({
        toolCallId: "call-1",
        success: false,
        error: "User interaction timed out",
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails when the run is cancelled through the abort signal", async () => {
    let seen: AbortSignal | undefined;
    const { handler } = recordingHandler((_request, signal) => {
      seen = signal;
      return new Promise<UserInteractionResponse>(() => undefined);
    });
    const controller = new AbortController();
    const { run } = askUser(handler, { questions: QUESTIONS }, { signal: controller.signal });
    const waiting = run();
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    controller.abort();
    expect(await waiting).toEqual({
      toolCallId: "call-1",
      success: false,
      error: "User interaction cancelled",
    });
    expect(seen?.aborted).toBe(true);
  });

  it("follows the polling cancellation flag when there is no abort signal", async () => {
    let cancelled = false;
    const { handler } = recordingHandler(
      () => new Promise<UserInteractionResponse>(() => undefined),
    );
    const { run } = askUser(
      handler,
      { questions: QUESTIONS },
      {
        cancellationRequested: () => cancelled,
      },
    );
    const waiting = run();
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    cancelled = true;
    expect((await waiting).error).toBe("User interaction cancelled");
  });

  it("fails when the run is already cancelled", async () => {
    const { handler } = recordingHandler(async () => ({ answers: {} }));
    const controller = new AbortController();
    controller.abort();
    const { run } = askUser(handler, { questions: QUESTIONS }, { signal: controller.signal });
    expect((await run()).error).toBe("User interaction cancelled");
  });

  it("returns the handler's failure as the tool error", async () => {
    const { run } = askUser(
      {
        ask: async () => {
          throw new Error("dialog unavailable");
        },
      },
      { questions: QUESTIONS },
    );
    expect(await run()).toEqual({
      toolCallId: "call-1",
      success: false,
      error: redact(new Error("dialog unavailable")),
    });
  });

  it.each([
    ["no questions", {}, "ask_user requires 1 to 10 questions"],
    [
      "eleven questions",
      { questions: Array.from({ length: 11 }, (_, i) => ({ id: `q${i}`, prompt: "p" })) },
      "ask_user requires 1 to 10 questions",
    ],
    ["a non-object question", { questions: ["q"] }, "Invalid question"],
    [
      "an invalid id",
      { questions: [{ id: "bad id", prompt: "p" }] },
      "Invalid or duplicate question",
    ],
    [
      "a duplicate id",
      {
        questions: [
          { id: "q", prompt: "p" },
          { id: "q", prompt: "p" },
        ],
      },
      "Invalid or duplicate question",
    ],
    ["an empty prompt", { questions: [{ id: "q", prompt: " " }] }, "Invalid or duplicate question"],
    [
      "a long prompt",
      { questions: [{ id: "q", prompt: "p".repeat(4001) }] },
      "Invalid or duplicate question",
    ],
    [
      "a non-array option list",
      { questions: [{ id: "q", prompt: "p", options: "a" }] },
      "Too many question options",
    ],
    [
      "a long option",
      { questions: [{ id: "q", prompt: "p", options: ["x".repeat(501)] }] },
      "Question option is too long",
    ],
    [
      "five images",
      { questions: QUESTIONS, images: Array.from({ length: 5 }, () => ({})) },
      "Too many interaction images",
    ],
    [
      "a text image",
      { questions: QUESTIONS, images: [{ media_type: "text/plain", base64_data: "AA" }] },
      "Unsupported interaction image",
    ],
    [
      "an empty image",
      { questions: QUESTIONS, images: [{ media_type: "image/png", base64_data: " " }] },
      "Unsupported interaction image",
    ],
    [
      "large images",
      {
        questions: QUESTIONS,
        images: [{ media_type: "image/png", base64_data: "A".repeat(2_000_001) }],
      },
      "Interaction images are too large",
    ],
    ["no timeout", { questions: QUESTIONS, timeout_seconds: 0 }, "Invalid interaction timeout"],
    [
      "a fractional timeout",
      { questions: QUESTIONS, timeout_seconds: 1.5 },
      "Invalid interaction timeout",
    ],
    [
      "a long timeout",
      { questions: QUESTIONS, timeout_seconds: 1801 },
      "Invalid interaction timeout",
    ],
  ])("rejects %s", async (_name, args, error) => {
    const { handler } = recordingHandler(async () => ({ answers: {} }));
    const { run } = askUser(handler, args);
    expect(await run(), _name).toEqual({
      toolCallId: "call-1",
      success: false,
      error: redact(new RangeError(error)),
    });
  });

  it.each([
    [
      "an unknown question",
      { answers: { other: ["x"] } },
      "Interaction response contains an unknown question or too many answers",
    ],
    [
      "too many answers",
      { answers: { q2: Array.from({ length: 21 }, () => "x") } },
      "Interaction response contains an unknown question or too many answers",
    ],
    [
      "a long answer",
      { answers: { q2: ["x".repeat(4001)] } },
      "Interaction answer exceeds the length limit",
    ],
    [
      "a large response",
      {
        answers: { q1: Array.from({ length: 16 }, () => "x".repeat(4000)), q2: ["x".repeat(4000)] },
      },
      "Interaction response is too large",
    ],
  ])("rejects a response with %s", async (_name, response, error) => {
    const { run } = askUser(
      { ask: async () => ({ ...response, cancelled: false }) },
      {
        questions: QUESTIONS,
      },
    );
    expect(await run(), _name).toEqual({
      toolCallId: "call-1",
      success: false,
      error: redact(new RangeError(error)),
    });
  });

  it("is not registered without a handler", () => {
    const { manager } = askUser(undefined, { questions: QUESTIONS });
    expect(manager.getDefinition("ask_user")).toBeUndefined();
  });

  it("registers a definition that asks for questions", () => {
    const { manager } = askUser({ ask: async () => ({ answers: {} }) }, { questions: QUESTIONS });
    expect(manager.getDefinition("ask_user")?.toJSON()).toMatchObject({
      name: "ask_user",
      input_schema: { required: ["questions"] },
    });
  });
});

describe("SessionContextPlugin", () => {
  it("returns the session identity, sorted tools and the Flow metadata", async () => {
    const metadata = {
      name: "Flow",
      tools: [{ name: "b" }, { name: "a" }],
    };
    const manager = new PluginManager();
    managers.push(manager);
    let calls = 0;
    SessionContextPlugin.register(manager, async () => {
      calls += 1;
      return FlowMetadata.fromWire(metadata);
    });
    const result = await manager.execute(
      CONTEXT,
      ToolCall.fromWire({ id: "call-1", name: "session_context", arguments: {} }),
    );
    expect(result).toEqual({
      toolCallId: "call-1",
      success: true,
      result: {
        flow_id: "flow-1",
        session_id: "session-1",
        run_id: "run-1",
        task_id: "task-1",
        message_id: "message-1",
        request_mode: "auto",
        capabilities: { model: "m", client: "cli" },
        allowed_tools: ["a", "b"],
        flow_metadata: metadata,
      },
    });
    expect(manager.getDefinition("session_context")?.name).toBe("session_context");
    expect(calls).toBe(1);
  });

  it("fails when the metadata cannot be read and reports missing identity fields", async () => {
    const manager = new PluginManager();
    managers.push(manager);
    SessionContextPlugin.register(manager, async () => {
      throw new Error("metadata unavailable");
    });
    const result = await manager.execute(
      { sessionId: "session-1" },
      ToolCall.fromWire({ id: "call-1", name: "session_context", arguments: {} }),
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain("metadata unavailable");
  });
});

describe("TaiyiAgent user interaction", () => {
  it("registers ask_user, request_user_action and session_context only when configured", () => {
    const options = { baseUrl: "https://example.invalid", apiKey: "k" } as const;
    const names = (init: Record<string, unknown>): string[] => {
      const agent = new TaiyiAgent({ ...options, ...init });
      agents.push(agent);
      return ["ask_user", "request_user_action", "session_context"].filter(
        (name) => agent.plugins.getDefinition(name) !== undefined,
      );
    };
    const handler = { ask: async (): Promise<UserInteractionResponse> => ({ answers: {} }) };
    expect(names({ enableBuiltinTools: false })).toEqual([]);
    expect(names({})).toEqual(["session_context"]);
    expect(names({ userInteractionHandler: handler })).toEqual(["ask_user", "session_context"]);
    expect(names({ enableRequestUserAction: true })).toEqual([
      "request_user_action",
      "session_context",
    ]);
  });

  it.each([
    ["an explicit flag", { feature_flags: { support_suspend: true } }, true],
    ["a missing flag", {}, false],
    ["a flag that is not boolean", { feature_flags: { support_suspend: "true" } }, false],
  ])(
    "reads suspend support from the service configuration with %s",
    async (_name, config, expected) => {
      const server = await startServer(async (request, response) => {
        await readText(request);
        response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(config));
      });
      servers.push(server);
      const agent = new TaiyiAgent({ baseUrl: server.url, apiKey: "k" });
      agents.push(agent);
      expect(await agent.supportSuspend()).toBe(expected);
    },
  );

  it("reads suspend support as false when the platform cannot be reached", async () => {
    const server = await startServer(async (request) => {
      await readText(request);
      request.socket.destroy();
    });
    servers.push(server);
    const agent = new TaiyiAgent({ baseUrl: server.url, apiKey: "k" });
    agents.push(agent);
    expect(await agent.supportSuspend()).toBe(false);
  });
});
