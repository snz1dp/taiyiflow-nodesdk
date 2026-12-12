import { ApiError, ReportConflictError, ToolExecutionError, redact } from "../errors.js";
import { ToolSuspendAck, type ToolCall, type ToolResult } from "../models/tool.js";
import type { RestClient } from "../transport/rest.js";
import {
  InMemoryReportOutbox,
  OutboxStatus,
  OutboxType,
  type OutboxEntry,
  clientResultEntry,
} from "./outbox.js";

export const TOOL_RESULT_PATH = "/api/v1/agents/client/call/result";

export const ReportStatus = {
  REPORTED: "reported",
  PENDING: "pending",
  DEAD_LETTER: "dead_letter",
} as const;
export type ReportStatus = (typeof ReportStatus)[keyof typeof ReportStatus];

export interface ReportOutcome {
  readonly status: ReportStatus;
  readonly entry?: OutboxEntry;
  readonly error?: unknown;
  readonly persisted: boolean;
  readonly suspendAck?: ToolSuspendAck;
}

export interface ReporterInit {
  readonly outbox?: InMemoryReportOutbox;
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
 * WebSocket never does. Every result is queued in the outbox before delivery, so a failed or
 * interrupted report survives and is replayed with the same payload; it is never re-executed.
 */
export class ToolResultReporter {
  readonly outbox: InMemoryReportOutbox;
  private readonly maxRetries: number;
  private readonly initialRetryDelayMs: number;

  constructor(
    private readonly rest: RestClient,
    init: ReporterInit = {},
  ) {
    this.outbox = init.outbox ?? new InMemoryReportOutbox();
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
    const outcome = await this.reportPersisted(call, result);
    if (outcome.status !== ReportStatus.REPORTED) {
      throw new ToolExecutionError(`Failed to report tool result for call ${call.id}`, {
        cause: outcome.error,
      });
    }
  }

  async reportPersisted(call: ToolCall, result: ToolResult): Promise<ReportOutcome> {
    return this.reportPayload(ToolResultReporter.buildPayload(call, result));
  }

  async reportPayload(payload: Record<string, unknown>): Promise<ReportOutcome> {
    const transient = clientResultEntry(payload);
    let entry: OutboxEntry;
    try {
      entry = this.outbox.put(transient);
    } catch (error) {
      if (error instanceof ReportConflictError) {
        return {
          status: ReportStatus.DEAD_LETTER,
          entry: this.outbox.find(transient.id),
          error,
          persisted: true,
        };
      }
      // The outbox refused the entry (full or oversized): try once without persistence.
      const direct = await this.directOnce(transient);
      return direct.status === ReportStatus.REPORTED
        ? direct
        : { ...direct, error: direct.error ?? redact(error) };
    }
    if (entry.status === OutboxStatus.DEAD_LETTER) {
      return { status: ReportStatus.DEAD_LETTER, entry, persisted: true };
    }
    return this.deliver(entry, true);
  }

  /** Replays queued results whose backoff has elapsed. */
  async flush(options: { force?: boolean } = {}): Promise<ReportOutcome[]> {
    const outcomes: ReportOutcome[] = [];
    for (const entry of this.outbox.list(OutboxType.CLIENT_TOOL_RESULT)) {
      if (!options.force && !entry.isDue) {
        continue;
      }
      try {
        outcomes.push(await this.deliver(entry, false));
      } catch (error) {
        outcomes.push({
          status: ReportStatus.PENDING,
          entry,
          error: redact(error),
          persisted: true,
        });
      }
    }
    return outcomes;
  }

  flushNow(): Promise<ReportOutcome[]> {
    return this.flush({ force: true });
  }

  private async deliver(original: OutboxEntry, sleep: boolean): Promise<ReportOutcome> {
    let entry = original;
    let failure: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      try {
        entry = this.outbox.markReporting(entry.id);
        if (entry.status === OutboxStatus.DEAD_LETTER) {
          return { status: ReportStatus.DEAD_LETTER, entry, persisted: true };
        }
        const response = await this.rest.post(TOOL_RESULT_PATH, entry.payload);
        this.outbox.delete(entry.id);
        return {
          status: ReportStatus.REPORTED,
          entry,
          persisted: true,
          suspendAck: suspendAckOf(response),
        };
      } catch (error) {
        failure = error;
        const classification = classifyFailure(error);
        try {
          if (classification === "delete") {
            this.outbox.delete(entry.id);
            return { status: ReportStatus.REPORTED, entry, persisted: true };
          }
          if (classification === "dead_letter") {
            entry = this.outbox.markDeadLetter(entry.id, safeCode(error));
            return { status: ReportStatus.DEAD_LETTER, entry, error, persisted: true };
          }
          entry = this.outbox.markRetry(entry.id, safeCode(error), this.backoff(entry));
          if (entry.status === OutboxStatus.DEAD_LETTER) {
            return { status: ReportStatus.DEAD_LETTER, entry, error, persisted: true };
          }
        } catch (storageError) {
          return {
            status: ReportStatus.PENDING,
            entry,
            error: redact(storageError),
            persisted: true,
          };
        }
      }
      if (sleep && attempt < this.maxRetries) {
        await delay(this.initialRetryDelayMs * 2 ** Math.min(attempt, 20));
      }
    }
    return { status: ReportStatus.PENDING, entry, error: redact(failure), persisted: true };
  }

  private async directOnce(entry: OutboxEntry): Promise<ReportOutcome> {
    try {
      const response = await this.rest.post(TOOL_RESULT_PATH, entry.payload);
      return {
        status: ReportStatus.REPORTED,
        entry,
        persisted: false,
        suspendAck: suspendAckOf(response),
      };
    } catch (error) {
      const classification = classifyFailure(error);
      if (classification === "delete") {
        return { status: ReportStatus.REPORTED, entry, persisted: false };
      }
      return {
        status: classification === "dead_letter" ? ReportStatus.DEAD_LETTER : ReportStatus.PENDING,
        entry,
        error: redact(error),
        persisted: false,
      };
    }
  }

  private backoff(entry: OutboxEntry): number {
    return Math.min(300, (this.initialRetryDelayMs / 1000) * 2 ** Math.min(20, entry.retryCount));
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

function safeCode(error: unknown): string {
  return error instanceof ApiError ? `http-${error.status}` : "network-error";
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
