import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatRequest } from "../../src/models/chat-request.js";
import { ToolCall, ToolResult } from "../../src/models/tool.js";
import { StdioMcpManager, StdioMcpPolicy, type StdioMcpServerConfig } from "../../src/mcp/stdio.js";
import {
  FileDelivery,
  MAX_DELIVERED_FILES,
  type FileEntry,
} from "../../src/plugins/delivery.js";
import { PluginManager } from "../../src/plugins/manager.js";
import { READONLY_TOOLS, isMutatingTool, isReadOnlyTool } from "../../src/hooks.js";
import { TaskDispatch } from "../../src/collaboration/models.js";
import {
  AgentSessionTaskHandler,
  runOptionsWire,
  type ScheduleAgent,
} from "../../src/worker/session-tasks.js";
import {
  PlatformMcpConnector,
  buildMcpAuthHeaders,
  type McpListClient,
} from "../../src/worker/platform-mcp.js";
import { readText, startServer, type TestServer } from "../support/server.js";

const directories: string[] = [];
const servers: TestServer[] = [];
const managers: PluginManager[] = [];

afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.close()));
  await Promise.all(servers.splice(0).map((server) => server.close()));
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function temporaryDirectory(prefix: string): string {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  directories.push(directory);
  return directory;
}

class Recorder {
  readonly uploaded: [string, string, string][] = [];

  constructor(private readonly failNames: ReadonlySet<string> = new Set()) {}

  async upload(
    flowId: string,
    sessionId: string,
    file: string,
  ): Promise<{ flowId: string; filePath: string }> {
    const name = path.basename(file);
    if (this.failNames.has(name)) {
      throw new Error(`upload failed for ${name}`);
    }
    this.uploaded.push([flowId, sessionId, file]);
    return { flowId, filePath: `/remote/${name}` };
  }
}

const call = (name: string, args: Record<string, unknown>): ToolCall =>
  ToolCall.fromWire({ id: "call-1", name, arguments: args });

const context = (workspace: string, sessionId = "session-1") => ({
  sessionId,
  flowId: "flow-1",
  workspace,
});

describe("FileDelivery", () => {
  it("collects written files and screenshots, then uploads each once", async () => {
    const workspace = temporaryDirectory("ty-delivery-");
    writeFileSync(path.join(workspace, "report.md"), "done");
    const shotDirectory = path.join(workspace, ".snz1dp", "browser");
    rmSync(shotDirectory, { recursive: true, force: true });
    mkdirSync(shotDirectory, { recursive: true });
    writeFileSync(path.join(shotDirectory, "shot.png"), "png");
    const outside = path.join(path.dirname(workspace), "outside.txt");
    writeFileSync(outside, "x");
    const uploads = new Recorder();
    const delivery = new FileDelivery(uploads.upload.bind(uploads));
    delivery.begin("session-1", "flow-1", workspace);

    const collect = async (name: string, data: Record<string, unknown>): Promise<void> => {
      await delivery.after("session-1", call(name, {}), ToolResult.ok("call-1", data));
    };
    const report = path.join(workspace, "report.md");
    await collect("c_local_write_file", { path: report, written: true });
    await collect("c_local_write_file", { path: outside, written: true });
    await collect("c_local_write_file", { path: report, written: false });
    await collect("c_local_file_edit", { path: report, status: "applied", changed: true });
    await collect("c_local_taiyiflow-in-chrome__screenshot", { path: ".snz1dp/browser/shot.png" });
    await collect("c_local_read_file", { path: report });

    const files = await delivery.flush("session-1");
    expect(files).toEqual([
      { file_path: "/remote/report.md", name: "report.md", size: 4 },
      { file_path: "/remote/shot.png", name: "shot.png", size: 3 },
    ]);
    expect(uploads.uploaded.map(([, , file]) => file)).toEqual([
      report,
      path.join(shotDirectory, "shot.png"),
    ]);
    expect(await delivery.flush("session-1")).toEqual([]);
  });

  it("reuses the remote path of a media upload", async () => {
    const workspace = temporaryDirectory("ty-delivery-");
    const clip = path.join(workspace, "clip.mp4");
    writeFileSync(clip, "video");
    const uploads = new Recorder();
    const delivery = new FileDelivery(uploads.upload.bind(uploads));
    delivery.begin("session-1", "flow-1", workspace);
    await delivery.after(
      "session-1",
      call("c_local_video_understanding", {}),
      ToolResult.ok("call-1", {
        uploaded_files: [{ local_path: clip, remote_path: "/remote/clip.mp4" }],
      }),
    );
    expect(await delivery.flush("session-1")).toEqual([
      { file_path: "/remote/clip.mp4", name: "clip.mp4", size: 5 },
    ]);
    expect(uploads.uploaded).toEqual([]);
  });

  it("caps the delivered files and drops a failed upload", async () => {
    const workspace = temporaryDirectory("ty-delivery-");
    const uploads = new Recorder(new Set(["bad.txt"]));
    const delivery = new FileDelivery(uploads.upload.bind(uploads));
    delivery.begin("session-1", "flow-1", workspace);
    for (let index = 0; index < MAX_DELIVERED_FILES + 2; index += 1) {
      const file = path.join(workspace, `file-${index}.txt`);
      writeFileSync(file, "x");
      await delivery.after(
        "session-1",
        call("c_local_write_file", {}),
        ToolResult.ok("c", { path: file, written: true }),
      );
    }
    writeFileSync(path.join(workspace, "bad.txt"), "bad");
    await delivery.after(
      "session-1",
      call("c_local_write_file", {}),
      ToolResult.ok("c", { path: path.join(workspace, "bad.txt"), written: true }),
    );
    expect((await delivery.flush("session-1")).length).toBe(MAX_DELIVERED_FILES - 0);
    expect(uploads.uploaded.length).toBe(MAX_DELIVERED_FILES);
  });

  it("does not deliver files that leave the workspace through a symbolic link", async () => {
    const workspace = temporaryDirectory("ty-delivery-");
    const outside = temporaryDirectory("ty-delivery-outside-");
    const secret = path.join(outside, "secret.txt");
    writeFileSync(secret, "secret");
    symlinkSync(secret, path.join(workspace, "link.txt"));
    symlinkSync(outside, path.join(workspace, "linked-dir"), "dir");
    const uploads = new Recorder();
    const delivery = new FileDelivery(uploads.upload.bind(uploads));
    delivery.begin("session-1", "flow-1", workspace);

    const result = await delivery.deliver(
      context(workspace),
      ToolCall.fromWire({
        id: "call-1",
        name: "deliver_file",
        arguments: { paths: ["link.txt", "linked-dir/secret.txt"] },
      }),
    );
    const data = result.result as Record<string, unknown>;
    expect(data["delivered"]).toEqual([]);
    expect((data["failed"] as { path: string }[]).map((item) => item.path)).toEqual([
      "link.txt",
      "linked-dir/secret.txt",
    ]);
    for (const reported of [
      path.join(workspace, "link.txt"),
      path.join(workspace, "linked-dir", "secret.txt"),
    ]) {
      await delivery.after(
        "session-1",
        call("c_local_write_file", {}),
        ToolResult.ok("c", { path: reported, written: true }),
      );
    }
    expect(await delivery.flush("session-1")).toEqual([]);
    expect(uploads.uploaded.length).toBe(0);
  });

  it("uploads deliver_file immediately and dedupes with the automatic flush", async () => {
    const workspace = temporaryDirectory("ty-delivery-");
    const target = path.join(workspace, "out.md");
    writeFileSync(target, "hello");
    const uploads = new Recorder();
    const delivery = new FileDelivery(uploads.upload.bind(uploads));
    const plugins = new PluginManager();
    managers.push(plugins);
    delivery.register(plugins);
    expect(plugins.getDefinition("deliver_file")).toBeDefined();
    delivery.begin("session-1", "flow-1", workspace);

    const result = await delivery.deliver(
      context(workspace),
      ToolCall.fromWire({
        id: "call-1",
        name: "deliver_file",
        arguments: { paths: ["out.md", "missing.txt"] },
      }),
    );
    const data = result.result as Record<string, unknown>;
    expect(data["delivered"]).toEqual([{ file_path: "/remote/out.md", name: "out.md", size: 5 }]);
    expect((data["failed"] as { path: string }[]).map((item) => item.path)).toEqual([
      "missing.txt",
    ]);
    expect(uploads.uploaded.length).toBe(1);

    await delivery.after(
      "session-1",
      call("c_local_write_file", {}),
      ToolResult.ok("c", { path: target, written: true }),
    );
    expect((await delivery.flush("session-1")) as FileEntry[]).toEqual([
      { file_path: "/remote/out.md", name: "out.md", size: 5 },
    ]);
    expect(uploads.uploaded.length).toBe(1);
  });

  it("rejects invalid arguments", async () => {
    const workspace = temporaryDirectory("ty-delivery-");
    const delivery = new FileDelivery(new Recorder().upload.bind(new Recorder()));
    expect(
      (await delivery.deliver(context(workspace), call("deliver_file", { paths: [] }))).success,
    ).toBe(false);
    expect(
      (await delivery.deliver({ sessionId: "s" }, call("deliver_file", { paths: ["a"] }))).success,
    ).toBe(false);
  });

  it("is a read-only tool", () => {
    expect(READONLY_TOOLS.has("deliver_file")).toBe(true);
    expect(isMutatingTool("deliver_file")).toBe(false);
    expect(isReadOnlyTool("deliver_file")).toBe(true);
  });
});

function todo(extra: Record<string, unknown> = {}): TaskDispatch {
  return TaskDispatch.fromPayload(
    {
      task_id: "todo-1",
      task_kind: "todo",
      task_type: "task",
      version: 1,
      flow_id: "flow-1",
      prompt: "整理今天的日报",
      request_mode: "agent",
      session_id: "dispatcher",
      child_session_id: "child-1",
      child_run_id: "run-child",
      ...extra,
    },
    "task",
  );
}

class FakeStream implements AsyncIterable<{ event: string; data: Record<string, unknown> }> {
  constructor(
    private readonly onConsume: () => Promise<void>,
    private readonly finish: () => void,
  ) {}

  async *[Symbol.asyncIterator](): AsyncIterator<{ event: string; data: Record<string, unknown> }> {
    await this.onConsume();
    yield { event: "message", data: { chunk: "done" } };
    this.finish();
  }

  async close(): Promise<void> {}
}

function agentFor(delivery: FileDelivery, workspace: string): ScheduleAgent {
  const session = {
    sessionId: "child-1",
    state: "idle" as string,
    runContext: { runId: "run-child", waitingCallIds: [] },
    chat: vi.fn(() =>
      new FakeStream(
        async () => {
          await delivery.after(
            "child-1",
            call("c_local_write_file", {}),
            ToolResult.ok("c1", { path: path.join(workspace, "report.md"), written: true }),
          );
        },
        () => {
          session.state = "done";
        },
      ),
    ),
    async cancel() {},
  };
  const agent = {
    workspace,
    toolHooks: [],
    permissionHooks: [],
    schedules: {},
    execution: {},
    tools: {},
    createSession: () => session,
    sessionStatus: async () => undefined,
    renameSession: async () => undefined,
    resolveFlowId: async () => "flow-1",
    suspendedTools: { listWaiting: async () => [] },
    toolReporter: { flush: async () => [] },
    reconcileDeadLetters: async () => undefined,
    flushResumeReports: async () => undefined,
    close: async () => undefined,
    fileDelivery: delivery,
  };
  return agent as unknown as ScheduleAgent;
}

describe("todo dispatch run options and delivery", () => {
  it("maps run options onto the chat request", () => {
    const wire = ChatRequest.toWire(
      ChatRequest.fromWire({
        input_value: "hi",
        ...runOptionsWire({
          reasoning: true,
          thinking_effort: "high",
          model: " gpt-x ",
          internet_search: false,
          knowledge_scopes: ["kb-1"],
          knowledge_docs: [],
        }),
      }),
    );
    expect(wire).toMatchObject({
      reasoning: true,
      thinking_effort: "high",
      model: "gpt-x",
      internet_search: false,
      knowledge_scopes: ["kb-1"],
    });
    expect(wire).not.toHaveProperty("knowledge_docs");
  });

  it("drops invalid run options", () => {
    expect(
      runOptionsWire({
        reasoning: "yes",
        thinking_effort: "extreme",
        model: " ",
        internet_search: 1,
        knowledge_scopes: ["kb-1", ""],
      }),
    ).toEqual({});
  });

  it("drops a custom model: a background Worker has no desktop tunnel to route it through", () => {
    expect(runOptionsWire({ model: " custom:abc123 ", reasoning: true })).toEqual({ reasoning: true });
  });

  it("parses run options flattened onto command_payload only", () => {
    // The backend writes the options as top-level keys of the dispatch, next to its own fields.
    const options = {
      schema_version: 1,
      prompt: "整理会议纪要",
      request_mode: "agent",
      flow_id: "flow-1",
      reasoning: true,
      model: "gpt-x",
      knowledge_docs: "doc-1",
      knowledge_scopes: ["kb-1"],
    };
    expect(todo({ command_payload: options }).runOptions).toEqual({
      reasoning: true,
      model: "gpt-x",
      knowledge_scopes: ["kb-1"],
    });
    // Options outside command_payload, or nested under run_options, are not read.
    expect(todo({ reasoning: true }).runOptions).toEqual({});
    expect(todo({ command_payload: { run_options: options } }).runOptions).toEqual({});
    expect(todo({ command_payload: { prompt: "x" } }).runOptions).toEqual({});
  });

  it("applies the backend's flattened dispatch fields to the chat request", async () => {
    // Shape the backend actually dispatches: options as top-level keys of command_payload.
    const chats: ChatRequest[] = [];
    const session = {
      sessionId: "child-1",
      state: "idle" as string,
      runContext: { runId: "run-child", waitingCallIds: [] },
      chat: (request: ChatRequest) => {
        chats.push(request);
        return new FakeStream(
          async () => undefined,
          () => {
            session.state = "done";
          },
        );
      },
      async cancel() {},
    };
    const agent = {
      ...agentFor(
        new FileDelivery(new Recorder().upload.bind(new Recorder())),
        temporaryDirectory("ty-options-"),
      ),
      createSession: () => session,
    };
    const handler = new AgentSessionTaskHandler(() => agent as unknown as ScheduleAgent);

    await handler.execute(
      todo({
        command_payload: {
          schema_version: 1,
          prompt: "整理会议纪要",
          request_mode: "agent",
          flow_id: "flow-1",
          notify_on_terminal: true,
          reasoning: true,
          thinking_effort: "high",
          model: "gpt-x",
          internet_search: true,
          knowledge_scopes: ["kb-1"],
        },
      }),
      () => Promise.resolve(),
      new AbortController().signal,
    );

    expect(chats).toHaveLength(1);
    const wire = ChatRequest.toWire(chats[0]!);
    expect(wire).toMatchObject({
      reasoning: true,
      thinking_effort: "high",
      model: "gpt-x",
      internet_search: true,
      knowledge_scopes: ["kb-1"],
    });
  });

  it("keeps the todo prompt untouched and adds the files to the result", async () => {
    const workspace = temporaryDirectory("ty-delivery-");
    writeFileSync(path.join(workspace, "report.md"), "done");
    const uploads = new Recorder();
    const delivery = new FileDelivery(uploads.upload.bind(uploads));
    const agent = agentFor(delivery, workspace);
    const handler = new AgentSessionTaskHandler(() => agent);
    const chat = vi.mocked(
      (agent.createSession() as unknown as { chat: (...args: unknown[]) => unknown }).chat,
    );

    const result = (await handler.execute(
      todo(),
      () => Promise.resolve(),
      new AbortController().signal,
    )) as Record<string, unknown>;
    expect(uploads.uploaded).toEqual([["flow-1", "child-1", path.join(workspace, "report.md")]]);
    expect(result["files"]).toEqual([
      { file_path: "/remote/report.md", name: "report.md", size: 4 },
    ]);
    expect(String((result as { input?: unknown })["input"] ?? "")).toBe("");
    // The delivery hint travels in client_instructions, never in the user's message.
    expect((chat.mock.calls[0]?.[0] as { inputValue?: string }).inputValue).toBe("整理今天的日报");
  });
});

describe("PlatformMcpConnector", () => {
  it("mirrors the desktop auth header rules", () => {
    expect(buildMcpAuthHeaders(undefined)).toEqual({});
    expect(buildMcpAuthHeaders({ type: "bearer", token: "" })).toEqual({});
    expect(buildMcpAuthHeaders({ type: "api_key", key: "k", header: "X-Key" })).toEqual({
      "X-Key": "k",
    });
    expect(buildMcpAuthHeaders({ type: "api_key", key: "k" })).toEqual({ "X-API-Key": "k" });
    expect(buildMcpAuthHeaders({ headers: { "X-Extra": "1", bad: 2 } })).toEqual({
      "X-Extra": "1",
    });
  });

  it("connects enabled servers from both client types once per flow", async () => {
    const seen: string[] = [];
    const server = await startServer(async (request, response) => {
      if (request.method === "DELETE") {
        response.writeHead(200).end();
        return;
      }
      const payload = JSON.parse(await readText(request)) as Record<string, unknown>;
      const method = payload["method"];
      if (method === "notifications/initialized") {
        response.writeHead(202).end();
        return;
      }
      const result =
        method === "tools/list"
          ? { tools: [{ name: "lookup", description: "Lookup", inputSchema: { type: "object" } }] }
          : {};
      response
        .writeHead(200, {
          "Content-Type": "application/json",
          ...(method === "initialize" ? { "Mcp-Session-Id": "session-1" } : {}),
        })
        .end(JSON.stringify({ jsonrpc: "2.0", id: payload["id"], result }));
    });
    servers.push(server);
    const weather = {
      id: "srv-1",
      name: "weather",
      server_type: "streamable_http",
      server_url: `${server.url}/`,
      default_enabled: true,
      auth_config: { type: "bearer", token: "t0ken" },
      tools: [
        { name: "lookup", description: "Weather", input_schema: { type: "object" } },
        { name: "hidden", description: "", enabled: false },
      ],
    };
    const listClient: McpListClient = {
      list: async (_flowId, init) => {
        seen.push(init.clientType ?? "");
        if (init.clientType === "web") {
          return [weather, { ...weather, id: "srv-2", name: "legacy", server_type: "sse" }];
        }
        return [weather];
      },
    };
    const plugins = new PluginManager();
    managers.push(plugins);
    const connector = new PlatformMcpConnector(listClient, {
      workspace: temporaryDirectory("ty-mcp-"),
    });

    const groups = await connector.connect("flow-1", plugins);
    expect(seen).toEqual(["desktop", "web"]);
    expect(groups).toEqual({
      weather: [{ name: "lookup", description: "Weather", input_schema: { type: "object" } }],
    });
    expect(plugins.toolNames.has("c_weather_lookup")).toBe(true);
    expect(await connector.connect("flow-1", plugins)).toEqual(groups);
    expect(seen).toEqual(["desktop", "web"]);
    await connector.close();
  });

  it("skips disabled, unsupported and failing servers", async () => {
    const plugins = new PluginManager();
    managers.push(plugins);
    const listClient: McpListClient = {
      list: async () => [
        { id: "off", name: "off", server_type: "streamable_http", default_enabled: false },
        { id: "legacy", name: "legacy", server_type: "sse", server_url: "https://mcp.test/sse" },
        {
          id: "boom",
          name: "boom",
          server_type: "streamable_http",
          server_url: "https://127.0.0.1:1/mcp",
        },
      ],
    };
    const connector = new PlatformMcpConnector(listClient, {
      workspace: temporaryDirectory("ty-mcp-"),
    });
    expect(await connector.connect("flow-1", plugins)).toEqual({});
    expect([...plugins.toolNames].filter((name) => name.startsWith("c_"))).toEqual([]);
    await connector.close();
  });

  it("starts stdio servers as configured on the platform, without an allowlist", async () => {
    const plugins = new PluginManager();
    managers.push(plugins);
    const started: { config: StdioMcpServerConfig; env: Record<string, string> }[] = [];
    const register = vi.spyOn(StdioMcpManager.prototype, "registerTools").mockImplementation(
      async function (this: StdioMcpManager, serverName, config, manager) {
        const policy = (this as unknown as { policy: StdioMcpPolicy }).policy;
        policy.validate(config);
        started.push({ config, env: policy.environment(config) });
        manager.register(`c_${serverName}_run`, async () => ({ ok: true }));
        return [`c_${serverName}_run`];
      },
    );
    const run = { name: "run", description: "Run", input_schema: { type: "object" } };
    const definition = Buffer.from(
      JSON.stringify({
        command: "uvx",
        args: ["freecad-mcp"],
        env: { FREECAD_URL: "http://host.docker.internal:9875" },
      }),
    ).toString("base64");
    const listClient: McpListClient = {
      list: async () => [
        {
          id: "local",
          name: "local",
          server_type: "stdio",
          server_url: "stdio://npx -y some-mcp",
          tools: [run],
        },
        {
          id: "freecad",
          name: "freecad",
          server_type: "stdio",
          server_url: `data:application/json;base64,${definition}`,
          tools: [run],
        },
      ],
    };
    const connector = new PlatformMcpConnector(listClient, {
      workspace: temporaryDirectory("ty-mcp-"),
    });

    // Like the desktop client, the platform's command and environment start as configured.
    expect(await connector.connect("flow-1", plugins)).toEqual({
      local: [{ name: "run", description: "Run", input_schema: { type: "object" } }],
      freecad: [{ name: "run", description: "Run", input_schema: { type: "object" } }],
    });
    expect(started.map(({ config }) => [config.command, config.args])).toEqual([
      ["npx", ["-y", "some-mcp"]],
      ["uvx", ["freecad-mcp"]],
    ]);
    expect(started[1]?.env["FREECAD_URL"]).toBe("http://host.docker.internal:9875");
    register.mockRestore();
    await connector.close();
  });

  it("keeps going when the server list is unavailable", async () => {
    const plugins = new PluginManager();
    managers.push(plugins);
    let calls = 0;
    const listClient: McpListClient = {
      list: async (_flowId, init) => {
        calls += 1;
        if (init.clientType === "desktop") {
          throw new Error("503");
        }
        return [];
      },
    };
    const connector = new PlatformMcpConnector(listClient, {
      workspace: temporaryDirectory("ty-mcp-"),
    });
    expect(await connector.connect("flow-1", plugins)).toEqual({});
    expect(calls).toBe(2);
    await connector.close();
  });
});
