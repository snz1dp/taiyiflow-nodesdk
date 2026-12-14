import { z } from "zod";
import type { RequestType } from "./constants.js";
import { copyRequestOptions, type ChatRequest } from "./chat-request.js";
import { StreamEvent } from "./stream-event.js";
import { isRecord, looseWireModel } from "./wire.js";

// The platform serializes an absent optional text as null; keep the public shape `string | undefined`.
const text = z
  .string()
  .nullable()
  .optional()
  .transform((value) => value ?? undefined);
const idList = z.array(z.string()).default([]);

const agentLoopControlResultModel = looseWireModel("AgentLoopControlResult", {
  session_id: z.string(),
  run_id: z.string(),
  status: z.string(),
  request_id: z.string(),
  checkpoint_id: text,
  subtask_cancel_requested: z.int().default(0),
  subtask_cancel_pending: z.int().default(0),
  subtask_cancel_failed: z.boolean().default(false),
});

export type AgentLoopControlResult = ReturnType<typeof agentLoopControlResultModel.fromWire>;
export const AgentLoopControlResult = { fromWire: agentLoopControlResultModel.fromWire };

const resumableCheckpointModel = looseWireModel("ResumableCheckpoint", {
  id: z.string(),
  flow_id: z.string(),
  session_id: z.string(),
  run_id: z.string(),
  origin_client_id: text,
  origin_device_id: text,
  status: z.string(),
  version: z.int(),
  resume_stage: text,
  pause_reason: text,
  requires_user_resume: z.boolean().default(false),
  waiting_call_ids: idList,
  pending_call_ids: idList,
  uncertain_call_ids: idList,
  last_submission_id: text,
  last_submission_hash: text,
  updated_at: text,
  expires_at: text,
});

export type ResumableCheckpoint = ReturnType<typeof resumableCheckpointModel.fromWire>;
export const ResumableCheckpoint = { fromWire: resumableCheckpointModel.fromWire };

export function hasUncertainSideEffects(checkpoint: ResumableCheckpoint): boolean {
  return checkpoint.pendingCallIds.length > 0 || checkpoint.uncertainCallIds.length > 0;
}

function nonblank(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function isIndex(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

function isEmptyArray(value: unknown): boolean {
  return !Array.isArray(value) || value.length === 0;
}

function replaceIds(target: string[], values: unknown): void {
  if (!Array.isArray(values)) {
    return;
  }
  target.splice(
    0,
    target.length,
    ...values.filter((item): item is string => nonblank(item) !== undefined),
  );
}

export class RunContext {
  runId: string | undefined;
  checkpointId: string | undefined;
  checkpointVersion: number | undefined;
  afterEventId: string | undefined;
  executionAttemptId: string | undefined;
  lastInputValue: string | undefined;
  lastTweaks: Record<string, unknown> = {};
  lastInputFiles: string[] = [];
  requestType: RequestType | undefined;
  recoveryGeneration = 0;
  persisted = false;
  lastRequest: ChatRequest | undefined;
  optionsSnapshot: ChatRequest | undefined;
  availableTools: unknown[] | undefined;
  /** Finalized client_mcp_servers snapshot replayed by attach/resume recovery and retry/repeat. */
  clientMcpServers: Record<string, unknown> | string | undefined;
  clientSkillPackages: Record<string, unknown>[] = [];
  requestedSkillNames: string[] = [];
  skillDiagnostics: string[] = [];
  /** Observation-only suspension tracking; never fed back into resume requests or recovery decisions. */
  waitingCallIds: string[] = [];
  uncertainCallIds: string[] = [];
  /** Authoritative run state from the attach run_snapshot. */
  snapshotRunStatus: string | undefined;
  snapshotCheckpointResumable = false;
  snapshotConsumed = false;
  networkFreezeSeen = false;
  retryAfterHintSeconds: number | undefined;

  constructor(init: Readonly<Partial<RunContext>> = {}) {
    Object.assign(this, init);
  }

  begin(request: ChatRequest): void {
    this.runId = request.runId;
    this.checkpointId = request.checkpointId;
    this.checkpointVersion = request.checkpointVersion;
    this.afterEventId = request.afterEventId;
    this.executionAttemptId = request.executionAttemptId;
    this.lastInputValue = request.inputValue;
    this.lastTweaks = { ...request.tweaks };
    this.lastInputFiles = [...(request.files ?? [])];
    this.requestType = request.requestType;
    this.clientMcpServers = structuredClone(request.clientMcpServers);
    this.clientSkillPackages = structuredClone(
      Array.isArray(request.clientSkillPackages) ? request.clientSkillPackages : [],
    );
    this.requestedSkillNames = [...(request.requestedSkillNames ?? [])];
    this.skillDiagnostics = [];
    this.lastRequest = structuredClone(request);
    const snapshot = {} as ChatRequest;
    copyRequestOptions(snapshot, request);
    this.optionsSnapshot = snapshot;
    this.persisted = false;
    this.waitingCallIds = [];
    this.uncertainCallIds = [];
    this.snapshotRunStatus = undefined;
    this.snapshotCheckpointResumable = false;
    this.snapshotConsumed = false;
    this.networkFreezeSeen = false;
    this.retryAfterHintSeconds = undefined;
  }

  nextRecoveryGeneration(): number {
    this.recoveryGeneration += 1;
    return this.recoveryGeneration;
  }

  updateControl(result: AgentLoopControlResult, expectedGeneration: number): boolean {
    if (this.recoveryGeneration !== expectedGeneration) {
      return false;
    }
    this.runId = result.runId || this.runId;
    this.checkpointId = result.checkpointId || this.checkpointId;
    return true;
  }

  updateCheckpoint(checkpoint: ResumableCheckpoint, expectedGeneration: number): boolean {
    if (this.recoveryGeneration !== expectedGeneration) {
      return false;
    }
    this.runId = checkpoint.runId;
    this.checkpointId = checkpoint.id;
    this.checkpointVersion = checkpoint.version;
    this.persisted = true;
    return true;
  }

  adoptExecution(
    runId: string | undefined,
    executionAttemptId: string | undefined,
    expectedGeneration: number,
  ): boolean {
    if (
      this.recoveryGeneration !== expectedGeneration ||
      !runId ||
      (this.runId !== undefined && this.runId !== runId)
    ) {
      return false;
    }
    this.runId = runId;
    if (executionAttemptId) {
      this.executionAttemptId = executionAttemptId;
    }
    return true;
  }

  update(event: StreamEvent): void {
    if (!isRecord(event.data)) {
      return;
    }
    const data = event.data;
    const eventRunId = nonblank(data["run_id"]);
    if (this.runId && eventRunId && this.runId !== eventRunId) {
      return;
    }
    if (eventRunId) {
      this.runId = eventRunId;
    }
    const attemptId = nonblank(data["execution_attempt_id"]);
    if (attemptId) {
      this.executionAttemptId = attemptId;
    }
    const eventId = nonblank(data["event_id"]);
    if (eventId) {
      this.afterEventId = eventId;
      this.persisted = true;
    }
    const checkpointId = nonblank(data["checkpoint_id"]);
    if (checkpointId) {
      this.checkpointId = checkpointId;
    }
    const version = data["checkpoint_version"];
    if (isIndex(version)) {
      this.checkpointVersion = version;
    }
    // The freeze fact is recorded whatever the event order; a user pause checkpoint never matches.
    if (event.isNetworkFreezeRequested || event.isNetworkResumableCheckpoint) {
      this.networkFreezeSeen = true;
      const hint = event.retryAfterSeconds;
      if (hint !== undefined) {
        this.retryAfterHintSeconds = hint;
      }
    }
    const status = event.toolCallStatus;
    if (status) {
      const callId = nonblank(status["call_id"]);
      const callStatus = nonblank(status["status"]);
      if (callId) {
        this.settleCall(callId, callStatus);
      }
    } else if (event.isAgentLoopWaiting) {
      replaceIds(this.waitingCallIds, data["waiting_call_ids"]);
      replaceIds(this.uncertainCallIds, data["uncertain_call_ids"]);
    } else if (event.isToolSuspendCheckpoint) {
      // The checkpoint-created event is the authoritative suspension set: a ready checkpoint means
      // the backfill landed and ids observed waiting earlier are stale.
      if (event.checkpointStatus === "ready") {
        this.waitingCallIds = [];
        this.uncertainCallIds = [];
      } else {
        replaceIds(this.waitingCallIds, data["waiting_call_ids"]);
        replaceIds(this.uncertainCallIds, data["uncertain_call_ids"]);
      }
    } else if (event.isRunSnapshot) {
      this.updateSnapshot(event);
    }
  }

  get hasOutstandingSuspensions(): boolean {
    return this.waitingCallIds.length > 0 || this.uncertainCallIds.length > 0;
  }

  /** True when the attach run_snapshot proved the run is frozen at a ready, auto-resumable checkpoint. */
  get isSnapshotResumable(): boolean {
    return (
      this.snapshotCheckpointResumable &&
      this.snapshotRunStatus === "ready" &&
      !this.snapshotConsumed
    );
  }

  /** Consume the freeze fact: it drove one DISCONNECTED settlement; a later freeze re-arms it. */
  consumeNetworkFreeze(): void {
    this.networkFreezeSeen = false;
  }

  noteRetryAfterHint(seconds: number): void {
    if (seconds >= 0) {
      this.retryAfterHintSeconds = seconds;
    }
  }

  /** Mark the attach snapshot consumed: a resume/restart has begun, so its terminal close is authoritative. */
  consumeSnapshot(): void {
    this.snapshotConsumed = true;
  }

  /** Adopt a platform-confirmed waiting freeze while no run identity is known locally. */
  adoptWaitingRun(runId: string): boolean {
    if (this.runId !== undefined || !runId.trim()) {
      return false;
    }
    this.runId = runId;
    this.waitingCallIds = [];
    this.uncertainCallIds = [];
    return true;
  }

  private settleCall(callId: string, callStatus: string | undefined): void {
    if (callStatus === "waiting") {
      if (!this.waitingCallIds.includes(callId)) {
        this.waitingCallIds.push(callId);
      }
    } else if (callStatus === "uncertain") {
      if (!this.uncertainCallIds.includes(callId)) {
        this.uncertainCallIds.push(callId);
      }
    } else if (callStatus !== undefined) {
      // Any other status (success/error/cancelled/...) resolves the wait.
      this.waitingCallIds = this.waitingCallIds.filter((id) => id !== callId);
      this.uncertainCallIds = this.uncertainCallIds.filter((id) => id !== callId);
    }
  }

  private updateSnapshot(event: StreamEvent): void {
    // A fresh snapshot supersedes a consumed one; otherwise a stale snapshot_consumed would
    // make a later attach's frozen ready snapshot read as non-resumable.
    this.snapshotConsumed = false;
    this.snapshotRunStatus = event.runStatus;
    const checkpoint = event.snapshotCheckpoint;
    this.snapshotCheckpointResumable =
      checkpoint !== undefined &&
      checkpoint["status"] === "ready" &&
      checkpoint["requires_user_resume"] !== true &&
      isEmptyArray(checkpoint["waiting_call_ids"]) &&
      isEmptyArray(checkpoint["uncertain_call_ids"]);
    if (checkpoint) {
      const snapshotCheckpointId = nonblank(checkpoint["id"]);
      if (snapshotCheckpointId) {
        this.checkpointId = snapshotCheckpointId;
      }
      const version = checkpoint["version"];
      if (isIndex(version)) {
        this.checkpointVersion = version;
      }
    }
  }
}
