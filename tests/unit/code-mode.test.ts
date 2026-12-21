import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  type AgentSession,
  ChatRequest,
  CodeModeError,
  CodeModePlugin,
  CodeModeToolClient,
  type CodeModeServerTool,
  type CodeModeSubCallReport,
  type CodeModeToolCallRequest,
  PermissionDecision,
  PermissionPolicy,
  type PermissionHook,
  resolveCodeModeEnabled,
  RUN_CODE_TOOL_NAME,
  TaiyiAgent,
  ToolCall,
  ToolDispatcher,
  ToolResult,
  toolDefinition,
} from "../../src/index.js";
import {
  appendCodeModeInstructions,
  buildCodeModeInstructions,
  buildScriptClientToolName,
  codeModeAvailableTools,
  computeCodeModeScriptTimeoutMs,
  filterCodeModeDirectTools,
  isCodeModeDirectToolName,
  normalizeCodeModeResult,
  runCodeToolDefinition,
  summarizeCodeModeReportArgs,
} from "../../src/tools/code-mode.js";
import { PluginManager, type ToolExecutionContext } from "../../src/plugins/manager.js";
import { EventType } from "../../src/models/constants.js";
import { StreamEvent } from "../../src/models/stream-event.js";

vi.mock("node:child_process", () => ({ execFile: vi.fn() }));

const temporary: string[] = [];
const agents: TaiyiAgent[] = [];

afterEach(async () => {
  vi.mocked(execFile).mockReset();
  await Promise.all(agents.splice(0).map((agent) => agent.close()));
  temporary.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true }));
});

function temporaryDir(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "taiyiflow-code-mode-"));
  temporary.push(directory);
  return directory;
}

function toolCall(
  code: string,
  init: { timeout?: number; timeoutSeconds?: number; runId?: string } = {},
): ToolCall {
  return ToolCall.fromWire({
    id: "call-1",
    name: RUN_CODE_TOOL_NAME,
    arguments: { code, ...(init.timeout === undefined ? {} : { timeout: init.timeout }) },
    run_id: init.runId,
    timeout_seconds: init.timeoutSeconds,
  });
}

class RecordingClient extends CodeModeToolClient {
  readonly calls: CodeModeToolCallRequest[] = [];
  readonly reports: CodeModeSubCallReport[] = [];
  toolResult: unknown = { ok: true };

  constructor() {
    super({} as never);
  }

  override async list(): Promise<CodeModeServerTool[]> {
    return [];
  }

  override async call(request: CodeModeToolCallRequest) {
    this.calls.push(request);
    return this.toolResult;
  }

  override async reportSubCalls(report: CodeModeSubCallReport) {
    this.reports.push(report);
  }
}

interface Harness {
  readonly dispatcher: ToolDispatcher;
  readonly client: RecordingClient;
  readonly dispatched: ToolCall[];
  readonly context: ToolExecutionContext;
}

/** A `run_code` call wired to a dispatcher the way `TaiyiAgent.dispatchToolEvent` does it. */
function harness(
  init: {
    plugins?: (manager: PluginManager) => void;
    groups?: Record<string, readonly unknown[]>;
    permissionHooks?: readonly PermissionHook[];
    signal?: AbortSignal;
    allowedTools?: string[];
    client?: RecordingClient;
    policy?: PermissionPolicy;
  } = {},
): Harness {
  const manager = new PluginManager();
  const client = init.client ?? new RecordingClient();
  const groups = init.groups ?? {};
  const dispatched: ToolCall[] = [];
  const dispatcher = new ToolDispatcher(manager, {
    permissionPolicy: init.policy ?? PermissionPolicy.AUTO,
  });
  const context: ToolExecutionContext = {
    sessionId: "session-1",
    runId: "run-1",
    flowId: "flow-1",
    signal: init.signal,
    allowedTools: init.allowedTools === undefined ? undefined : new Set(init.allowedTools),
    dispatchScriptCall: (call) => {
      dispatched.push(call);
      return dispatcher.dispatch(context, call, {
        permissionHooks: init.permissionHooks ?? [],
        preApproved: true,
      });
    },
  };
  CodeModePlugin.register(manager, {
    client,
    clientToolGroups: () => groups,
  });
  init.plugins?.(manager);
  return { dispatcher, client, dispatched, context };
}

async function run(h: Harness, call: ToolCall): Promise<ToolResult> {
  return h.dispatcher.dispatch(h.context, call);
}

describe("code mode definitions", () => {
  it("declares run_code as a waiting tool and keeps only the direct tools in the supply", () => {
    const definition = runCodeToolDefinition();
    expect(definition).toMatchObject({
      name: "run_code",
      waiting_for_response: true,
      input_schema: { required: ["code"], additionalProperties: false },
    });
    expect(
      toolDefinition("x", "d", {}, { extras: { waiting_for_response: true } }).toJSON(),
    ).toEqual({
      name: "x",
      description: "d",
      input_schema: expect.any(Object),
      waiting_for_response: true,
    });

    expect(isCodeModeDirectToolName("run_code")).toBe(true);
    expect(isCodeModeDirectToolName("schedule_list")).toBe(true);
    expect(isCodeModeDirectToolName("shell_exec")).toBe(false);

    const servers = {
      local: [
        { name: "run_code", input_schema: { type: "object" } },
        { name: "shell_exec" },
        { name: "ask_user" },
        { name: "schedule_create" },
        { name: "read_file" },
      ],
      docs: [{ name: "search" }],
    };
    expect(filterCodeModeDirectTools(servers)).toEqual({
      local: [
        { name: "run_code", input_schema: { type: "object" } },
        { name: "ask_user" },
        { name: "schedule_create" },
      ],
    });
    expect(filterCodeModeDirectTools({ local: [{ name: "shell_exec" }] })).toEqual({});

    expect(buildScriptClientToolName("local", "read_file")).toBe("c_local_read_file");
    expect(buildScriptClientToolName("my-docs", "full-text")).toBe("c_my_docs_full_text");
    expect(codeModeAvailableTools(servers)).toEqual([
      "c_docs_search",
      "c_local_run_code",
      "c_local_shell_exec",
      "c_local_ask_user",
      "c_local_schedule_create",
      "c_local_read_file",
    ]);
  });

  it("resolves the session override against the default", () => {
    expect(resolveCodeModeEnabled(false, "on")).toBe(true);
    expect(resolveCodeModeEnabled(true, "off")).toBe(false);
    expect(resolveCodeModeEnabled(true, undefined)).toBe(true);
    expect(resolveCodeModeEnabled(false, undefined)).toBe(false);
  });

  it("computes the script budget from the server run timeout", () => {
    expect(computeCodeModeScriptTimeoutMs(undefined, 600_000)).toBe(600_000);
    expect(computeCodeModeScriptTimeoutMs(120, 600_000)).toBe(90_000);
    expect(computeCodeModeScriptTimeoutMs(20, 600_000)).toBe(1000);
    expect(computeCodeModeScriptTimeoutMs(1200, 30_000)).toBe(30_000);
  });
});

describe("code mode instructions", () => {
  const serverTools = [
    { name: "p_search", description: "服务端搜索", parameters: { q: { type: "string" } } },
  ];
  const clientTools = {
    local: [
      { name: "run_code", description: "执行脚本", input_schema: { type: "object" } },
      { name: "read_file", description: "读文件", input_schema: { path: { type: "string" } } },
      { name: "shell_exec", description: "Shell", inputSchema: undefined },
    ],
    docs: [{ name: "search", description: "搜索文档", parameters: { q: { type: "string" } } }],
  };

  it("lists the script-callable client tools and the server tools", () => {
    const text = buildCodeModeInstructions(serverTools, clientTools);
    expect(text.startsWith("## 代码模式\n")).toBe(true);
    expect(text).toContain("await $`ls -la`.text()");
    expect(text).toContain(
      "- 目标达成即 return；ask_user、run_subtask、switch_to_agent 等对话控制工具不能在脚本里调用，需要时直接调用。",
    );
    expect(text).toContain("### 脚本可调的客户端工具");
    expect(text).toContain('- c_docs_search：搜索文档（参数：{"q":{"type":"string"}}）');
    expect(text).toContain('- c_local_read_file：读文件（参数：{"path":{"type":"string"}}）');
    expect(text).toContain("- c_local_shell_exec：Shell\n");
    expect(text).not.toContain("c_local_run_code：");
    const lines = text.split("\n");
    expect(
      lines.indexOf('- c_docs_search：搜索文档（参数：{"q":{"type":"string"}}）'),
    ).toBeLessThan(
      lines.indexOf('- c_local_read_file：读文件（参数：{"path":{"type":"string"}}）'),
    );
    expect(text).toContain(
      '### 可调的服务端工具\n- p_search：服务端搜索（参数：{"q":{"type":"string"}}）',
    );
    expect(text).not.toContain("当前没有可调的服务端工具。");
    expect(buildCodeModeInstructions([], clientTools)).toContain("当前没有可调的服务端工具。");
    expect(buildCodeModeInstructions([], {}).includes("### 脚本可调的客户端工具")).toBe(false);
    expect(buildCodeModeInstructions(serverTools, clientTools, true)).toContain(
      "- 目标达成即 return；当前可用的定时任务等对话控制工具不能在脚本里调用，需要时直接调用。",
    );
  });

  it("adds the code-mode layer to text, package and absent instructions", () => {
    const pkg = appendCodeModeInstructions(undefined, "content-a") as Record<string, unknown>;
    expect(pkg).toEqual({
      layers: [{ scope: "code_mode", file_path: "code-mode", content: "content-a", priority: 14 }],
      merged: "[Instructions from code-mode (code_mode, priority 14)]\ncontent-a",
    });
    const withText = appendCodeModeInstructions("base", "content-a") as Record<string, unknown>;
    expect(withText["merged"]).toBe(
      "base\n\n[Instructions from code-mode (code_mode, priority 14)]\ncontent-a",
    );
    const twice = appendCodeModeInstructions(withText, "content-b") as Record<string, unknown>;
    expect((twice["layers"] as unknown[]).length).toBe(2);
    expect((withText["layers"] as unknown[]).length).toBe(1);
    expect(twice["merged"]).toBe(
      "base\n\n[Instructions from code-mode (code_mode, priority 14)]\ncontent-a\n\n[Instructions from code-mode (code_mode, priority 14)]\ncontent-b",
    );
  });
});

describe("code mode results", () => {
  it("keeps small values and truncates oversized ones", () => {
    expect(normalizeCodeModeResult({ a: 1 })).toEqual({ a: 1 });
    expect(normalizeCodeModeResult(undefined)).toBeNull();
    const long = "x".repeat(70_000);
    expect(normalizeCodeModeResult(long)).toEqual({
      text: "x".repeat(65_536),
      truncated: true,
      max_bytes: 65_536,
    });
    const wide = "中".repeat(30_000);
    const truncated = normalizeCodeModeResult(wide) as { text: string; truncated: boolean };
    expect(truncated.truncated).toBe(true);
    expect(Buffer.byteLength(truncated.text, "utf8")).toBeLessThanOrEqual(65_536);
    expect(() =>
      normalizeCodeModeResult({
        get bad() {
          throw new Error("x");
        },
      }),
    ).toThrow(CodeModeError);
  });

  it("summarizes oversized report arguments", () => {
    expect(summarizeCodeModeReportArgs({ a: 1 })).toEqual({ a: 1 });
    const big = summarizeCodeModeReportArgs({ code: "y".repeat(5000) }) as { _truncated: string };
    expect(big._truncated.length).toBe(2000);
  });
});

describe("run_code", () => {
  it("runs the script helpers through the dispatcher and reports the sub-calls first", async () => {
    const order: string[] = [];
    const client = new RecordingClient();
    client.toolResult = { hits: 2 };
    const h = harness({
      client,
      allowedTools: ["c_local_read_file", "c_local_shell_exec", "c_local_run_code"],
      plugins: (manager) => {
        manager.register("read_file", (_context, call) => {
          order.push(`read:${String(call.arguments && (call.arguments as { path: string }).path)}`);
          return ToolResult.ok(call.id, { content: "hello" });
        });
        manager.register("shell_exec", (_context, call) => {
          order.push(`shell:${(call.arguments as { command: string }).command}`);
          return ToolResult.ok(call.id, { output: "ok", exitCode: 0 });
        });
      },
    });
    client.reportSubCalls = async (report) => {
      order.push("report");
      client.reports.push(report);
    };
    const result = await run(
      h,
      toolCall(
        `
        const file = await read("/tmp/a.txt");
        const out = await $\`echo \${file.content}\`.text();
        const direct = await call("c_local_read_file", { path: "/tmp/b.txt" });
        return { file, out, direct };
      `,
        { timeoutSeconds: 120 },
      ),
    );
    expect(result.success).toBe(true);
    expect(result.result).toEqual({
      file: { content: "hello" },
      out: "ok",
      direct: { content: "hello" },
    });
    expect(order).toEqual(["read:/tmp/a.txt", "shell:echo 'hello'", "read:/tmp/b.txt", "report"]);
    expect(h.dispatched.map((call) => call.name)).toEqual(["read_file", "shell_exec", "read_file"]);

    expect(client.reports).toHaveLength(1);
    expect(client.reports[0]).toMatchObject({
      flowId: "flow-1",
      sessionId: "session-1",
      runId: "run-1",
      callId: "call-1",
    });
    expect(client.reports[0]?.subCalls).toEqual([
      expect.objectContaining({
        subCallId: "1",
        name: "read_file",
        arguments: { path: "/tmp/a.txt" },
        status: "success",
      }),
      expect.objectContaining({
        subCallId: "2",
        name: "shell_exec",
        arguments: { command: "echo 'hello'" },
        status: "success",
      }),
      expect.objectContaining({
        subCallId: "3",
        name: "c_local_read_file",
        arguments: { path: "/tmp/b.txt" },
        status: "success",
      }),
    ]);
    expect(client.reports[0]?.subCalls.every((sub) => sub.durationMs >= 0)).toBe(true);
  });

  it("fails on a rejected tool call and records the error in the report", async () => {
    const client = new RecordingClient();
    const h = harness({
      client,
      plugins: (manager) => {
        manager.register("write_file", (_context, call) =>
          ToolResult.fail(call.id, "denied by policy"),
        );
      },
    });
    const result = await run(h, toolCall(`await write("/tmp/a.txt", "x"); return "never";`));
    expect(result).toEqual({
      toolCallId: "call-1",
      success: false,
      error: "代码模式脚本执行失败： denied by policy",
    });
    expect(client.reports[0]?.subCalls).toEqual([
      expect.objectContaining({ name: "write_file", status: "error", error: "denied by policy" }),
    ]);
  });

  it("rejects missing, oversized and syntactically invalid scripts", async () => {
    const h = harness();
    expect(await run(h, ToolCall.fromWire({ id: "c", name: "run_code", arguments: {} }))).toEqual({
      toolCallId: "c",
      success: false,
      error: "run_code 缺少 code",
    });
    const oversized = await run(h, toolCall("x".repeat(128 * 1024 + 1)));
    expect(oversized.error).toBe("run_code 脚本超过 131072 字节限制");
    const invalid = await run(h, toolCall("return {"));
    expect(invalid.error).toMatch(/^代码模式脚本执行失败： /);
  });

  it("refuses the dialogue control tools and the outer tool inside a script", async () => {
    const names = ["run_code", "ask_user", "run_subtask", "schedule_list", "c_local_schedule_list"];
    for (const name of names) {
      const h = harness();
      const result = await run(h, toolCall(`return await call(${JSON.stringify(name)}, {});`));
      expect(result.error).toBe(`代码模式脚本执行失败： 代码模式脚本禁止调用对话控制工具: ${name}`);
      expect(h.dispatched).toEqual([]);
    }
    const last = harness();
    const missing = await run(last, toolCall('return await call("", {});'));
    expect(missing.error).toBe("代码模式脚本执行失败： call 缺少工具名");
    const invalidName = await run(last, toolCall('return await call("bad-name", {});'));
    expect(invalidName.error).toBe("代码模式脚本执行失败： 本机工具名无效: bad-name");
    const unknown = await run(last, toolCall('return await call("c_docs_missing", {});'));
    expect(unknown.error).toBe("代码模式脚本执行失败： 未知的代码模式客户端工具: c_docs_missing");
    expect(last.dispatched).toEqual([]);
  });

  it("caps the script at 200 tool calls and 3 concurrent calls", async () => {
    let active = 0;
    let peak = 0;
    const h = harness({
      plugins: (manager) => {
        manager.register("read_file", async (_context, call) => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((resolve) => setTimeout(resolve, 2));
          active -= 1;
          return ToolResult.ok(call.id, { path: (call.arguments as { path: string }).path });
        });
      },
    });
    const ok = await run(
      h,
      toolCall(
        `return (await Promise.all(Array.from({ length: 12 }, (_, i) => read("/" + i)))).length;`,
      ),
    );
    expect(ok.result).toBe(12);
    expect(peak).toBeLessThanOrEqual(3);
    const over = await run(
      h,
      toolCall(`let n = 0; for (let i = 0; i < 201; i++) { await read("/" + i); n++; } return n;`),
    );
    expect(over.error).toBe("代码模式脚本执行失败： 代码模式脚本工具调用超过 200 次限制");
  });

  it("throws on a non-zero shell exit and offers .nothrow()", async () => {
    const h = harness({
      plugins: (manager) => {
        manager.register("shell_exec", (_context, call) =>
          ToolResult.ok(call.id, {
            output: (call.arguments as { command: string }).command,
            exitCode:
              call.arguments && (call.arguments as { command: string }).command.includes("bad")
                ? 2
                : 0,
          }),
        );
      },
    });
    const result = await run(
      h,
      toolCall(`
        const good = await $\`echo hi\`.text();
        let failed = "";
        try { await $\`bad cmd\`.text(); } catch (error) { failed = error.message; }
        const ignored = await $\`bad cmd\`.nothrow();
        const lines = await $\`a b\`.lines();
        return { good, failed, ignored, lines };
      `),
    );
    expect(result.result).toEqual({
      good: "echo hi",
      failed: "命令退出码 2：bad cmd",
      ignored: "bad cmd",
      lines: ["a b"],
    });
  });

  it("calls server tools directly and leaves them out of the sub-call report", async () => {
    const client = new RecordingClient();
    client.toolResult = { answer: 42 };
    const h = harness({ client });
    const result = await run(h, toolCall(`return await call("p_search", { q: "x" });`));
    expect(result.result).toEqual({ answer: 42 });
    expect(client.calls).toHaveLength(1);
    expect(client.calls[0]).toMatchObject({
      flowId: "flow-1",
      sessionId: "session-1",
      runId: "run-1",
      callId: "call-1",
      name: "p_search",
      arguments: { q: "x" },
    });
    expect(client.calls[0]?.subCallId).toMatch(/^[0-9a-f-]{36}$/);
    expect(client.reports).toEqual([]);
  });

  it("resolves other client tool groups by their script name", async () => {
    const h = harness({
      groups: { "my-docs": [{ name: "full-text", description: "搜索" }] },
      plugins: (manager) => {
        manager.register("c_my-docs_full-text", (_context, call) =>
          ToolResult.ok(call.id, { found: (call.arguments as { q: string }).q }),
        );
      },
    });
    const result = await run(h, toolCall(`return await call("c_my_docs_full_text", { q: "x" });`));
    expect(result.result).toEqual({ found: "x" });
  });

  it("times out the script", async () => {
    const h = harness();
    const timeout = await run(
      h,
      toolCall(`await new Promise(() => {}); return 1;`, { timeout: 1 }),
    );
    expect(timeout.error).toBe("代码模式脚本执行超时");
  });

  it("cancels the script with the run signal", async () => {
    const controller = new AbortController();
    const cancelled = harness({ signal: controller.signal });
    const pending = run(cancelled, toolCall(`await new Promise(() => {}); return 1;`));
    controller.abort();
    expect((await pending).error).toBe("代码模式脚本已取消");
  });

  it("keeps the ASK decision for the outer call but pre-approves the script's own calls", async () => {
    const decisions: string[] = [];
    const hook: PermissionHook = {
      onPermission() {
        return PermissionDecision.ASK;
      },
      evaluate(_sessionId, call) {
        decisions.push(call.name);
        return {
          decision: call.name === "write_file" ? PermissionDecision.DENY : PermissionDecision.ASK,
        };
      },
    };
    const h = harness({
      policy: PermissionPolicy.CONFIRM,
      permissionHooks: [hook],
      plugins: (manager) => {
        manager.register("read_file", (_context, call) => ToolResult.ok(call.id, "read"));
        manager.register("write_file", (_context, call) => ToolResult.ok(call.id, "written"));
      },
    });
    const outerPending = h.dispatcher.dispatch(
      h.context,
      toolCall(`const a = await read("/a"); try { await write("/b", "x"); } catch {} return a;`),
      {
        permissionHooks: [hook],
      },
    );
    await vi.waitFor(() => expect(h.dispatcher.approvals.hasPending("session-1")).toBe(true));
    expect(decisions).toEqual([]);
    h.dispatcher.approvals.approve("call-1");
    await vi.waitFor(() => expect(decisions).toEqual(["run_code"]));
    h.dispatcher.approvals.approve("call-1");
    const outer = await outerPending;
    expect(outer).toEqual({ toolCallId: "call-1", success: true, result: "read" });
    expect(decisions.slice(1)).toEqual(["read_file", "write_file"]);
  });
});

describe("agent code mode supply", () => {
  function probeNothing(): void {
    vi.mocked(execFile).mockImplementation(((_name: string, ...rest: unknown[]) => {
      const callback = rest[rest.length - 1] as (
        error: Error | null,
        result: { stdout: string; stderr: string },
      ) => void;
      callback(new Error("not found"), { stdout: "", stderr: "" });
    }) as never);
  }

  function createAgent(init: { codeModeEnabled?: boolean; enableBuiltinTools?: boolean } = {}) {
    const agent = new TaiyiAgent({
      baseUrl: "https://example.invalid",
      flowId: "flow-1",
      apiKey: "test-key",
      enableBuiltinTools: init.enableBuiltinTools ?? true,
      codeModeEnabled: init.codeModeEnabled,
      workspace: temporaryDir(),
      clientKind: "agentbot",
    });
    agents.push(agent);
    return agent;
  }

  function request(init: { agent?: boolean; parentId?: string } = {}): ChatRequest {
    return ChatRequest.fromWire({
      input_value: "hello",
      session_id: "session-1",
      execution_mode: "start",
      request_type: init.agent === false ? undefined : "agent",
      parent_id: init.parentId,
      knowledge_scopes: ["kb-1"],
      client_instructions: "base",
    });
  }

  it("narrows the supply to the direct tools and adds the script catalog", async () => {
    probeNothing();
    const agent = createAgent({ codeModeEnabled: true });
    const gets: { path: string; params: Record<string, unknown> }[] = [];
    vi.spyOn(agent.rest, "get").mockImplementation(async (path, options) => {
      gets.push({ path, params: options?.params ?? {} });
      if (path === "/api/v1/agents/client/tool/list") {
        return {
          code: 0,
          tools: [
            { name: "p_search", description: "服务端搜索", parameters: { q: { type: "string" } } },
          ],
        };
      }
      return {};
    });
    const session = agent.createSession({ sessionId: "session-1" }) as AgentSession;
    const chat = request();
    session.runContext.begin(chat);
    await agent.prepareToolSupply(session as never, chat);

    const servers = chat.clientMcpServers as Record<string, Record<string, unknown>[]>;
    const local = servers["local"] ?? [];
    expect(local.map((tool) => tool["name"])).toEqual(["run_code"]);
    expect(local[0]).toMatchObject({ waiting_for_response: true });
    expect(Object.keys(servers)).toEqual(["local"]);
    const available = (chat.availableTools as string[]).slice().sort();
    expect(available).toContain("c_local_run_code");
    expect(available).toContain("c_local_read_file");
    expect(available).toContain("c_local_shell_exec");
    expect(available).toContain("c_local_write_file");

    const instructions = chat.clientInstructions as Record<string, unknown>;
    const layers = instructions["layers"] as { scope: string; content: string }[];
    expect(layers).toHaveLength(1);
    const content = layers[0]?.content ?? "";
    expect(instructions["merged"]).toBe(
      "base\n\n[Instructions from code-mode (code_mode, priority 14)]\n" + content,
    );
    expect(layers[0]).toMatchObject({ scope: "code_mode", file_path: "code-mode", priority: 14 });
    expect(content).toContain(
      '### 可调的服务端工具\n- p_search：服务端搜索（参数：{"q":{"type":"string"}}）',
    );
    expect(content).toContain("- c_local_shell_exec：");

    const discovery = gets.filter((get) => get.path === "/api/v1/agents/client/tool/list");
    expect(discovery).toHaveLength(1);
    expect(discovery[0]?.params).toMatchObject({
      flow_id: "flow-1",
      session_id: "session-1",
      client_type: "device",
      knowledge_scopes: ["kb-1"],
    });
    const clientTools = discovery[0]?.params["client_tools"] as string[];
    expect(clientTools).toContain("c_local_read_file");
    expect(clientTools).not.toContain("c_local_ask_user");
  });

  it("hides run_code while code mode is off and lets a session switch it on", async () => {
    probeNothing();
    const agent = createAgent();
    vi.spyOn(agent.rest, "get").mockResolvedValue({ code: 0, tools: [] });
    const session = agent.createSession({ sessionId: "session-1" }) as AgentSession;
    const chat = request();
    session.runContext.begin(chat);
    await agent.prepareToolSupply(session as never, chat);
    const servers = chat.clientMcpServers as Record<string, Record<string, unknown>[]>;
    expect(servers["local"]?.some((tool) => tool["name"] === "run_code")).toBe(false);
    expect(JSON.stringify(chat.availableTools)).not.toContain("run_code");
    expect(chat.clientInstructions).toBe("base");

    session.codeModeOverride = "on";
    const enabled = request();
    await agent.prepareToolSupply(session as never, enabled);
    const enabledServers = enabled.clientMcpServers as Record<string, Record<string, unknown>[]>;
    expect(enabledServers["local"]?.some((tool) => tool["name"] === "run_code")).toBe(true);
    expect(enabledServers["local"]?.some((tool) => tool["name"] === "shell_exec")).toBe(false);
    expect((enabled.clientInstructions as Record<string, unknown>)["layers"]).toHaveLength(1);

    session.codeModeOverride = "off";
    const disabled = request();
    await agent.prepareToolSupply(session as never, disabled);
    expect(
      (disabled.clientMcpServers as Record<string, Record<string, unknown>[]>)["local"]?.some(
        (tool) => tool["name"] === "shell_exec",
      ) ?? false,
    ).toBe(true);
    expect(() => {
      session.codeModeOverride = "maybe" as never;
    }).toThrow(RangeError);
  });

  it("applies only to agent requests and tolerates a failed tool discovery", async () => {
    probeNothing();
    const agent = createAgent({ codeModeEnabled: true });
    vi.spyOn(agent.rest, "get").mockImplementation((path: string) =>
      path === "/api/v1/agents/client/tool/list"
        ? Promise.reject(new Error("offline"))
        : Promise.resolve({}),
    );
    const session = agent.createSession({ sessionId: "session-1" }) as AgentSession;
    const chat = request({ agent: false });
    session.runContext.begin(chat);
    await agent.prepareToolSupply(session as never, chat);
    expect(
      (chat.clientMcpServers as Record<string, Record<string, unknown>[]>)["local"]?.some(
        (tool) => tool["name"] === "shell_exec",
      ) ?? false,
    ).toBe(true);
    expect(chat.clientInstructions).toBe("base");

    const agentRequest = request({ parentId: "run-parent" });
    await agent.prepareToolSupply(session as never, agentRequest);
    const layers = (agentRequest.clientInstructions as { layers: { content: string }[] }).layers;
    const content = layers[0]?.content ?? "";
    expect(content).toContain("当前没有可调的服务端工具。");
    expect(content).toContain(
      "- 目标达成即 return；当前可用的定时任务等对话控制工具不能在脚本里调用，需要时直接调用。",
    );
  });
});

describe("tool events", () => {
  it("keeps the server run timeout as an extra field of the call", () => {
    const event = new StreamEvent({
      event: EventType.CLIENT_TOOL,
      data: {
        function: { id: "call-9", name: "run_code", arguments: { code: "return 1" } },
        timeout_seconds: 120,
      },
    });
    const call = ToolCall.fromEvent(event, {
      defaultFlowId: "flow-1",
      defaultSessionId: "session-1",
    });
    expect(call.extra?.timeout_seconds).toBe(120);
    const wire = ToolCall.toWire(call) as Record<string, unknown>;
    expect(wire["timeout_seconds"]).toBe(120);
    expect(wire).not.toHaveProperty("extra");
  });
});
