import { ApiError, ReportConflictError } from "../errors.js";
import { type ResumableCheckpoint } from "../models/run.js";
import type { ToolCallRecordClient } from "../transport/records.js";
import type { SuspendedToolCallClient } from "../transport/suspended.js";
import {
  type InMemoryReportOutbox,
  OutboxStatus,
  OutboxType,
  type OutboxEntry,
  type PreparedToolResults,
  canonical,
  checkpointResultsEntry,
  entryId,
  newSubmissionId,
  preparedToolResults,
} from "./outbox.js";
import { PlatformResultReconciler, ReconcileVerdict } from "./reconciler.js";

const RETRYABLE_STATUS = new Set([401, 403, 408, 429]);

/** Keeps the tool results of a paused run queued until the platform accepts them on resume. */
export class CheckpointToolResultsAdapter {
  constructor(private readonly outbox: InMemoryReportOutbox) {}

  prepare(
    checkpoint: ResumableCheckpoint,
    flowId: string,
    sessionId: string,
    pendingResults: Readonly<Record<string, unknown>>,
  ): PreparedToolResults {
    const existing = this.outbox.forCheckpoint(checkpoint.id);
    if (existing.length > 1) {
      for (const entry of existing) {
        this.outbox.markDeadLetter(entry.id, "multiple-checkpoint-submissions");
      }
      throw new ReportConflictError(checkpoint.id);
    }
    if (existing.length === 1) {
      return this.reconcile(existing[0]!, checkpoint, flowId, sessionId);
    }
    const prepared = this.direct(checkpoint, flowId, sessionId, pendingResults);
    if (prepared.entry === undefined) {
      return preparedToolResults(undefined, [], true);
    }
    const entry = this.outbox.put(prepared.entry);
    if (entry.status === OutboxStatus.DEAD_LETTER) {
      throw new ReportConflictError(entry.id);
    }
    return preparedToolResults(entry, entry.payload as unknown[], true);
  }

  direct(
    checkpoint: ResumableCheckpoint,
    flowId: string,
    sessionId: string,
    pendingResults: Readonly<Record<string, unknown>>,
  ): PreparedToolResults {
    const outstanding = CheckpointToolResultsAdapter.outstanding(checkpoint);
    const results = [...outstanding]
      .filter((callId) => callId in pendingResults)
      .sort()
      .map((callId) => canonical(pendingResults[callId]));
    if (results.length === 0) {
      return preparedToolResults(undefined, [], false);
    }
    const entry = checkpointResultsEntry({
      flowId,
      sessionId,
      runId: checkpoint.runId,
      checkpointId: checkpoint.id,
      checkpointVersion: checkpoint.version,
      submissionId: newSubmissionId(checkpoint.id, results),
      payload: results as Record<string, unknown>[],
    });
    return preparedToolResults(entry, results, false);
  }

  reconcile(
    entry: OutboxEntry,
    checkpoint: ResumableCheckpoint,
    flowId: string,
    sessionId: string,
  ): PreparedToolResults {
    const settled = this.baseChecks(entry, checkpoint, flowId, sessionId);
    if (settled !== undefined) {
      return settled;
    }
    const outstanding = CheckpointToolResultsAdapter.outstanding(checkpoint);
    for (const result of results(entry)) {
      if (!outstanding.has(result["call_id"] as string)) {
        this.conflict(entry, "call-not-waiting-or-uncertain");
      }
    }
    return preparedToolResults(entry, results(entry), true);
  }

  /**
   * `suspendedCalls` is an optional run/call-keyed fallback for records whose message_id was
   * rebound by the backend after a cancelled loop; see `PlatformResultReconciler`.
   */
  async reconcileWithRecords(
    entry: OutboxEntry,
    checkpoint: ResumableCheckpoint,
    flowId: string,
    sessionId: string,
    records: ToolCallRecordClient,
    suspendedCalls?: SuspendedToolCallClient,
  ): Promise<PreparedToolResults> {
    const settled = this.baseChecks(entry, checkpoint, flowId, sessionId);
    if (settled !== undefined) {
      return settled;
    }
    const outstanding = CheckpointToolResultsAdapter.outstanding(checkpoint);
    const notWaiting = new Set(
      results(entry)
        .filter((result) => !outstanding.has(result["call_id"] as string))
        .map((result) => result["call_id"]),
    );
    if (notWaiting.size > 0) {
      const callIds = [...notWaiting].filter(
        (callId): callId is string => typeof callId === "string",
      );
      if (callIds.length !== notWaiting.size) {
        this.conflict(entry, "call-not-waiting-or-uncertain");
      }
      const verdict = await new PlatformResultReconciler(
        records,
        suspendedCalls,
      ).classifyCheckpointCalls(entry.payload, flowId, sessionId, checkpoint.runId, callIds);
      if (verdict === ReconcileVerdict.UNKNOWN) {
        this.conflict(entry, "call-not-waiting-or-uncertain");
      }
      if (outstanding.size === 0) {
        this.outbox.delete(entry.id);
        return preparedToolResults(undefined, [], true);
      }
    }
    const replay = results(entry).filter((result) => outstanding.has(result["call_id"] as string));
    return preparedToolResults(entry, replay, true);
  }

  /** The platform accepted the submission: drop it and the individual results it covers. */
  accepted(entry: OutboxEntry | undefined): void {
    if (entry === undefined) {
      return;
    }
    this.outbox.delete(entry.id);
    for (const result of results(entry)) {
      const runId = result["run_id"];
      const callId = result["call_id"];
      if (typeof runId === "string" && typeof callId === "string") {
        this.outbox.delete(entryId(OutboxType.CLIENT_TOOL_RESULT, `${runId}\0${callId}`));
      }
    }
  }

  failed(entry: OutboxEntry, error: unknown): OutboxStatus {
    if (CheckpointToolResultsAdapter.deterministic(error)) {
      return this.outbox.markDeadLetter(entry.id, safeCode(error)).status;
    }
    const backoff = Math.min(300, 0.5 * 2 ** Math.min(20, entry.retryCount));
    return this.outbox.markRetry(entry.id, safeCode(error), backoff).status;
  }

  private baseChecks(
    entry: OutboxEntry,
    checkpoint: ResumableCheckpoint,
    flowId: string,
    sessionId: string,
  ): PreparedToolResults | undefined {
    if (
      entry.flowId !== flowId ||
      entry.sessionId !== sessionId ||
      entry.runId !== checkpoint.runId ||
      entry.checkpointId !== checkpoint.id
    ) {
      this.conflict(entry, "checkpoint-identity-conflict");
    }
    if (entry.submissionId === checkpoint.lastSubmissionId) {
      if (entry.submissionHash !== checkpoint.lastSubmissionHash) {
        this.conflict(entry, "submission-hash-conflict");
      }
      this.outbox.delete(entry.id);
      return preparedToolResults(undefined, [], true);
    }
    if (entry.checkpointVersion !== checkpoint.version) {
      this.conflict(entry, "checkpoint-version-conflict");
    }
    if (checkpoint.status === "cancelled" || checkpoint.status === "expired") {
      this.conflict(entry, "checkpoint-archive-requires-reconciliation");
    }
    return undefined;
  }

  private conflict(entry: OutboxEntry, reason: string): never {
    this.outbox.markDeadLetter(entry.id, reason);
    throw new ReportConflictError(entry.id);
  }

  /** Calls whose results are not yet held by the platform. */
  static outstanding(checkpoint: ResumableCheckpoint): Set<string> {
    return new Set([...checkpoint.waitingCallIds, ...checkpoint.uncertainCallIds]);
  }

  private static deterministic(error: unknown): boolean {
    return error instanceof ApiError && !RETRYABLE_STATUS.has(error.status) && error.status < 500;
  }
}

function results(entry: OutboxEntry): Record<string, unknown>[] {
  return Array.isArray(entry.payload)
    ? entry.payload.filter(
        (item): item is Record<string, unknown> =>
          typeof item === "object" && item !== null && !Array.isArray(item),
      )
    : [];
}

function safeCode(error: unknown): string {
  if (error instanceof ApiError) {
    return error.detailCode && /^[A-Za-z0-9_.:-]{1,64}$/.test(error.detailCode)
      ? error.detailCode
      : `http-${error.status}`;
  }
  return "network-error";
}
