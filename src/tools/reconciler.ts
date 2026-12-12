import { NOOP_LOGGER, type Logger } from "../logger.js";
import { ToolCallRecord, type ToolCallRecordClient } from "../transport/records.js";
import type { SuspendedToolCallClient } from "../transport/suspended.js";
import { type InMemoryReportOutbox, OutboxStatus, OutboxType, type OutboxEntry } from "./outbox.js";

export const ReconcileVerdict = {
  RECEIVED: "received",
  DISCARD_PAUSED: "discard_paused",
  UNKNOWN: "unknown",
} as const;
export type ReconcileVerdict = (typeof ReconcileVerdict)[keyof typeof ReconcileVerdict];

// The run/call fallback only surfaces states that prove a deterministic outcome; anything else
// stays unknown so nothing is ever replayed blindly.
const DETERMINISTIC_FALLBACK_STATES: ReadonlySet<string> = new Set([
  "success",
  "error",
  "client_paused",
  "cancelled",
  "waiting",
  "uncertain",
]);

const PAYLOAD_IDENTITY_FIELDS = [
  "flow_id",
  "session_id",
  "run_id",
  "message_id",
  "call_id",
] as const;

type Payload = Readonly<Record<string, unknown>>;
type CallIdsByMessage = ReadonlyMap<string, ReadonlySet<string>>;

/**
 * Classifies compensation entries against platform tool call records. It only classifies: a
 * result whose platform state is unknown is never replayed.
 */
export class PlatformResultReconciler {
  protected readonly logger: Logger;

  constructor(
    private readonly records: ToolCallRecordClient,
    private readonly suspendedCalls: SuspendedToolCallClient | undefined = undefined,
    init: { logger?: Logger } = {},
  ) {
    this.logger = init.logger ?? NOOP_LOGGER;
  }

  async classify(
    flowId: string,
    sessionId: string,
    runId: string | undefined,
    callIdsByMessage: CallIdsByMessage,
  ): Promise<ReconcileVerdict> {
    if (callIdsByMessage.size === 0) {
      return ReconcileVerdict.UNKNOWN;
    }
    let anyPaused = false;
    for (const [messageId, callIds] of callIdsByMessage) {
      if (!messageId.trim() || callIds.size === 0) {
        return ReconcileVerdict.UNKNOWN;
      }
      let byCallId: Map<string, ToolCallRecord>;
      try {
        byCallId = await this.records.byCallId(flowId, sessionId, messageId, runId);
      } catch {
        this.logger.debug(
          `Tool call record query failed for message ${messageId}; keeping entry unresolved`,
        );
        return ReconcileVerdict.UNKNOWN;
      }
      for (const callId of callIds) {
        const record = byCallId.get(callId) ?? (await this.findByRunCall(runId, callId));
        if (record === undefined) {
          return ReconcileVerdict.UNKNOWN;
        }
        if (record.resultReceived) {
          continue;
        }
        if (record.frozenPaused || record.cancelled) {
          // Both are deterministic terminal rejections on the callback path: discard, never replay.
          anyPaused = true;
          continue;
        }
        return ReconcileVerdict.UNKNOWN;
      }
    }
    return anyPaused ? ReconcileVerdict.DISCARD_PAUSED : ReconcileVerdict.RECEIVED;
  }

  /**
   * Whether the platform already accepted the suspend declaration carried by `payload`. A
   * waiting/uncertain record proves the declaration was received and must not be re-posted; the
   * final result arrives through the external channel. Unknown states never resolve.
   */
  async suspendAccepted(payload: Payload): Promise<boolean> {
    const fields = payloadIdentity(payload);
    if (fields === undefined) {
      return false;
    }
    let byCallId: Map<string, ToolCallRecord>;
    try {
      byCallId = await this.records.byCallId(
        fields.flowId,
        fields.sessionId,
        fields.messageId,
        fields.runId,
      );
    } catch {
      this.logger.debug(
        `Tool call record query failed for message ${fields.messageId}; keeping suspend entry unresolved`,
      );
      return false;
    }
    const record =
      byCallId.get(fields.callId) ?? (await this.findByRunCall(fields.runId, fields.callId));
    return record?.suspendAccepted ?? false;
  }

  /**
   * Run/call-keyed fallback for records whose message_id was rebound by the backend's
   * dangling-anchor settlement after a cancelled loop.
   */
  private async findByRunCall(
    runId: string | undefined,
    callId: string,
  ): Promise<ToolCallRecord | undefined> {
    if (this.suspendedCalls === undefined || !runId || !callId) {
      return undefined;
    }
    let call;
    try {
      call = await this.suspendedCalls.get(runId, callId);
    } catch {
      this.logger.debug(
        `Run/call record fallback failed for ${runId}/${callId}; keeping entry unresolved`,
      );
      return undefined;
    }
    if (!DETERMINISTIC_FALLBACK_STATES.has(call.status)) {
      return undefined;
    }
    return ToolCallRecord.fromWire({
      call_id: call.callId,
      status: call.status,
      run_id: call.runId,
    });
  }

  classifyClientPayload(payload: Payload): Promise<ReconcileVerdict> {
    const fields = payloadIdentity(payload);
    if (fields === undefined) {
      return Promise.resolve(ReconcileVerdict.UNKNOWN);
    }
    return this.classify(
      fields.flowId,
      fields.sessionId,
      fields.runId,
      new Map([[fields.messageId, new Set([fields.callId])]]),
    );
  }

  classifyCheckpointPayload(
    results: unknown,
    flowId: string,
    sessionId: string,
    runId: string | undefined,
  ): Promise<ReconcileVerdict> {
    const grouped = new Map<string, Set<string>>();
    if (Array.isArray(results)) {
      for (const result of results) {
        if (!isRecord(result)) {
          return Promise.resolve(ReconcileVerdict.UNKNOWN);
        }
        const messageId = result["message_id"];
        const callId = result["call_id"];
        if (typeof messageId !== "string" || typeof callId !== "string") {
          return Promise.resolve(ReconcileVerdict.UNKNOWN);
        }
        grouped.set(messageId, (grouped.get(messageId) ?? new Set()).add(callId));
      }
    }
    return this.classify(flowId, sessionId, runId, grouped);
  }

  async classifyCheckpointCalls(
    results: unknown,
    flowId: string,
    sessionId: string,
    runId: string | undefined,
    callIds: readonly string[],
  ): Promise<ReconcileVerdict> {
    const wanted = new Set(callIds);
    const grouped = new Map<string, Set<string>>();
    if (Array.isArray(results)) {
      for (const result of results) {
        if (!isRecord(result)) {
          continue;
        }
        const callId = result["call_id"];
        if (typeof callId !== "string" || !wanted.has(callId)) {
          continue;
        }
        const messageId = result["message_id"];
        if (typeof messageId !== "string" || !messageId) {
          return ReconcileVerdict.UNKNOWN;
        }
        grouped.set(messageId, (grouped.get(messageId) ?? new Set()).add(callId));
      }
    }
    let classified = 0;
    for (const group of grouped.values()) {
      classified += group.size;
    }
    if (classified !== wanted.size) {
      return ReconcileVerdict.UNKNOWN;
    }
    return this.classify(flowId, sessionId, runId, grouped);
  }
}

function payloadIdentity(
  payload: Payload,
):
  | { flowId: string; sessionId: string; runId: string; messageId: string; callId: string }
  | undefined {
  const fields: Record<string, string> = {};
  for (const field of PAYLOAD_IDENTITY_FIELDS) {
    const value = payload[field];
    if (typeof value !== "string" || !value) {
      return undefined;
    }
    fields[field] = value;
  }
  return {
    flowId: fields["flow_id"]!,
    sessionId: fields["session_id"]!,
    runId: fields["run_id"]!,
    messageId: fields["message_id"]!,
    callId: fields["call_id"]!,
  };
}

/**
 * Resolves dead-letter entries against platform records on reconnect. Received, pause-frozen or
 * cancelled entries are deleted; unknown states are kept and never replayed.
 */
export async function reconcileOutboxDeadLetters(
  outbox: InMemoryReportOutbox,
  records: ToolCallRecordClient,
  suspendedCalls?: SuspendedToolCallClient,
  init: { logger?: Logger } = {},
): Promise<number> {
  const reconciler = new PlatformResultReconciler(records, suspendedCalls, init);
  const logger = init.logger ?? NOOP_LOGGER;
  let resolved = 0;
  for (const entry of outbox.listAll()) {
    const verdict = await classifyDeadLetter(reconciler, entry);
    if (verdict === ReconcileVerdict.UNKNOWN) {
      continue;
    }
    try {
      outbox.delete(entry.id);
      resolved += 1;
    } catch {
      logger.warn(`Unable to delete reconciled dead-letter ${entry.id}`);
    }
  }
  return resolved;
}

async function classifyDeadLetter(
  reconciler: PlatformResultReconciler,
  entry: OutboxEntry,
): Promise<ReconcileVerdict> {
  if (entry.status !== OutboxStatus.DEAD_LETTER) {
    return ReconcileVerdict.UNKNOWN;
  }
  const payload = entry.payload;
  if (entry.type === OutboxType.CLIENT_TOOL_RESULT) {
    if (!isRecord(payload)) {
      return ReconcileVerdict.UNKNOWN;
    }
    // A waiting record is not a final result: the declaration must never be re-posted.
    if (payload["suspend"] !== undefined) {
      return (await reconciler.suspendAccepted(payload))
        ? ReconcileVerdict.RECEIVED
        : ReconcileVerdict.UNKNOWN;
    }
    return reconciler.classifyClientPayload(payload);
  }
  if (entry.type === OutboxType.CHECKPOINT_TOOL_RESULTS) {
    return reconciler.classifyCheckpointPayload(
      payload,
      entry.flowId ?? "",
      entry.sessionId ?? "",
      entry.runId,
    );
  }
  return ReconcileVerdict.UNKNOWN;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
