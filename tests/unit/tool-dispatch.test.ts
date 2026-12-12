import { describe, expect, it, vi } from "vitest";
import { ApprovalTimeoutError, ToolExecutionError } from "../../src/errors.js";
import { PermissionDecision, PermissionPolicy, type ToolExecutionHook } from "../../src/hooks.js";
import { ToolCall, ToolResult } from "../../src/models/tool.js";
import { PluginManager, type ToolExecutionContext } from "../../src/plugins/manager.js";
import { ApprovalBroker } from "../../src/tools/approval.js";
import {
  ToolDispatcher,
  capabilityAllows,
  confirmationTimeoutMessage,
} from "../../src/tools/dispatch.js";

function call(name = "echo", arguments_: Readonly<Record<string, unknown>> = {}): ToolCall {
  return ToolCall.fromWire({
    id: "call-1",
    name,
    arguments: arguments_,
    message_id: "message-1",
  });
}

function context(init: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return { sessionId: "session-1", runId: "run-1", ...init };
}

const TIMEOUT_MESSAGE =
  "工具 write_file 的执行确认已超时（等待用户确认超过 10 毫秒），用户未及时响应。" +
  "请尝试其他不需要用户确认的方案，或在用户在线时重新尝试。";

function recordingHook(order: string[], takeover = false): ToolExecutionHook {
  return {
    async before(_sessionId, toolCall) {
      order.push("before");
      return { ...toolCall, arguments: { ...(toolCall.arguments as object), before: true } };
    },
    async takeover(_sessionId, toolCall) {
      order.push("takeover");
      return takeover ? ToolResult.ok(toolCall.id, "taken-over") : undefined;
    },
    async after(_sessionId, _toolCall, result) {
      order.push("after");
      return ToolResult.ok(result.toolCallId, { wrapped: result.result });
    },
  };
}

async function settles(promise: Promise<unknown>): Promise<boolean> {
  const outcome = await Promise.race([
    promise.then(
      () => "done",
      () => "done",
    ),
    "pending",
  ]);
  return outcome === "done";
}

describe("ToolDispatcher", () => {
  it("(test_tools: test_dispatcher_runs_complete_hook_chain) runs the fixed chain", async () => {
    const order: string[] = [];
    const plugins = new PluginManager();
    plugins.register("echo", async (toolContext, toolCall) => {
      order.push("execute");
      expect(toolContext.sessionId).toBe("session-1");
      expect(toolCall.arguments).toMatchObject({ before: true });
      return ToolResult.ok(toolCall.id, "executed");
    });
    const dispatcher = new ToolDispatcher(plugins, {
      permissionPolicy: PermissionPolicy.AUTO,
    });

    const result = await dispatcher.dispatch(context(), call(), {
      toolHooks: [recordingHook(order)],
    });

    expect(order).toEqual(["before", "takeover", "execute", "after"]);
    expect(result.result).toEqual({ wrapped: "executed" });
  });

  it("(test_tools: test_takeover_skips_plugin_but_runs_after_hook) skips the plugin on takeover", async () => {
    const order: string[] = [];
    const plugins = new PluginManager();
    plugins.register("echo", () => {
      throw new Error("must not execute");
    });
    const dispatcher = new ToolDispatcher(plugins, {
      permissionPolicy: PermissionPolicy.AUTO,
    });

    const result = await dispatcher.dispatch(context(), call(), {
      toolHooks: [recordingHook(order, true)],
    });

    expect(order).toEqual(["before", "takeover", "after"]);
    expect(result.result).toEqual({ wrapped: "taken-over" });
  });

  it("only the first takeover that returns a result wins", async () => {
    const plugins = new PluginManager();
    plugins.register("echo", () => ToolResult.ok("call-1", "plugin"));
    const dispatcher = new ToolDispatcher(plugins, {
      permissionPolicy: PermissionPolicy.AUTO,
    });
    const result = await dispatcher.dispatch(context(), call(), {
      toolHooks: [
        { takeover: async () => undefined },
        {
          takeover: (_sessionId: string, toolCall: ToolCall) =>
            Promise.resolve(ToolResult.ok(toolCall.id, "first")),
        },
        {
          takeover: (_sessionId: string, toolCall: ToolCall) =>
            Promise.resolve(ToolResult.ok(toolCall.id, "second")),
        },
      ],
    });
    expect(result.result).toBe("first");
  });

  it("fails closed when a before or takeover hook throws, and passes the modified call on", async () => {
    const plugins = new PluginManager();
    const seen: string[] = [];
    plugins.register("echo", (_toolContext, toolCall) => {
      seen.push(String((toolCall.arguments as Record<string, unknown>)["value"]));
      return ToolResult.ok(toolCall.id);
    });
    const dispatcher = new ToolDispatcher(plugins, {
      permissionPolicy: PermissionPolicy.AUTO,
    });

    const beforeFailure = await dispatcher.dispatch(context(), call(), {
      toolHooks: [
        {
          before: async () => {
            throw new Error("boom");
          },
        },
      ],
    });
    expect(beforeFailure.success).toBe(false);
    expect(beforeFailure.error).toBe("Before hook failed: Error: boom");
    expect(seen).toEqual([]);

    const takeoverFailure = await dispatcher.dispatch(context(), call(), {
      toolHooks: [
        {
          takeover: async () => {
            throw new Error("boom");
          },
        },
      ],
    });
    expect(takeoverFailure.error).toBe("Takeover hook failed: Error: boom");
    expect(seen).toEqual([]);

    const modified = await dispatcher.dispatch(context(), call("echo", { value: 1 }), {
      toolHooks: [
        {
          before: async (_sessionId, toolCall) => ({
            ...toolCall,
            arguments: { value: 2 },
          }),
        },
      ],
    });
    expect(modified.success).toBe(true);
    expect(seen).toEqual(["2"]);
  });

  it("a before hook that returns undefined cancels the call", async () => {
    const plugins = new PluginManager();
    plugins.register("echo", () => ToolResult.ok("call-1"));
    const dispatcher = new ToolDispatcher(plugins, { permissionPolicy: PermissionPolicy.AUTO });
    const result = await dispatcher.dispatch(context(), call(), {
      toolHooks: [{ before: async () => undefined }],
    });
    expect(result).toEqual(ToolResult.fail("call-1", "Tool call cancelled by before hook"));
  });

  it("an after hook may replace the result, and its errors never fail the call", async () => {
    const plugins = new PluginManager();
    plugins.register("echo", () => ToolResult.ok("call-1", "raw"));
    const dispatcher = new ToolDispatcher(plugins, { permissionPolicy: PermissionPolicy.AUTO });
    const result = await dispatcher.dispatch(context(), call(), {
      toolHooks: [
        {
          after: async () => {
            throw new Error("observer");
          },
        },
        {
          after: async (_sessionId, _toolCall, previous) =>
            ToolResult.ok(previous.toolCallId, "replaced"),
        },
        { after: async () => undefined },
      ],
    });
    expect(result.result).toBe("replaced");
  });

  it("(test_tools: test_permission_approval_blocks_execution) blocks until approval", async () => {
    const plugins = new PluginManager();
    const execute = vi.fn(() => ToolResult.ok("call-1", true));
    plugins.register("write_file", execute);
    const dispatcher = new ToolDispatcher(plugins, {
      permissionPolicy: PermissionPolicy.CONFIRM,
    });

    const pending = dispatcher.dispatch(context(), call("write_file"));
    expect(execute).not.toHaveBeenCalled();
    expect(dispatcher.approvals.hasPending("session-1")).toBe(true);
    expect(dispatcher.approvals.approve("call-1")).toBe(true);
    const result = await pending;

    expect(result.success).toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(dispatcher.approvals.approve("missing")).toBe(false);
  });

  it("a denied approval forms a failed result without executing the tool", async () => {
    const plugins = new PluginManager();
    const execute = vi.fn(() => ToolResult.ok("call-1"));
    plugins.register("write_file", execute);
    const dispatcher = new ToolDispatcher(plugins, {
      permissionPolicy: PermissionPolicy.CONFIRM,
    });
    const pending = dispatcher.dispatch(context(), call("write_file"));
    await vi.waitFor(() => expect(dispatcher.approvals.hasPending("session-1")).toBe(true));
    expect(dispatcher.approvals.deny("call-1")).toBe(true);
    const result = await pending;
    expect(result.success).toBe(false);
    expect(result.error).toBe("Permission denied by user");
    expect(execute).not.toHaveBeenCalled();
  });

  it("(test_tools: test_permission_hook_override_replaces_local_policy_wait) an explicit hook replaces the policy", async () => {
    const plugins = new PluginManager();
    plugins.register("write_file", (_toolContext, toolCall) =>
      ToolResult.ok(toolCall.id, "written"),
    );
    const dispatcher = new ToolDispatcher(plugins, {
      permissionPolicy: PermissionPolicy.CONFIRM,
      permissionHook: { onPermission: () => PermissionDecision.ALLOW },
      permissionTimeoutMs: 10,
    });
    const result = await dispatcher.dispatch(context(), call("write_file"));
    expect(result.result).toBe("written");
  });

  it("(test_tools: test_permission_timeout_and_hook_denial_fail_closed) fails closed", async () => {
    const plugins = new PluginManager();
    plugins.register("write_file", (_toolContext, toolCall) => ToolResult.ok(toolCall.id));
    const dispatcher = new ToolDispatcher(plugins, {
      permissionPolicy: PermissionPolicy.CONFIRM,
      permissionTimeoutMs: 10,
    });
    const result = await dispatcher.dispatch(context(), call("write_file"));
    expect(result.success).toBe(false);
    expect(result.error).toBe(TIMEOUT_MESSAGE);
    expect(dispatcher.approvals.hasPending("session-1")).toBe(false);

    const allowed = new ToolDispatcher(plugins, { permissionPolicy: PermissionPolicy.AUTO });
    const denied = await allowed.dispatch(context(), call("write_file"), {
      permissionHooks: [{ onPermission: () => PermissionDecision.DENY }],
    });
    expect(denied.success).toBe(false);
    expect(denied.error).toBe("Permission denied by hook");
  });

  it("surfaces a hook's deny reason and fails closed when the hook throws", async () => {
    const plugins = new PluginManager();
    plugins.register("read_file", () => ToolResult.ok("call-1"));
    const dispatcher = new ToolDispatcher(plugins, { permissionPolicy: PermissionPolicy.AUTO });

    const denied = await dispatcher.dispatch(context(), call("read_file"), {
      permissionHooks: [
        { onPermission: () => ({ decision: PermissionDecision.DENY, reason: "rule" }) },
      ],
    });
    expect(denied.error).toBe("rule");

    const thrown = await dispatcher.dispatch(context(), call("read_file"), {
      permissionHooks: [
        {
          onPermission: () => {
            throw new Error("policy offline");
          },
        },
      ],
    });
    expect(thrown.error).toBe("Permission check failed: Error: policy offline");
  });

  it("every permission hook must allow; later hooks are skipped after a denial", async () => {
    const plugins = new PluginManager();
    plugins.register("read_file", () => ToolResult.ok("call-1"));
    const second = vi.fn(() => PermissionDecision.ALLOW);
    const dispatcher = new ToolDispatcher(plugins, { permissionPolicy: PermissionPolicy.AUTO });

    const denied = await dispatcher.dispatch(context(), call("read_file"), {
      permissionHooks: [{ onPermission: () => PermissionDecision.DENY }, { onPermission: second }],
    });
    expect(denied.success).toBe(false);
    expect(second).not.toHaveBeenCalled();

    const allowed = await dispatcher.dispatch(context(), call("read_file"), {
      permissionHooks: [{ onPermission: () => PermissionDecision.ALLOW }, { onPermission: second }],
    });
    expect(allowed.success).toBe(true);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("(test_tools: test_ask_and_plan_modes_reject_mutating_tools) rejects mutating tools in ask and plan", async () => {
    const dispatcher = new ToolDispatcher(new PluginManager(), {
      permissionPolicy: PermissionPolicy.AUTO,
    });
    for (const requestMode of ["ask", "plan"]) {
      const result = await dispatcher.dispatch(context({ requestMode }), call("write_file"));
      expect(result.success).toBe(false);
      expect(result.error).toContain("disabled");
    }
    const read = await dispatcher.dispatch(context({ requestMode: "plan" }), call("read_file"));
    expect(read.success).toBe(false);
    expect(read.error).toBe("No handler for tool: read_file");
  });

  it("rejects tools missing from the capability snapshot", async () => {
    const plugins = new PluginManager();
    plugins.register("echo", () => ToolResult.ok("call-1"));
    const dispatcher = new ToolDispatcher(plugins, { permissionPolicy: PermissionPolicy.AUTO });
    const allowedTools = new Set(["c_local_echo", "read_file"]);

    const result = await dispatcher.dispatch(context({ allowedTools }), call("echo"));
    expect(result.success).toBe(true);
    expect(result.toolCallId).toBe("call-1");

    const missing = await dispatcher.dispatch(
      context({ allowedTools }),
      ToolCall.fromWire({ id: "call-2", name: "other" }),
    );
    expect(missing).toEqual(
      ToolResult.fail("call-2", "Tool is not present in the capability snapshot"),
    );
  });

  it("interrupting the signal denies the pending approval with the abort reason", async () => {
    const plugins = new PluginManager();
    const execute = vi.fn(() => ToolResult.ok("call-1"));
    plugins.register("write_file", execute);
    const dispatcher = new ToolDispatcher(plugins, {
      permissionPolicy: PermissionPolicy.CONFIRM,
    });
    const controller = new AbortController();
    const pending = dispatcher.dispatch(context(), call("write_file"), {
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(dispatcher.approvals.hasPending("session-1")).toBe(true));
    const reason = new Error("user cancelled");
    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
    expect(execute).not.toHaveBeenCalled();
    expect(dispatcher.approvals.hasPending("session-1")).toBe(false);
  });

  it("validates the permission timeout", () => {
    expect(() => new ToolDispatcher(new PluginManager(), { permissionTimeoutMs: -1 })).toThrow(
      RangeError,
    );
    expect(new ToolDispatcher(new PluginManager()).permissionTimeoutMs).toBe(300_000);
  });
});

describe("ApprovalBroker", () => {
  it("(test_tools: test_duplicate_pending_approval_is_rejected) rejects duplicates", async () => {
    const broker = new ApprovalBroker();
    const first = broker.waitFor("session", "call", 1_000);
    await expect(broker.waitFor("session", "call", 1_000)).rejects.toBeInstanceOf(
      ToolExecutionError,
    );
    expect(broker.deny("call", "duplicate")).toBe(true);
    const approval = await first;
    expect(approval).toEqual({ decision: PermissionDecision.DENY, reason: "duplicate" });
    expect(broker.approve("call")).toBe(false);
    expect(broker.deny("call")).toBe(false);
  });

  it("(test_permission_gate: test_zero_timeout_waits_indefinitely_until_approval) 0 waits forever", async () => {
    const broker = new ApprovalBroker();
    const waiting = broker.waitFor("session", "call", 0);
    expect(await settles(waiting)).toBe(false);
    expect(broker.approve("call")).toBe(true);
    expect(await waiting).toEqual({ decision: PermissionDecision.ALLOW });
  });

  it("times out with ApprovalTimeoutError and forgets the call", async () => {
    const broker = new ApprovalBroker();
    await expect(broker.waitFor("session", "call", 10)).rejects.toBeInstanceOf(
      ApprovalTimeoutError,
    );
    expect(broker.hasPending("session")).toBe(false);

    const again = broker.waitFor("session", "call", 0);
    expect(broker.approve("call")).toBe(true);
    expect(await again).toEqual({ decision: PermissionDecision.ALLOW });
  });

  it("tracks session ownership and denies per session or all", async () => {
    const broker = new ApprovalBroker();
    const first = broker.waitFor("s1", "c1", 0);
    const second = broker.waitFor("s2", "c2", 0);
    expect(broker.hasPending("s1")).toBe(true);
    expect(broker.hasPending("s3")).toBe(false);

    expect(broker.denyAll("session ended", "s1")).toBe(1);
    expect(await first).toEqual({
      decision: PermissionDecision.DENY,
      reason: "session ended",
    });
    expect(broker.hasPending("s1")).toBe(false);
    expect(broker.hasPending("s2")).toBe(true);

    expect(broker.denyAll("   ")).toBe(1);
    expect(await second).toEqual({
      decision: PermissionDecision.DENY,
      reason: "Permission denied by user",
    });
    expect(broker.denyAll("none left")).toBe(0);
  });

  it("rejects with the abort reason and releases the slot", async () => {
    const broker = new ApprovalBroker();
    const controller = new AbortController();
    const waiting = broker.waitFor("session", "call", 0, { signal: controller.signal });
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    expect(broker.approve("call")).toBe(false);

    const aborted = new AbortController();
    aborted.abort();
    await expect(
      broker.waitFor("session", "next", 0, { signal: aborted.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("capabilityAllows", () => {
  it("accepts the bare local name and the c_local_ alias", () => {
    const allowedTools = new Set(["read_file", "c_local_shell"]);
    expect(capabilityAllows(allowedTools, "read_file")).toBe(true);
    expect(capabilityAllows(allowedTools, "shell")).toBe(true);
    expect(capabilityAllows(allowedTools, "write_file")).toBe(false);
    expect(capabilityAllows(new Set(["c_local_c_local_shell"]), "c_local_shell")).toBe(true);
  });
});

describe("confirmationTimeoutMessage", () => {
  it("(test_permission_gate: test_confirmation_timeout_message_formats) formats", () => {
    expect(confirmationTimeoutMessage("write_file", 300_000)).toBe(
      "工具 write_file 的执行确认已超时（等待用户确认超过 300 秒），用户未及时响应。" +
        "请尝试其他不需要用户确认的方案，或在用户在线时重新尝试。",
    );
    expect(confirmationTimeoutMessage("shell", 1_900)).toContain("超过 1 秒");
    expect(confirmationTimeoutMessage("shell", 10)).toContain("超过 10 毫秒");
    expect(confirmationTimeoutMessage("shell", 500)).toContain("超过 500 毫秒");
  });
});
