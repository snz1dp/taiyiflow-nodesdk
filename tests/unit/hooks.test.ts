import { describe, expect, it } from "vitest";
import {
  PermissionDecision,
  PermissionPolicy,
  ToolCall,
  decidePermission,
  isMutatingTool,
  isReadOnlyTool,
  permissionPolicyFromKey,
} from "../../src/index.js";

const call = (name: string) => ToolCall.fromWire({ name });

describe("permission policies", () => {
  it.each([
    ["read_file", PermissionDecision.ALLOW],
    ["write_file", PermissionDecision.DENY],
    ["shell_exec", PermissionDecision.DENY],
    ["taiyiflow-in-chrome__read_text", PermissionDecision.ALLOW],
    ["taiyiflow-in-chrome__click", PermissionDecision.DENY],
  ])("READONLY decides %s as %s", (name, expected) => {
    expect(decidePermission(PermissionPolicy.READONLY, call(name).name)).toBe(expected);
  });

  it("fails closed for tools outside the read-only whitelist", () => {
    for (const name of [
      "c_echo",
      "run_subtask",
      "terminal_read",
      "taiyiflow-computer__click",
      "unknown",
    ]) {
      expect(isReadOnlyTool(name)).toBe(false);
    }
    expect(isReadOnlyTool("taiyiflow-computer__screenshot")).toBe(true);
    expect(isReadOnlyTool("schedule_runs")).toBe(true);
  });

  it("keeps AUTO, CONFIRM and READONLY apart", () => {
    expect(decidePermission(PermissionPolicy.AUTO, "write_file")).toBe(PermissionDecision.ALLOW);
    expect(decidePermission(PermissionPolicy.CONFIRM, "write_file")).toBe(PermissionDecision.ASK);
    expect(decidePermission(PermissionPolicy.CONFIRM, "read_file")).toBe(PermissionDecision.ALLOW);
    expect(decidePermission(PermissionPolicy.READONLY, "read_file")).toBe(PermissionDecision.ALLOW);
  });

  it("classifies mutating tools with the blacklist semantics used by CONFIRM", () => {
    expect(isMutatingTool("taiyiflow-in-chrome__click")).toBe(true);
    expect(isMutatingTool("taiyiflow-in-chrome__read_text")).toBe(false);
    expect(isMutatingTool("schedule_create")).toBe(true);
    expect(isMutatingTool("schedule_list")).toBe(false);
  });

  it("parses a policy key case-insensitively", () => {
    expect(permissionPolicyFromKey(" Confirm ")).toBe(PermissionPolicy.CONFIRM);
    expect(permissionPolicyFromKey(undefined)).toBeUndefined();
    expect(permissionPolicyFromKey("yolo")).toBeUndefined();
  });
});
