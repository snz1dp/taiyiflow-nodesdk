import { ApiError, ToolExecutionError, redact } from "../errors.js";
import { ToolSuspendAck, type ToolCall, type ToolResult } from "../models/tool.js";
import type { RestClient } from "../transport/rest.js";

export const TOOL_RESULT_PATH = "/api/v1/agents/client/call/result";

export const ReportStatus = {
  REPORTED: "reported",
  PENDING: "pending",
  DEAD_LETTER: "dead_letter",
} as const;
export type ReportStatus = (typeof ReportStatus)[keyof typeof ReportStatus];

export interface ReportOutcome {
  readonly status: ReportStatus;
  readonly error?: unknown;
  readonly suspendAck?: ToolSuspendAck;
}

export interface ReporterInit {
  readonly maxRetries?: number;
  readonly initialRetryDelayMs?: number;
}

/** How a failed report is handled. */
type FailureClass = "retry" | "delete" | "dead_letter";

const TERMINAL_REJECT_CODES: ReadonlySet<string> = new Set([
  "tool_call_paused",
  "tool_call_cancelled",
]);

/**
 * Sends tool results to the platform. Only this REST endpoint carries results; the dialog
 * WebSocket never does. Reports are retried a bounded number of times; deterministic request
 * defects and terminal rejections are never retried.
 */
export class ToolResultReporter {
  private readonly maxRetries: number;
  private readonly initialRetryDelayMs: number;

  constructor(
    private readonly rest: RestClient,
    init: ReporterInit = {},
  ) {
    this.maxRetries = init.maxRetries ?? 3;
    this.initialRetryDelayMs = init.initialRetryDelayMs ?? 500;
    if (this.maxRetries < 0 || this.initialRetryDelayMs < 0) {
      throw new RangeError("Retry count and delay must be non-negative");
    }
  }

  static buildPayload(call: ToolCall, result: ToolResult): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      flow_id: call.flowId,
      session_id: call.sessionId,
      message_id: call.messageId,
      run_id: call.runId,
      call_id: call.id,
    };
    if (result.suspend !== undefined) {
      // The backend ignores success/result/error when suspend is present.
      payload["suspend"] = result.suspend;
      return payload;
    }
    if (result.success === undefined) {
      throw new ToolExecutionError(`Tool result for call ${call.id} must set success or suspend`);
    }
    payload["success"] = result.success;
    payload["result"] = result.result;
    payload["error_message"] = result.error;
    return payload;
  }

  /** Throws `ToolExecutionError` when the platform has not accepted the result. */
  async report(call: ToolCall, result: ToolResult): Promise<void> {
    const outcome = await this.reportOutcome(call, result);
    if (outcome.status !== ReportStatus.REPORTED) {
      throw new ToolExecutionError(`Failed to report tool result for call ${call.id}`, {
        cause: outcome.error,
      });
    }
  }

  async reportOutcome(call: ToolCall, result: ToolResult): Promise<ReportOutcome> {
    const payload = ToolResultReporter.buildPayload(call, result);
    let failure: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      try {
        const response = await this.rest.post(TOOL_RESULT_PATH, payload);
        return { status: ReportStatus.REPORTED, suspendAck: suspendAckOf(response) };
      } catch (error) {
        failure = error;
        const classification = classifyFailure(error);
        if (classification === "delete") {
          return { status: ReportStatus.REPORTED };
        }
        if (classification === "dead_letter") {
          return { status: ReportStatus.DEAD_LETTER, error };
        }
        if (attempt < this.maxRetries) {
          await delay(this.initialRetryDelayMs * 2 ** Math.min(attempt, 20));
        }
      }
    }
    return { status: ReportStatus.PENDING, error: redact(failure) };
  }
}

/** The platform voided the call (pause or cancellation): discard, never replay. */
export function isTerminalRejection(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status === 400 &&
    error.detailCode !== undefined &&
    TERMINAL_REJECT_CODES.has(error.detailCode)
  );
}

function classifyFailure(error: unknown): FailureClass {
  if (!(error instanceof ApiError)) {
    return "retry";
  }
  if (isTerminalRejection(error)) {
    return "delete";
  }
  if ([401, 403, 408, 429].includes(error.status) || error.status >= 500) {
    return "retry";
  }
  // 400 tool_call_success_required / invalid_suspend_payload / invalid_approval_rule are request defects.
  return "dead_letter";
}

function suspendAckOf(response: unknown): ToolSuspendAck | undefined {
  if (typeof response !== "object" || response === null) {
    return undefined;
  }
  const suspend = (response as Record<string, unknown>)["suspend"];
  if (typeof suspend !== "object" || suspend === null) {
    return undefined;
  }
  if (!(suspend as Record<string, unknown>)["correlation_id"]) {
    return undefined;
  }
  return ToolSuspendAck.fromWire(suspend as Record<string, unknown>);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
