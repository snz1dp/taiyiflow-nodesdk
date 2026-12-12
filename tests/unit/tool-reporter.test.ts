import { describe, expect, it, vi } from "vitest";
import { ApiError, ToolExecutionError } from "../../src/errors.js";
import { isRecord } from "../../src/models/wire.js";
import { ToolCall, ToolResult } from "../../src/models/tool.js";
import { ToolResultReporter } from "../../src/tools/reporter.js";
import type { RestClient } from "../../src/transport/rest.js";

const call = (): ToolCall =>
  ToolCall.fromWire({
    id: "call-1",
    name: "echo",
    flow_id: "flow-1",
    session_id: "session-1",
    run_id: "run-1",
    message_id: "message-1",
  });

type Outcome = { readonly status: number; readonly body?: unknown } | Error;

function reporter(outcomes: readonly Outcome[], init: { maxRetries?: number } = {}) {
  let calls = 0;
  const post = vi.fn<RestClient["post"]>(async () => {
    calls += 1;
    const outcome = outcomes[Math.min(calls - 1, outcomes.length - 1)]!;
    if (outcome instanceof Error) {
      throw outcome;
    }
    if (outcome.status >= 400) {
      throw new ApiError(
        outcome.status,
        isRecord(outcome.body) && "detail" in outcome.body ? outcome.body["detail"] : outcome.body,
        { method: "POST", path: "result" },
      );
    }
    return outcome.body;
  });
  return {
    post,
    reporter: new ToolResultReporter({ post } as unknown as RestClient, {
      maxRetries: init.maxRetries,
      initialRetryDelayMs: 0,
    }),
  };
}

describe("ToolResultReporter", () => {
  it("(test_tools: test_reporter_uses_protocol_payload_and_retries) uses the protocol payload and retries", async () => {
    const { post, reporter: underTest } = reporter([{ status: 500 }, { status: 200, body: {} }], {
      maxRetries: 1,
    });

    await underTest.report(call(), ToolResult.fail("different", "failed"));

    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[0]?.[0]).toBe("/api/v1/agents/client/call/result");
    expect(post.mock.calls[0]?.[1]).toEqual({
      flow_id: "flow-1",
      session_id: "session-1",
      message_id: "message-1",
      run_id: "run-1",
      call_id: "call-1",
      success: false,
      result: undefined,
      error_message: "failed",
    });
  });

  it("sends a suspend payload without success, result or error", async () => {
    const { post, reporter: underTest } = reporter([{ status: 200, body: {} }]);
    await underTest.report(
      call(),
      ToolResult.suspended("call-1", { response: "waiting", deadline: "2026-12-12T00:00:00Z" }),
    );
    expect(post.mock.calls[0]?.[1]).toEqual({
      flow_id: "flow-1",
      session_id: "session-1",
      message_id: "message-1",
      run_id: "run-1",
      call_id: "call-1",
      suspend: { response: "waiting", deadline: "2026-12-12T00:00:00Z" },
    });
  });

  it("returns the suspend acknowledgement", async () => {
    const { reporter: underTest } = reporter([
      {
        status: 200,
        body: { suspend: { correlation_id: "corr-1", deadline: "2026-12-12T00:00:00Z" } },
      },
    ]);
    const outcome = await underTest.reportPersisted(call(), ToolResult.suspended("call-1"));
    expect(outcome.suspendAck?.correlationId).toBe("corr-1");
    expect(outcome.suspendAck).toMatchObject({ notify: true });
  });

  it("refuses a result that is neither a success nor a suspension", async () => {
    const { post, reporter: underTest } = reporter([{ status: 200 }]);
    await expect(underTest.report(call(), { toolCallId: "call-1" })).rejects.toBeInstanceOf(
      ToolExecutionError,
    );
    expect(post).not.toHaveBeenCalled();
  });

  it.each(["tool_call_paused", "tool_call_cancelled"])(
    "(test_tools: test_reporter_treats_paused_call_as_delivered) treats %s as delivered and never replays",
    async (code) => {
      const { post, reporter: underTest } = reporter(
        [{ status: 400, body: { detail: { code } } }],
        { maxRetries: 3 },
      );

      const outcome = await underTest.reportPersisted(call(), ToolResult.ok("call-1"));

      expect(outcome.status).toBe("reported");
      expect(post).toHaveBeenCalledTimes(1);
    },
  );

  it("(test_tools: test_reporter_failure_is_not_silent) never hides a failure", async () => {
    const { reporter: underTest } = reporter([{ status: 400, body: { detail: "invalid" } }], {
      maxRetries: 3,
    });
    await expect(underTest.report(call(), ToolResult.ok("call-1"))).rejects.toBeInstanceOf(
      ToolExecutionError,
    );
  });

  it("classifies failures: request defects are dead letters, transient ones are retried", async () => {
    const defect = reporter([{ status: 400, body: { code: "tool_call_success_required" } }]);
    const dead = await defect.reporter.reportPersisted(call(), ToolResult.ok("call-1"));
    expect(dead.status).toBe("dead_letter");
    expect(defect.post).toHaveBeenCalledTimes(1);

    const transient = reporter([new Error("socket hang up")], { maxRetries: 2 });
    const outcome = await transient.reporter.reportPersisted(call(), ToolResult.ok("call-1"));
    expect(outcome.status).toBe("pending");
    expect(transient.post).toHaveBeenCalledTimes(3);
  });

  it.each([401, 403, 408, 429, 503])("retries HTTP %s", async (status) => {
    const { post, reporter: underTest } = reporter([{ status }], { maxRetries: 1 });
    const outcome = await underTest.reportPersisted(call(), ToolResult.ok("call-1"));
    expect(outcome.status).toBe("pending");
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("gives up after the configured attempts and waits between them", async () => {
    vi.useFakeTimers();
    try {
      const post = vi.fn<RestClient["post"]>(async () => {
        throw new ApiError(503);
      });
      const underTest = new ToolResultReporter({ post } as unknown as RestClient, {
        maxRetries: 3,
        initialRetryDelayMs: 100,
      });
      const pending = underTest.reportPersisted(call(), ToolResult.ok("call-1"));
      await vi.advanceTimersByTimeAsync(0);
      expect(post).toHaveBeenCalledTimes(1);
      for (const [delay, attempts] of [
        [100, 2],
        [200, 3],
        [400, 4],
      ] as const) {
        await vi.advanceTimersByTimeAsync(delay);
        expect(post).toHaveBeenCalledTimes(attempts);
      }
      const outcome = await pending;

      expect(outcome.status).toBe("pending");
      expect(String(outcome.error)).toContain("REST error 503");
    } finally {
      vi.useRealTimers();
    }
  });

  it("validates its retry settings", () => {
    const rest = { post: async () => ({}) } as unknown as RestClient;
    expect(() => new ToolResultReporter(rest, { maxRetries: -1 })).toThrow(RangeError);
    expect(() => new ToolResultReporter(rest, { initialRetryDelayMs: -1 })).toThrow(RangeError);
  });
});
