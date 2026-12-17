type Payload = Readonly<Record<string, unknown>>;

/** A task the platform dispatched over the collaboration socket; `payload` keeps the raw envelope body. */
export class TaskDispatch {
  private constructor(
    readonly taskId: string,
    readonly taskKind: string,
    readonly taskType: string,
    readonly version: number,
    readonly flowId: string,
    readonly inputValue: string,
    readonly sessionId: string,
    readonly childSessionId: string,
    readonly childRunId: string,
    readonly sourceSessionId: string,
    readonly sourceRunId: string,
    readonly sourceMessageId: string,
    readonly scheduleId: string,
    readonly runRecordId: string,
    readonly requestMode: string,
    readonly instanceId: string,
    readonly payload: Readonly<Record<string, unknown>>,
    readonly targetPrincipalId: string,
    readonly sourcePrincipalType: string,
    // A principal id only for source_principal_type=agent; the user form carries a raw userid.
    readonly sourcePrincipalId: string,
    readonly files: readonly string[] | undefined,
    /** Dispatch run options (reasoning, thinking_effort, model, internet_search, knowledge scopes/docs). */
    readonly runOptions: Readonly<Record<string, unknown>>,
  ) {}

  static fromPayload(payload: Payload, taskType: string): TaskDispatch {
    const commandValue = payload["command_payload"] ?? payload["command"];
    const command = isRecord(commandValue) ? commandValue : payload;
    const childSessionId = firstText(command, payload, "child_session_id");
    let sessionId = firstText(command, payload, "session_id");
    if (text(payload, "task_kind") === "dialogue_subtask" && childSessionId) {
      sessionId = childSessionId;
    }
    return new TaskDispatch(
      text(payload, "task_id") || text(payload, "id"),
      text(payload, "task_kind"),
      taskType,
      integer(payload["version"]),
      firstText(command, payload, "flow_id"),
      firstText(command, payload, "input_value") ||
        firstText(command, payload, "input") ||
        firstText(command, payload, "prompt"),
      sessionId,
      childSessionId,
      firstText(command, payload, "child_run_id"),
      text(payload, "source_session_id"),
      text(payload, "source_run_id"),
      text(payload, "source_message_id"),
      text(payload, "schedule_id"),
      text(payload, "run_record_id"),
      firstText(command, payload, "request_mode"),
      text(payload, "instance_id"),
      payload,
      firstText(command, payload, "target_principal_id"),
      text(payload, "source_principal_type"),
      text(payload, "source_principal_id"),
      files(command["files"]),
      runOptions(commandValue),
    );
  }

  withVersion(version: number): TaskDispatch {
    return version === this.version
      ? this
      : TaskDispatch.fromPayload({ ...this.payload, version }, this.taskType);
  }
}

export class TaskCancel {
  private constructor(
    readonly taskId: string,
    readonly taskKind: string,
    readonly version: number,
    readonly sourcePrincipalType: string,
    readonly correlationId: string,
    readonly cancelRequestId: string,
    readonly cancelRequestedAt: string,
    readonly payload: Readonly<Record<string, unknown>>,
  ) {}

  static fromPayload(payload: Payload): TaskCancel {
    return new TaskCancel(
      text(payload, "task_id"),
      text(payload, "task_kind"),
      integer(payload["version"]),
      text(payload, "source_principal_type"),
      text(payload, "correlation_id"),
      text(payload, "cancel_request_id"),
      text(payload, "cancel_requested_at"),
      payload,
    );
  }
}

/** A `schedule_task.cancel` body; a schedule run has no task id, so `runRecordId` is the cancel anchor. */
export class ScheduleCancel {
  private constructor(
    readonly scheduleId: string,
    readonly runRecordId: string,
    readonly cancelRequestId: string,
    readonly cancelRequestedAt: string,
    readonly payload: Readonly<Record<string, unknown>>,
  ) {}

  static fromPayload(payload: Payload): ScheduleCancel {
    return new ScheduleCancel(
      text(payload, "schedule_id"),
      text(payload, "run_record_id"),
      text(payload, "cancel_request_id"),
      text(payload, "cancel_requested_at"),
      payload,
    );
  }
}

export class ReleasePush {
  constructor(
    readonly version: string,
    readonly payload: Readonly<Record<string, unknown>>,
  ) {}
}

/** An `agent_loop.resume_requested` body. */
export class ResumeRequest {
  private constructor(
    readonly notificationId: string,
    readonly checkpointId: string,
    readonly checkpointVersion: number,
    readonly sessionId: string,
    readonly runId: string,
    readonly flowId: string,
    readonly resumeStage: string,
    readonly reason: string,
    readonly expiresAt: string | undefined,
    readonly payload: Readonly<Record<string, unknown>>,
  ) {}

  static fromPayload(payload: Payload): ResumeRequest {
    return new ResumeRequest(
      text(payload, "notification_id"),
      text(payload, "checkpoint_id"),
      integer(payload["checkpoint_version"]),
      text(payload, "session_id"),
      text(payload, "run_id"),
      text(payload, "flow_id"),
      text(payload, "resume_stage"),
      text(payload, "reason"),
      text(payload, "expires_at") || undefined,
      payload,
    );
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(payload: Payload, field: string): string {
  const value = payload[field];
  return typeof value === "string" ? value : "";
}

function firstText(primary: Payload, fallback: Payload, field: string): string {
  return text(primary, field) || text(fallback, field);
}

function integer(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) ? value : 0;
}

function files(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const names = value.flatMap((item) =>
    typeof item === "string" && item.trim() !== "" ? [item.trim()] : [],
  );
  return names.length > 0 ? names : undefined;
}

const RUN_OPTION_FLAGS = new Set(["reasoning", "internet_search"]);
const RUN_OPTION_TEXTS = new Set(["thinking_effort", "model"]);
const RUN_OPTION_LISTS = new Set(["knowledge_scopes", "knowledge_docs"]);

function runOptions(value: unknown): Readonly<Record<string, unknown>> {
  const options: Record<string, unknown> = {};
  if (!isRecord(value)) {
    return options;
  }
  for (const [key, item] of Object.entries(value)) {
    if (RUN_OPTION_FLAGS.has(key) && typeof item === "boolean") {
      options[key] = item;
    } else if (RUN_OPTION_TEXTS.has(key) && typeof item === "string" && item.trim() !== "") {
      options[key] = item;
    } else if (
      RUN_OPTION_LISTS.has(key) &&
      Array.isArray(item) &&
      item.length > 0 &&
      item.every((entry) => typeof entry === "string" && entry.trim() !== "")
    ) {
      options[key] = [...item];
    }
  }
  return options;
}
