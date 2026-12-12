import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AGENT_DEFAULTS,
  ConfigurationError,
  PermissionDecision,
  PermissionPolicy,
  PermissionSettings,
  RecoveryPolicy,
  StreamIdleWatchdog,
  StreamProtocol,
  TaiyiAgent,
  ToolCall,
  ToolResult,
  resolveAgentOptions,
} from "../../src/index.js";

const base = { baseUrl: "https://example.test" };

describe("agent options", () => {
  it("fills the documented defaults", () => {
    const resolved = resolveAgentOptions({ ...base, flowId: " flow-1 " });

    expect(resolved).toMatchObject({
      baseUrl: "https://example.test",
      flowId: "flow-1",
      eventQueueSize: 256,
      maxSessions: 100,
      streamProtocol: StreamProtocol.AUTO,
      recoveryPolicy: RecoveryPolicy.MANUAL,
      recoveryMaxAttempts: 2,
      recoveryMinBackoffMs: 500,
      recoveryMaxBackoffMs: 5_000,
      autoRestartOnExecutionLoss: true,
      streamIdleTimeoutMs: 1_200_000,
      permissionPolicy: PermissionPolicy.CONFIRM,
      clientType: "device",
    });
  });

  it("normalizes the base URL and leaves the flow optional", () => {
    expect(resolveAgentOptions({ baseUrl: " https://example.test/// " }).baseUrl).toBe(
      "https://example.test",
    );
    expect(resolveAgentOptions({ baseUrl: "http://localhost:8000" }).flowId).toBeUndefined();
  });

  it.each([
    [{ baseUrl: "  " }, /baseUrl must not be blank/],
    [{ baseUrl: "example.test" }, /http\(s\) URL/],
    [{ baseUrl: "ftp://example.test" }, /http\(s\) URL/],
    [{ ...base, flowId: "  " }, /flowId must not be blank/],
    [{ ...base, clientType: "dialogue" as never }, /Unsupported clientType/],
    [{ ...base, eventQueueSize: 0 }, /eventQueueSize must be positive/],
    [{ ...base, maxSessions: 0 }, /maxSessions must be positive/],
    [{ ...base, maxSessionConcurrency: -1 }, /maxSessionConcurrency must be >= 0/],
    [{ ...base, recoveryMaxAttempts: 0 }, /recoveryMaxAttempts must be positive/],
    [{ ...base, recoveryMinBackoffMs: -1 }, /Recovery backoff bounds are invalid/],
    [
      { ...base, recoveryMinBackoffMs: 10, recoveryMaxBackoffMs: 5 },
      /Recovery backoff bounds are invalid/,
    ],
    [{ ...base, streamIdleTimeoutMs: -1 }, /streamIdleTimeoutMs must be non-negative/],
    [{ ...base, resumeEstablishTimeoutMs: -1 }, /resumeEstablishTimeoutMs must be non-negative/],
    [{ ...base, toolExecutionTimeoutMs: 0 }, /toolExecutionTimeoutMs must be positive/],
  ])("rejects %j", (options, message) => {
    expect(() => resolveAgentOptions(options)).toThrow(message);
  });

  it("accepts zero for the timeouts that treat 0 as disabled", () => {
    const resolved = resolveAgentOptions({
      ...base,
      streamIdleTimeoutMs: 0,
      resumeEstablishTimeoutMs: 0,
      maxSessionConcurrency: 0,
    });

    expect(resolved.streamIdleTimeoutMs).toBe(0);
    expect(resolved.resumeEstablishTimeoutMs).toBe(0);
    expect(resolved.maxSessionConcurrency).toBe(0);
  });

  it("resolves request defaults and keeps invalid ones as configuration errors", () => {
    expect(
      resolveAgentOptions({ ...base, requestDefaults: { model: "m" } }).requestDefaults.model,
    ).toBe("m");
    expect(() => resolveAgentOptions({ ...base, requestDefaults: { inputType: " " } })).toThrow(
      ConfigurationError,
    );
  });
});

describe("TaiyiAgent tool wiring", () => {
  const base = {
    baseUrl: "https://example.test",
    flowId: "flow-1",
    apiKey: "secret",
  };
  const call = (): ToolCall => ToolCall.fromWire({ id: "c1", name: "write_file" });
  const context = { sessionId: "s1" };

  it("derives the default permission gate from permissionPolicy and the supplied settings", async () => {
    // Builtins would otherwise execute write_file instead of reaching the handler lookup.
    const options = { ...base, permissionTimeoutMs: 10, enableBuiltinTools: false };
    const byDefault = new TaiyiAgent(options);
    const confirmWrites = new TaiyiAgent({
      ...options,
      permissionPolicy: PermissionPolicy.AUTO,
    });
    const automatic = new TaiyiAgent({
      ...options,
      permissionPolicy: PermissionPolicy.CONFIRM,
      permissionSettings: { policy: PermissionPolicy.AUTO, writeConfirmation: "direct" },
    });
    const instance = new TaiyiAgent({
      ...options,
      permissionSettings: new PermissionSettings({ policy: PermissionPolicy.READONLY }),
    });
    const replaced = new TaiyiAgent({
      ...options,
      permissionHook: { onPermission: () => PermissionDecision.ALLOW },
    });
    const agents = [byDefault, confirmWrites, automatic, instance, replaced];

    expect((await byDefault.tools.dispatch(context, call())).error).toMatch(/已超时/);
    expect((await confirmWrites.tools.dispatch(context, call())).error).toMatch(/已超时/);
    expect((await automatic.tools.dispatch(context, call())).error).toBe(
      "No handler for tool: write_file",
    );
    expect((await instance.tools.dispatch(context, call())).error).toBe(
      "只读模式禁止执行该工具 (write_file)",
    );
    expect((await replaced.tools.dispatch(context, call())).success).toBe(false);

    await Promise.all(agents.map((agent) => agent.close()));
  });

  it("registers tools and derives the stream tool timeout from the slowest one", async () => {
    const agent = new TaiyiAgent({ ...base, permissionTimeoutMs: 0 });

    expect(
      agent.registerTool("slow", () => ToolResult.ok("c1"), { maxExecutionTimeMs: 5_000 }),
    ).toBe(agent);
    expect(agent.plugins.getDefinition("slow")).toBeUndefined();
    expect(agent.tools.permissionTimeoutMs).toBe(0);
    // The builtin video understanding tool is slower than the tool just registered.
    expect(agent.plugins.maxToolExecutionTimeMs()).toBe(59 * 60_000);
    expect(agent.newStreamWatchdog()).toEqual(
      new StreamIdleWatchdog(
        AGENT_DEFAULTS.streamIdleTimeoutMs,
        StreamIdleWatchdog.deriveToolTimeoutMs(59 * 60_000),
      ),
    );

    await agent.close();
  });
});

describe("TaiyiAgent builtin tool wiring", () => {
  const created: string[] = [];
  const agents: TaiyiAgent[] = [];
  const mkdtemp = (prefix: string): string => {
    const directory = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
    created.push(directory);
    return directory;
  };
  const makeAgent = (init: Record<string, unknown> = {}): TaiyiAgent => {
    const agent = new TaiyiAgent({
      baseUrl: "https://example.test",
      flowId: "flow-1",
      apiKey: "secret",
      ...init,
    });
    agents.push(agent);
    return agent;
  };

  afterEach(async () => {
    for (const agent of agents.splice(0)) {
      await agent.close();
    }
    for (const directory of created.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("resolves the workspace root and validates the shell timeout", () => {
    expect(resolveAgentOptions(base).workspace).toBe(realpathSync(process.cwd()));
    expect(resolveAgentOptions({ ...base, workspace: "  " }).workspace).toBe(
      realpathSync(process.cwd()),
    );
    expect(
      resolveAgentOptions({ ...base, shellCommandTimeoutMs: 1_500 }).shellCommandTimeoutMs,
    ).toBe(1_500);
    expect(() => resolveAgentOptions({ ...base, shellCommandTimeoutMs: 0 })).toThrow(
      /shellCommandTimeoutMs must be positive/,
    );
  });

  it("registers the Shell, File and Search plugins by default and skips them on request", () => {
    const names = [
      "shell_exec",
      "process_output",
      "read_file",
      "write_file",
      "search",
      "glob_files",
    ];
    const enabled = makeAgent({ workspace: mkdtemp("taiyiflow-agent-ws-") });
    for (const name of names) {
      expect(enabled.plugins.hasHandler(name), name).toBe(true);
    }
    const disabled = makeAgent({
      workspace: mkdtemp("taiyiflow-agent-ws-"),
      enableBuiltinTools: false,
    });
    for (const name of names) {
      expect(disabled.plugins.hasHandler(name), name).toBe(false);
    }
  });

  it("passes the command whitelist and the timeout to the Shell plugin", async () => {
    const agent = makeAgent({ workspace: mkdtemp("taiyiflow-agent-ws-") });
    const refused = await agent.plugins.execute(
      { sessionId: "s1" },
      ToolCall.fromWire({ id: "1", name: "shell_exec", arguments: { command: process.execPath } }),
    );
    expect(refused.success).toBe(false);
    expect(refused.error).toContain("Command not in whitelist");

    const limited = makeAgent({
      workspace: mkdtemp("taiyiflow-agent-ws-"),
      allowedShellCommands: [process.execPath],
      shellCommandTimeoutMs: 1,
    });
    const timedOut = await limited.plugins.execute(
      { sessionId: "s1" },
      ToolCall.fromWire({
        id: "2",
        name: "shell_exec",
        arguments: { command: process.execPath, args: ["-e", "setTimeout(() => {}, 10_000)"] },
      }),
    );
    expect(timedOut.success).toBe(false);
    expect(timedOut.result).toMatchObject({ timedOut: true });
  });

  it("gives every session its own directory under the workspace root", () => {
    const workspace = mkdtemp("taiyiflow-agent-ws-");
    const agent = makeAgent({ workspace });

    const first = agent.workspaceFor("flow-1", "session-1");

    expect(first.startsWith(path.join(workspace, path.sep))).toBe(true);
    expect(agent.workspaceFor("flow-1", "session-1")).toBe(first);
    expect(agent.workspaceFor("flow-1", "session-2")).not.toBe(first);
    expect(agent.workspaceFor("flow-2", "session-1")).not.toBe(first);
  });
});
