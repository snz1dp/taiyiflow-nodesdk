import { describe, expect, it, vi } from "vitest";
import { PermissionPolicy } from "../../src/hooks.js";
import { NOOP_LOGGER } from "../../src/logger.js";
import { ToolCall, ToolResult } from "../../src/models/tool.js";
import {
  PluginManager,
  ToolDefinition,
  toolDefinition,
  type FlowFeatures,
} from "../../src/plugins/manager.js";

const context = { sessionId: "session-1" };

const echo = toolDefinition(
  "echo",
  "Echo a value",
  { value: { type: "string" } },
  {
    required: ["value"],
  },
);

const names = (tools: readonly Record<string, unknown>[]): string[] =>
  tools.map((tool) => String(tool["name"]));

function catalog(): { manager: PluginManager; supports: FlowFeatures } {
  const manager = new PluginManager();
  const features = new Set<string>();
  for (const name of ["read_file", "search", "shell", "run_subtask", "c_srv_tool", "custom_tool"]) {
    manager.register(name, () => undefined, {
      definition: new ToolDefinition(name, name, {}),
    });
  }
  manager.register("gated", () => undefined, {
    definition: new ToolDefinition("gated", "needs a platform feature", {}, "gated_tools"),
  });
  return { manager, supports: { supports: (feature) => features.has(feature) } };
}

describe("PluginManager", () => {
  it("(test_plugins: test_readonly_catalog_hides_unclassified_and_mutating_tools) filters the automatic catalog", () => {
    const { manager } = catalog();

    expect(
      names(manager.automaticTools(undefined, undefined, undefined, PermissionPolicy.READONLY)),
    ).toEqual(["read_file", "search"]);
    const confirm = manager.automaticTools(
      undefined,
      undefined,
      undefined,
      PermissionPolicy.CONFIRM,
    );
    expect(names(confirm)).toEqual(
      expect.arrayContaining(["custom_tool", "c_srv_tool", "run_subtask"]),
    );
    expect(names(confirm)).toContain("shell");
    const ask = manager.automaticTools(undefined, "ask", undefined, PermissionPolicy.AUTO);
    expect(names(ask)).not.toContain("run_subtask");
    expect(names(ask)).not.toContain("shell");
    expect(names(ask)).toContain("custom_tool");
  });

  it("hides tools the platform does not support from both catalogs", () => {
    const { manager, supports } = catalog();

    expect(
      names(manager.automaticTools(supports, undefined, undefined, PermissionPolicy.AUTO)),
    ).not.toContain("gated");
    expect(
      manager.explicitTools(["gated"], supports, undefined, undefined, PermissionPolicy.AUTO),
    ).toEqual([]);
  });

  it("applies the allowed-tool snapshot and the policy to explicit requests", () => {
    const { manager } = catalog();

    expect(
      manager.explicitTools(
        ["read_file", "shell", "unknown_tool", 42, null],
        undefined,
        undefined,
        new Set(["read_file", "unknown_tool"]),
        PermissionPolicy.AUTO,
      ),
    ).toEqual([{ name: "read_file", description: "read_file", input_schema: {} }, "unknown_tool"]);
    expect(
      manager.explicitTools(
        [{ name: "read_file", description: "caller text" }, { nope: 1 }],
        undefined,
        "plan",
        undefined,
        PermissionPolicy.AUTO,
      ),
    ).toEqual([{ name: "read_file", description: "caller text" }]);
  });

  it("serialises definitions with the wire schema and rejects invalid ones", () => {
    expect(echo.toJSON()).toEqual({
      name: "echo",
      description: "Echo a value",
      input_schema: {
        type: "object",
        properties: { value: { type: "string" } },
        required: ["value"],
        additionalProperties: false,
      },
    });
    expect(toolDefinition("x", "x", {}).toJSON()["input_schema"]).not.toHaveProperty("required");
    expect(() => new ToolDefinition(" ", "d", {})).toThrow(RangeError);
    expect(() => new ToolDefinition("n", " ", {})).toThrow(RangeError);
    expect(() => new ToolDefinition("n", "d", [] as unknown as Record<string, unknown>)).toThrow(
      RangeError,
    );
  });

  it("(test_watchdog: test_plugin_manager_tracks_durations) tracks the largest tool duration", () => {
    const manager = new PluginManager();
    const handler = () => ToolResult.ok("id", "ok");
    manager.register("echo", handler, { maxExecutionTimeMs: 10 });
    manager.register("slow", handler, { maxExecutionTimeMs: 100 });
    expect(manager.maxToolExecutionTimeMs()).toBe(100);

    manager.unregister("slow");
    expect(manager.maxToolExecutionTimeMs()).toBe(10);

    manager.register("echo", handler);
    expect(manager.maxToolExecutionTimeMs()).toBeUndefined();
    expect(manager.hasHandler("slow")).toBe(false);
  });

  it("validates registrations", () => {
    const manager = new PluginManager();
    expect(() => manager.register(" ", () => undefined)).toThrow(RangeError);
    expect(() => manager.register("bad", () => undefined, { maxExecutionTimeMs: 0 })).toThrow(
      RangeError,
    );
    expect(() => manager.register("other", () => undefined, { definition: echo })).toThrow(
      RangeError,
    );
  });

  it("wraps handler values, passes results through and fails with a redacted error", async () => {
    const logger = { ...NOOP_LOGGER, error: vi.fn() };
    const manager = new PluginManager(logger);
    const seen: unknown[] = [];
    manager.register("value", (toolContext, call) => {
      seen.push(toolContext, call);
      return { answer: 1 };
    });
    manager.register("result", () => ToolResult.fail("kept", "kept"));
    manager.register("throws", () => {
      throw new Error("api_key=abc123");
    });
    const call = ToolCall.fromWire({ id: "c1", name: "value" });

    expect(await manager.execute(context, call)).toEqual({
      toolCallId: "c1",
      success: true,
      result: { answer: 1 },
    });
    expect(seen[0]).toBe(context);
    expect(await manager.execute(context, ToolCall.fromWire({ id: "c2", name: "result" }))).toEqual(
      {
        toolCallId: "kept",
        success: false,
        error: "kept",
      },
    );

    const failure = await manager.execute(context, ToolCall.fromWire({ id: "c3", name: "throws" }));
    expect(failure).toEqual({
      toolCallId: "c3",
      success: false,
      error: "Error: api_key=***",
    });
    expect(logger.error).toHaveBeenCalledTimes(1);

    expect(
      await manager.execute(context, ToolCall.fromWire({ id: "c4", name: "missing" })),
    ).toEqual({
      toolCallId: "c4",
      success: false,
      error: "No handler for tool: missing",
    });
  });

  it("closes plugins in reverse order and never lets a cleanup throw", async () => {
    const order: string[] = [];
    const logger = { ...NOOP_LOGGER, error: vi.fn() };
    const manager = new PluginManager(logger);
    manager.registerCloseable({
      close: async () => {
        order.push("first");
      },
    });
    manager.registerCloseable({
      close: async () => {
        order.push("second");
        throw new Error("cleanup");
      },
    });
    manager.registerCloseable({
      close: async () => {
        order.push("third");
      },
    });
    const cleanups = [
      vi.fn(),
      vi.fn(async () => {
        throw new Error("session");
      }),
      vi.fn(),
    ];
    for (const cleanup of cleanups) {
      manager.registerSessionCleanup(cleanup);
    }
    const finishes = [vi.fn()];
    manager.registerSessionFinish(finishes[0]!);

    await manager.closeSession("s1");
    await manager.finishSession("s1");
    await manager.close();
    await manager.close();

    expect(order).toEqual(["third", "second", "first"]);
    expect(cleanups.every((cleanup) => cleanup.mock.calls[0]?.[0] === "s1")).toBe(true);
    expect(finishes[0]).toHaveBeenCalledWith("s1");
    expect(logger.error).toHaveBeenCalledTimes(2);
  });
});
