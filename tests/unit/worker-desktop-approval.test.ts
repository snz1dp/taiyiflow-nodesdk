import { describe, expect, it, vi } from "vitest";

import {
  ApprovalChannel,
  DesktopApprovalForwarder,
  PermissionDecision,
  PermissionPolicy,
  PluginManager,
  ToolCall,
  ToolDispatcher,
  ToolExecutionError,
  ToolResult,
  WorkerApprovalHook,
} from "../../src/index.js";
import { ApprovalSuspendedError } from "../../src/tools/approval.js";

class FakeSuspendedCalls {
  readonly statuses = new Map<string, string>();
  readonly lookups: Array<[string, string]> = [];
  error: Error | undefined;

  async get(runId: string, callId: string): Promise<{ status: string }> {
    this.lookups.push([runId, callId]);
    if (this.error) {
      throw this.error;
    }
    return { status: this.statuses.get(callId) ?? "" };
  }
}

const lookup = (supported = true): FakeSuspendedCalls & { supported: boolean } => {
  const fake = new FakeSuspendedCalls() as FakeSuspendedCalls & { supported: boolean };
  fake.supported = supported;
  return fake;
};

const forwarder = (fake: FakeSuspendedCalls, supported = true): DesktopApprovalForwarder =>
  new DesktopApprovalForwarder(async () => supported, fake);

const shellCall = (callId: string, command: unknown = "rm -rf build", runId = "run-1"): ToolCall =>
  ToolCall.fromWire({
    id: callId,
    name: "shell",
    arguments: { command },
    flow_id: "flow-1",
    session_id: "s-1",
    run_id: runId,
  });

describe("DesktopApprovalForwarder through WorkerApprovalHook", () => {
  it("suspends an ASK without a handler and passes the identical call once after approval", async () => {
    const fake = lookup();
    const hook = new WorkerApprovalHook(PermissionPolicy.CONFIRM, ApprovalChannel.PLATFORM, {
      approvalForwarder: forwarder(fake),
    });
    const plugins = new PluginManager();
    let executed = 0;
    plugins.register("shell", (_context, toolCall) => {
      executed += 1;
      return ToolResult.ok(toolCall.id, "done");
    });
    const dispatcher = new ToolDispatcher(plugins, { permissionHook: hook });
    const context = { sessionId: "s-1" };

    const first = await dispatcher.dispatch(context, shellCall("call-1"));
    expect(first.suspend).toBeDefined();
    expect(first.success).toBeUndefined();
    expect(first.suspend?.response).toContain("「shell」");
    expect(first.suspend?.response).toContain("rm -rf build");
    expect(executed).toBe(0);

    fake.statuses.set("call-1", "success");
    const second = await dispatcher.dispatch(context, shellCall("call-2"));
    expect(second).toEqual(ToolResult.ok("call-2", "done"));
    expect(executed).toBe(1);
    expect(fake.lookups).toEqual([["run-1", "call-1"]]);

    const third = await dispatcher.dispatch(context, shellCall("call-3"));
    expect(third.suspend).toBeDefined();
    expect(executed).toBe(1);
  });

  it("asks again after a rejection and denies the call while the approval is pending", async () => {
    const fake = lookup();
    fake.statuses.set("call-1", "error");
    const hook = new WorkerApprovalHook(PermissionPolicy.CONFIRM, ApprovalChannel.PLATFORM, {
      approvalForwarder: forwarder(fake),
    });
    await expect(hook.evaluate("s-1", shellCall("call-1"))).rejects.toBeInstanceOf(ApprovalSuspendedError);
    await expect(hook.evaluate("s-1", shellCall("call-2"))).rejects.toBeInstanceOf(ApprovalSuspendedError);
    expect(fake.lookups).toEqual([["run-1", "call-1"]]);

    fake.statuses.set("call-2", "waiting");
    const pending = await hook.evaluate("s-1", shellCall("call-3"));
    expect(pending).toEqual({
      decision: PermissionDecision.DENY,
      reason: "Approval is still pending in the desktop approval panel",
    });
    const dispatcher = new ToolDispatcher(new PluginManager(), { permissionHook: hook });
    const result = await dispatcher.dispatch({ sessionId: "s-1" }, shellCall("call-4"));
    expect(result.error).toBe("Approval is still pending in the desktop approval panel");
  });

  it("asks again when the approval status cannot be read", async () => {
    const fake = lookup();
    fake.error = new Error("network down");
    const hook = new WorkerApprovalHook(PermissionPolicy.CONFIRM, ApprovalChannel.PLATFORM, {
      approvalForwarder: forwarder(fake),
    });
    await expect(hook.evaluate("s-1", shellCall("call-1"))).rejects.toBeInstanceOf(ApprovalSuspendedError);
    await expect(hook.evaluate("s-1", shellCall("call-2"))).rejects.toBeInstanceOf(ApprovalSuspendedError);
    expect(fake.lookups).toEqual([["run-1", "call-1"]]);
  });

  it("keeps failing closed when the platform cannot suspend", async () => {
    const supportSuspend = vi.fn(async () => false);
    const hook = new WorkerApprovalHook(PermissionPolicy.CONFIRM, ApprovalChannel.PLATFORM, {
      approvalForwarder: new DesktopApprovalForwarder(supportSuspend, lookup()),
    });
    await expect(hook.evaluate("s-1", shellCall("call-1"))).rejects.toThrow(
      "Platform approval is unavailable",
    );
    supportSuspend.mockRejectedValue(new Error("config down"));
    await expect(hook.evaluate("s-1", shellCall("call-2"))).rejects.toBeInstanceOf(ToolExecutionError);
  });

  it("distinguishes calls by arguments and session", async () => {
    const fake = lookup();
    const hook = new WorkerApprovalHook(PermissionPolicy.CONFIRM, ApprovalChannel.PLATFORM, {
      approvalForwarder: forwarder(fake),
    });
    for (const [sessionId, command] of [
      ["s-1", "ls"],
      ["s-2", "ls"],
      ["s-1", "ls -a"],
    ] as const) {
      await expect(hook.evaluate(sessionId, shellCall("tc-1", command))).rejects.toBeInstanceOf(
        ApprovalSuspendedError,
      );
    }
    expect(fake.lookups).toEqual([]);

    // 参数键顺序不同、或参数以 JSON 字符串给出，视为同一个调用
    fake.statuses.set("tc-1", "success");
    const reordered = ToolCall.fromWire({
      id: "tc-2",
      name: "shell",
      arguments: '{"command": "ls"}',
      flow_id: "flow-1",
      session_id: "s-1",
      run_id: "run-1",
    });
    expect(await hook.evaluate("s-1", reordered)).toEqual({
      decision: PermissionDecision.ALLOW,
      reason: "Approved in the desktop approval panel",
    });
  });

  it("lets a configured handler win over forwarding", async () => {
    const fake = lookup();
    const hook = new WorkerApprovalHook(PermissionPolicy.CONFIRM, ApprovalChannel.PLATFORM, {
      approvalHandler: { onPermission: async () => PermissionDecision.ALLOW },
      approvalForwarder: forwarder(fake),
    });
    expect((await hook.evaluate("s-1", shellCall("call-1"))).decision).toBe(PermissionDecision.ALLOW);
    expect(fake.lookups).toEqual([]);
  });
});
