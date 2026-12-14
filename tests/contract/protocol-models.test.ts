import { describe, expect, it } from "vitest";
import {
  AgentLoopControlResult,
  ChatRequest,
  CloseCode,
  ConfigurationError,
  ProtocolError,
  ResumableCheckpoint,
  StreamEvent,
  ToolCall,
  ToolResult,
  ToolSuspendAck,
  describeClose,
  hasUncertainSideEffects,
  isErrorCloseCode,
  isSuspend,
  toolCallArguments,
} from "../../src/index.js";
import { loadFixture } from "../support/fixtures.js";

const defaults = { defaultFlowId: "flow", defaultSessionId: "session" };

describe("ChatRequest", () => {
  it("uses backend wire names and round-trips the shared fixture", () => {
    const wire = loadFixture("chat_request_full.json");

    const request = ChatRequest.fromWire(wire);

    expect(request.inputValue).toBe("帮我总结这份文档");
    expect(request.files).toEqual(["/workspace/docs/report.pdf"]);
    expect(request.reasoning).toBe(true);
    expect(request.model).toBe("model-a");
    expect(request).not.toHaveProperty("inputFiles");
    expect(ChatRequest.toWire(request)).toEqual(wire);
  });

  it("serializes camelCase properties to wire fields and omits unset ones", () => {
    const wire = ChatRequest.toWire({
      inputValue: "hello",
      sessionId: "session-1",
      files: ["/workspace/a.txt"],
      reasoning: true,
      model: "model-a",
      executionMode: "start",
      clientMcpServers: { local: { command: "python3" } },
    });

    expect(wire).toEqual({
      input_value: "hello",
      session_id: "session-1",
      files: ["/workspace/a.txt"],
      reasoning: true,
      model: "model-a",
      execution_mode: "start",
      client_mcp_servers: { local: { command: "python3" } },
    });
    expect(ChatRequest.toWire(ChatRequest.fromWire(wire))).toEqual(wire);
  });

  it("keeps explicit false and 0 values on the wire", () => {
    const wire = ChatRequest.toWire({
      async: false,
      internetSearch: false,
      agentAutoLoopMaxRounds: 0,
    });

    expect(wire).toEqual({ async: false, internet_search: false, agent_auto_loop_max_rounds: 0 });
  });

  it("rejects a misspelled outbound field instead of dropping it silently", () => {
    const call = () => ChatRequest.toWire({ inputValue: "x", sesionId: "wrong" } as never);

    expect(call).toThrow(ConfigurationError);
    expect(call).toThrow(/unknown field\(s\): sesionId/);
  });

  it("rejects outbound values outside the backend constraints", () => {
    expect(() => ChatRequest.toWire({ checkpointVersion: 0 })).toThrow(ConfigurationError);
    expect(() => ChatRequest.toWire({ clientType: "dialogue" as never })).toThrow(
      ConfigurationError,
    );
  });

  it("rejects unknown inbound fields", () => {
    expect(() => ChatRequest.fromWire({ input_value: "hi", sessionId: "wrong" })).toThrow(
      ProtocolError,
    );
  });

  it("round-trips backend-extended request fields", () => {
    const wire = {
      input_value: "continue",
      long_term_memory_enabled: true,
      cross_session_memory_enabled: true,
      relation_sessions: ["s-1", "s-2"],
      client_skill_packages: { skill: { content: "instructions" } },
      client_instructions: { merged: "follow policy" },
      agent_auto_loop_max_rounds: 2,
      available_tools: [{ name: "read_file" }],
    };

    expect(ChatRequest.toWire(ChatRequest.fromWire(wire))).toEqual(wire);
  });
});

describe("StreamEvent", () => {
  const event = (kind: string, data?: unknown) => new StreamEvent({ event: kind, data });

  it("reads message text only from a text chunk", () => {
    expect(event("message", { chunk: "hello" }).messageText).toBe("hello");
    expect(event("message", { chunk: "hello" }).isMessage).toBe(true);
    expect(event("message", { chunk: "hello" }).isType("message")).toBe(true);
    for (const chunk of [1, true, null, ["a"], { nested: "object" }]) {
      expect(event("message", { chunk }).messageText).toBeUndefined();
    }
    expect(event("message", null).messageText).toBeUndefined();
    expect(event("message").data).toBeUndefined();
    expect(event("message").toWire()).toEqual({ event: "message" });
  });

  it("keeps unknown fields and null data", () => {
    const parsed = StreamEvent.fromWire({
      event: "message",
      data: { chunk: "hi", future_field: { a: 1 } },
      extra_top: 7,
    });

    expect(parsed.messageText).toBe("hi");
    expect(parsed.extra).toEqual({ extra_top: 7 });
    expect(parsed.toWire()).toEqual({
      event: "message",
      data: { chunk: "hi", future_field: { a: 1 } },
      extra_top: 7,
    });
  });

  it("rejects an envelope without an event string", () => {
    expect(() => StreamEvent.fromWire({ data: {} })).toThrow(ProtocolError);
    expect(() => StreamEvent.fromWire("message")).toThrow(ProtocolError);
  });

  it("reads error information from data.error and data.type", () => {
    for (const data of [null, "text", 42, [], { error: null }]) {
      expect(event("error", data).errorMessage).toBeUndefined();
      expect(event("error", data).errorType).toBeUndefined();
    }
    const structured = event("error", { error: { code: "x" }, type: 5 });
    expect(structured.errorMessage).toBe('{"code":"x"}');
    expect(structured.errorType).toBeUndefined();

    const failed = StreamEvent.fromWire(loadFixture("stream_events/error.json"));
    expect(failed.isError).toBe(true);
    expect(failed.errorMessage).toBe("模型服务暂时不可用，请稍后重试");
    expect(failed.errorType).toBe("model_unavailable");
  });

  it("parses named control messages", () => {
    const waiting = StreamEvent.fromWire(loadFixture("stream_events/agent_loop_waiting.json"));
    expect(waiting.isAgentLoopWaiting).toBe(true);
    expect(waiting.isCheckpointCreated).toBe(false);

    const suspended = StreamEvent.fromWire(
      loadFixture("stream_events/checkpoint_created_tool_suspend.json"),
    );
    expect(suspended.isCheckpointCreated).toBe(true);
    expect(suspended.isToolSuspendCheckpoint).toBe(true);
    expect(suspended.isUserPauseCheckpoint).toBe(false);
    expect(suspended.checkpointStatus).toBe("waiting");

    const paused = StreamEvent.fromWire(
      loadFixture("stream_events/checkpoint_created_user_pause.json"),
    );
    expect(paused.isUserPauseCheckpoint).toBe(true);
    expect(paused.isToolSuspendCheckpoint).toBe(false);

    const status = StreamEvent.fromWire(
      loadFixture("stream_events/tool_call_status_suspended.json"),
    );
    expect(status.toolCallStatus).toMatchObject({ call_id: "call-0003", status: "suspended" });
    expect(waiting.toolCallStatus).toBeUndefined();

    const split = event("message", { split_assistant_message: true });
    expect(split.isSplitAssistantMessage).toBe(true);
    expect(event("close", { split_assistant_message: true }).isSplitAssistantMessage).toBe(false);
  });

  it("classifies tool events", () => {
    for (const kind of ["tool_call", "client_tool", "mcp_tool", "built_in"]) {
      expect(event(kind, {}).isTool).toBe(true);
    }
    expect(event("message", {}).isTool).toBe(false);
    expect(event("heartbeat", {}).isHeartbeat).toBe(true);
    expect(event("close", {}).isClose).toBe(true);
  });
});

describe("ToolCall", () => {
  it("parses function and command tool events", () => {
    const event = StreamEvent.fromWire(loadFixture("stream_events/client_tool.json"));
    const call = ToolCall.fromEvent(event, defaults);

    expect(call).toMatchObject({
      id: "call-0001",
      name: "read_file",
      type: "client_tool",
      flowId: "flow-0001",
      sessionId: "session-0001",
      runId: "run-0001",
      messageId: "msg-0001",
    });
    expect(toolCallArguments(call)).toEqual({ path: "a.txt" });

    const command = ToolCall.fromEvent(
      StreamEvent.fromWire(loadFixture("stream_events/built_in.json")),
      defaults,
    );
    expect(command.name).toBe("shell_exec");
    expect(command.type).toBe("built_in");
  });

  it("rejects malformed tool events", () => {
    for (const data of [null, "text", {}, { function: "not-an-object" }, { command: [] }]) {
      expect(() =>
        ToolCall.fromEvent(new StreamEvent({ event: "client_tool", data }), defaults),
      ).toThrow(/Tool event/);
    }
  });

  it("reads arguments only from an object", () => {
    expect(toolCallArguments(ToolCall.fromWire({ name: "t" }))).toEqual({});
    expect(() => toolCallArguments(ToolCall.fromWire({ name: "t", arguments: "[1]" }))).toThrow(
      /arguments/,
    );
  });
});

describe("ToolResult", () => {
  it("matches the shared wire shapes", () => {
    const fixture = loadFixture("tool_call_result.json");
    const ok = ToolResult.ok("call-0001", (fixture.ok as Record<string, unknown>).result);
    const fail = ToolResult.fail("call-0002", "Permission denied by user");
    const suspended = ToolResult.suspended("call-0003", {
      response: "等待财务审批",
      deadline: "2026-11-30T10:00:00+08:00",
    });

    expect(ToolResult.toWire(ok)).toEqual(fixture.ok);
    expect(ToolResult.toWire(fail)).toEqual(fixture.fail);
    expect(ToolResult.toWire(suspended)).toEqual({
      tool_call_id: "call-0003",
      suspend: { response: "等待财务审批", deadline: "2026-11-30T10:00:00+08:00" },
    });
    expect(isSuspend(ToolResult.fromWire(fixture.suspend as Record<string, unknown>))).toBe(true);
    expect(isSuspend(ok)).toBe(false);
  });

  it("rejects a suspend payload with an unknown field or a non-ISO deadline", () => {
    expect(() => ToolResult.toWire({ toolCallId: "c", suspend: { reuslt: 1 } } as never)).toThrow(
      ConfigurationError,
    );
    expect(() => ToolResult.toWire({ toolCallId: "c", suspend: { deadline: "tomorrow" } })).toThrow(
      /ISO 8601/,
    );
  });

  it("parses the suspend ack with defaults", () => {
    const ack = ToolSuspendAck.fromWire({ correlation_id: "corr-0001" });

    expect(ack).toMatchObject({ correlationId: "corr-0001", notify: true });
    expect(ToolSuspendAck.fromWire(loadFixture("tool_call_result.json").suspend_ack).todoUrl).toBe(
      "https://platform.example.com/todo/corr-0001",
    );
  });

  it("reads the null deadline and todo url of a real suspension acknowledgement", () => {
    const ack = ToolSuspendAck.fromWire({
      correlation_id: "corr-0002",
      deadline: null,
      notify: true,
      todo_url: null,
    });

    expect(ack.correlationId).toBe("corr-0002");
    expect(ack.deadline).toBeUndefined();
    expect(ack.todoUrl).toBeUndefined();
    expect(ack.notify).toBe(true);
  });
});

describe("close codes", () => {
  it("covers the backend contract including 4029", () => {
    expect(Object.values(CloseCode)).toEqual([
      1000, 1012, 4000, 4001, 4002, 4003, 4004, 4009, 4029,
    ]);
    expect(describeClose(4001)).toBe("Authentication failed");
    expect(describeClose(4009, "busy")).toBe("Session execution conflict: busy");
    expect(describeClose(1012)).toBe("Service restart (server draining)");
    expect(describeClose(5000)).toBe("Unknown close code: 5000");
    expect(isErrorCloseCode(CloseCode.AUTH_FAILED)).toBe(true);
    expect(isErrorCloseCode(CloseCode.NORMAL)).toBe(false);
    expect(isErrorCloseCode(CloseCode.SERVICE_RESTART)).toBe(false);
  });
});

describe("ResumableCheckpoint", () => {
  const base = {
    id: "c",
    flow_id: "f",
    session_id: "s",
    run_id: "r",
    status: "paused",
    version: 1,
  };

  it("classifies pending or uncertain tool calls as uncertain side effects", () => {
    expect(hasUncertainSideEffects(ResumableCheckpoint.fromWire(base))).toBe(false);
    expect(
      hasUncertainSideEffects(ResumableCheckpoint.fromWire({ ...base, pending_call_ids: ["c-1"] })),
    ).toBe(true);
    expect(
      hasUncertainSideEffects(
        ResumableCheckpoint.fromWire({ ...base, uncertain_call_ids: ["c-2"] }),
      ),
    ).toBe(true);
  });

  it("reads a null optional text as undefined, as the platform serializes an absent value", () => {
    const checkpoint = ResumableCheckpoint.fromWire({
      ...base,
      origin_client_id: null,
      last_submission_id: null,
      expires_at: null,
    });

    expect(checkpoint.originClientId).toBeUndefined();
    expect(checkpoint.lastSubmissionId).toBeUndefined();
    expect(checkpoint.expiresAt).toBeUndefined();
  });
});

describe("AgentLoopControlResult", () => {
  const base = { session_id: "s", run_id: "r", status: "cancelled", request_id: "req" };

  it("accepts the null checkpoint of a run that was cancelled before any checkpoint", () => {
    const result = AgentLoopControlResult.fromWire({ ...base, checkpoint_id: null });

    expect(result.checkpointId).toBeUndefined();
    expect(result.subtaskCancelRequested).toBe(0);
  });

  it("keeps a present checkpoint id", () => {
    expect(AgentLoopControlResult.fromWire({ ...base, checkpoint_id: "cp-1" }).checkpointId).toBe(
      "cp-1",
    );
  });

  it("still rejects a non-string checkpoint id", () => {
    expect(() => AgentLoopControlResult.fromWire({ ...base, checkpoint_id: 7 })).toThrow(
      ProtocolError,
    );
  });
});
