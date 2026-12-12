import { ConfigurationError } from "../errors.js";
import { isRecord } from "../models/wire.js";
import { type RestClient, pathSegment } from "./rest.js";

/** Platform-authoritative state of one tool call, as recorded for a message. */
export class ToolCallRecord {
  private constructor(
    readonly callId: string | undefined,
    readonly status: string,
    readonly messageId: string | undefined,
    readonly runId: string | undefined,
    readonly raw: Readonly<Record<string, unknown>>,
  ) {}

  static fromWire(value: Readonly<Record<string, unknown>>): ToolCallRecord {
    return new ToolCallRecord(
      recordText(value, "call_id"),
      recordText(value, "status") ?? "",
      recordText(value, "message_id"),
      recordText(value, "run_id"),
      value,
    );
  }

  /** The platform holds a final result for this call. */
  get resultReceived(): boolean {
    return this.status === "success" || this.status === "error";
  }

  /** The call was voided by a pause; late results are rejected. */
  get frozenPaused(): boolean {
    return this.status === "client_paused";
  }

  /** Cancelled agent loop: late results are rejected with tool_call_cancelled. */
  get cancelled(): boolean {
    return this.status === "cancelled";
  }

  /**
   * The platform accepted a suspend declaration (waiting/uncertain proves receipt; terminal
   * states prove later resolution). Never a final result by itself.
   */
  get suspendAccepted(): boolean {
    return (
      this.status === "waiting" ||
      this.status === "uncertain" ||
      this.resultReceived ||
      this.cancelled
    );
  }
}

function recordText(value: Readonly<Record<string, unknown>>, field: string): string | undefined {
  const item = value[field];
  return typeof item === "string" ? item : undefined;
}

export interface ToolCallRecordListInit {
  readonly runId?: string;
  readonly toolType?: string;
  readonly viaClient?: boolean;
  readonly orderBy?: string;
  readonly offset?: number;
  readonly limit?: number;
}

/** Reads the tool call records the platform keeps for one message. */
export class ToolCallRecordClient {
  static readonly MAX_PAGE_SIZE = 1000;

  constructor(private readonly rest: RestClient) {}

  async list(
    flowId: string,
    sessionId: string,
    messageId: string,
    init: ToolCallRecordListInit = {},
  ): Promise<Record<string, unknown>> {
    const offset = init.offset ?? 0;
    const limit = init.limit ?? 100;
    if (offset < 0) {
      throw new RangeError("offset must be >= 0");
    }
    if (!(limit >= 1 && limit <= ToolCallRecordClient.MAX_PAGE_SIZE)) {
      throw new RangeError(`limit must be within 1..${ToolCallRecordClient.MAX_PAGE_SIZE}`);
    }
    const params: Record<string, unknown> = { offset, limit };
    if (init.runId !== undefined) {
      params["run_id"] = init.runId;
    }
    if (init.toolType !== undefined) {
      params["tool_type"] = init.toolType;
    }
    if (init.viaClient !== undefined) {
      params["via_client"] = init.viaClient;
    }
    if (init.orderBy !== undefined) {
      params["order_by"] = init.orderBy;
    }
    const response = await this.rest.get(
      `/api/v1/agents/flows/${pathSegment(flowId)}/sessions/${pathSegment(sessionId)}` +
        `/messages/${pathSegment(messageId)}/tool-calls`,
      { params },
    );
    if (!isRecord(response)) {
      throw new ConfigurationError("Tool call record list must be an object");
    }
    return response;
  }

  /** Earliest record per call id wins; pages until the platform reports no more items. */
  async byCallId(
    flowId: string,
    sessionId: string,
    messageId: string,
    runId: string | undefined,
    init: { viaClient?: boolean } = {},
  ): Promise<Map<string, ToolCallRecord>> {
    const records = new Map<string, ToolCallRecord>();
    let offset = 0;
    for (;;) {
      const page = await this.list(flowId, sessionId, messageId, {
        runId,
        viaClient: init.viaClient ?? true,
        orderBy: "created_at asc",
        offset,
        limit: ToolCallRecordClient.MAX_PAGE_SIZE,
      });
      const data = page["data"];
      const items = Array.isArray(data) ? data : [];
      for (const item of items) {
        if (!isRecord(item)) {
          continue;
        }
        const record = ToolCallRecord.fromWire(item);
        if (record.callId !== undefined && !records.has(record.callId)) {
          records.set(record.callId, record);
        }
      }
      offset += items.length;
      const total = page["total"];
      if (items.length === 0 || offset >= (typeof total === "number" ? total : 0)) {
        return records;
      }
    }
  }
}
