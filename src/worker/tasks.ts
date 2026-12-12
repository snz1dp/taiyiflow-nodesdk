import {
  ApiError,
  ConfigurationError,
  ReportConflictError,
  TaiyiFlowError,
  TransportError,
  redact,
} from "../errors.js";
import type { JsonValue } from "../transport/json.js";
import type { JsonMapping, JsonObject } from "../transport/json.js";
import { definedAttributes, type Telemetry } from "../instrumentation.js";
import { NOOP_LOGGER, type Logger } from "../logger.js";
import type { RestClient } from "../transport/rest.js";
import { CollaborationTaskClient, ScheduleClient } from "../transport/platform.js";
import { TaskDispatch } from "../collaboration/models.js";

export const TaskExecutionState = {
  QUEUED: "queued",
  RUNNING: "running",
  PAUSED: "paused",
  SUCCESS: "success",
  FAILED: "failed",
  TIMEOUT: "timeout",
  CANCELLED: "cancelled",
  REPORT_UNKNOWN: "report_unknown",
} as const;
export type TaskExecutionState = (typeof TaskExecutionState)[keyof typeof TaskExecutionState];

const TERMINAL_STATES: ReadonlySet<string> = new Set([
  TaskExecutionState.SUCCESS,
  TaskExecutionState.FAILED,
  TaskExecutionState.TIMEOUT,
  TaskExecutionState.CANCELLED,
]);

export class TaskCancelledError extends TaiyiFlowError {}

/** Client-side schedule budget exhausted; `durationMs` is the measured run time. */
export class TaskTimeoutError extends TaiyiFlowError {
  constructor(
    message = "",
    readonly durationMs = 0,
  ) {
    super(message);
  }
}

/** Local-only shutdown detach: the platform run stays RUNNING for a restarted instance. */
export class TaskDetachedError extends TaiyiFlowError {}

export interface TaskControl {
  pause(): Promise<void>;
  resume(): Promise<void>;
  cancel(): Promise<void>;
  /** Local-only detach for worker shutdown; defaults to cancel. */
  detach?(): Promise<void>;
  invalidate(): void;
}

export type ProgressReporter = (progress: JsonValue) => Promise<void>;

/** Sends task.status(status=cancelled) over the collaboration WS; must raise when undeliverable. */
export type CancelledStatusSender = (
  taskId: string,
  cancelRequestId: string,
  expectedVersion: number | undefined,
) => Promise<void>;

/** Sends a schedule run report over the collaboration WS; must raise when undeliverable. */
export type ScheduleStatusSender = (report: ScheduleStatusReport) => Promise<void>;

export interface ScheduleStatusReport {
  readonly scheduleId: string;
  readonly runRecordId: string;
  readonly status: string;
  readonly result: Readonly<Record<string, unknown>> | undefined;
  readonly error: string | undefined;
  readonly durationMs: number | undefined;
  readonly cancelRequestId: string | undefined;
}

export interface WorkerTaskHandler {
  /** `signal` aborts on cancel or local detach; a handler that ignores it is abandoned, not awaited. */
  execute(
    task: TaskDispatch,
    progress: ProgressReporter,
    signal: AbortSignal,
  ): JsonValue | Promise<JsonValue>;
}

export interface TaskReporter {
  running(task: TaskDispatch, progress?: JsonValue): Promise<void>;
  success(task: TaskDispatch, result: JsonValue): Promise<void>;
  failure(task: TaskDispatch, error: string): Promise<void>;
  /** Only schedule run records accept the `timeout` status; other tasks fall back to failure. */
  timeout?(task: TaskDispatch, error: string, durationMs: number): Promise<void>;
  cancelled(task: TaskDispatch, cancelRequestId: string): Promise<void>;
}

export interface TaskExecution {
  readonly key: string;
  readonly task: TaskDispatch;
  readonly state: TaskExecutionState;
  readonly result: JsonValue | undefined;
  readonly error: string | undefined;
}

export interface TaskReservation {
  readonly execution: TaskExecution;
  readonly accepted: boolean;
}

interface MutableExecution extends TaskExecution {
  task: TaskDispatch;
  state: TaskExecutionState;
  result: JsonValue | undefined;
  error: string | undefined;
  controller: AbortController;
  control: TaskControl | undefined;
  detached: boolean;
  handlerStarted: boolean;
  cancelRequested: boolean;
  pauseRequested: boolean;
  cancelRequestId: string;
  pendingStatus: "success" | "failed" | "timeout" | "cancelled" | undefined;
  pendingDurationMs: number;
  pendingResult: JsonValue | undefined;
  pendingError: string | undefined;
  completedAt: number;
  lock: Promise<void>;
}

interface PendingCancel {
  readonly version: number;
  readonly cancelRequestId: string;
}

export interface TaskRunResult {
  readonly task_id: string;
  readonly status: TaskExecutionState;
  readonly result: JsonValue | undefined;
  readonly error: string | undefined;
}

const REGISTRY_CAPACITY_DEFAULT = 1024;

export class TaskExecutor {
  private readonly handler: WorkerTaskHandler;
  private readonly reporter: TaskReporter;
  private readonly registryCapacity: number;
  private readonly logger: Logger;
  private readonly telemetry: Telemetry | undefined;
  private readonly executions = new Map<string, MutableExecution>();
  // Cancels may arrive before the dispatch is registered; remember them so prepare() can refuse to start.
  private readonly pendingCancels = new Map<string, PendingCancel>();

  constructor(
    handler: WorkerTaskHandler,
    reporter: TaskReporter,
    init: { registryCapacity?: number; logger?: Logger; telemetry?: Telemetry } = {},
  ) {
    const capacity = init.registryCapacity ?? REGISTRY_CAPACITY_DEFAULT;
    if (capacity <= 0) {
      throw new ConfigurationError("Task registry capacity must be positive");
    }
    this.handler = handler;
    this.reporter = reporter;
    this.registryCapacity = capacity;
    this.logger = init.logger ?? NOOP_LOGGER;
    this.telemetry = init.telemetry;
  }

  get registrySize(): number {
    return this.executions.size;
  }

  prepare(task: TaskDispatch): TaskReservation {
    const key = taskKey(task);
    this.evictTerminal();
    const current = this.executions.get(key);
    if (current && !(isTerminal(current) && task.version > current.task.version)) {
      return { execution: current, accepted: false };
    }
    if (this.executions.size >= this.registryCapacity && !this.executions.has(key)) {
      return { execution: newExecution(key, task), accepted: false };
    }
    const execution = newExecution(key, task);
    this.executions.set(key, execution);
    this.applyPendingCancel(execution);
    return { execution, accepted: true };
  }

  /** Gives up an accepted reservation, for example when the handler cannot be started. */
  reject(reservation: TaskReservation): void {
    if (reservation.accepted) {
      this.executions.delete(reservation.execution.key);
    }
  }

  execute(reservation: TaskReservation): Promise<TaskExecutionState> {
    return this.executeReserved(reservation);
  }

  /** Runs `task` to a local terminal or `report_unknown` state without ever throwing. */
  async run(task: TaskDispatch): Promise<TaskRunResult> {
    const reservation = this.prepare(task);
    await this.executeReserved(reservation);
    return executionResult(reservation.execution);
  }

  /** Local state of a collaboration task id; undefined when this worker has no record. */
  stateOfTaskId(taskId: string): TaskExecutionState | undefined {
    if (!taskId.trim()) {
      return undefined;
    }
    return this.executions.get(`task:${taskId}`)?.state;
  }

  stateOf(task: TaskDispatch): TaskExecutionState | undefined {
    return this.executions.get(taskKey(task))?.state;
  }

  async registerControl(task: TaskDispatch, control: TaskControl): Promise<void> {
    const execution = this.executions.get(taskKey(task));
    if (!execution || execution.task !== task) {
      control.invalidate();
      return;
    }
    let replay: "cancel" | "pause" | undefined;
    await locked(execution, async () => {
      if (isTerminal(execution)) {
        control.invalidate();
        return;
      }
      const previous = execution.control;
      execution.control = control;
      if (previous && previous !== control) {
        previous.invalidate();
      }
      replay = execution.cancelRequested
        ? "cancel"
        : execution.pauseRequested
          ? "pause"
          : undefined;
    });
    if (replay === undefined) {
      return;
    }
    try {
      if (replay === "cancel") {
        await control.cancel();
      } else {
        await control.pause();
      }
    } catch {
      execution.state = TaskExecutionState.REPORT_UNKNOWN;
    }
  }

  unregisterControl(task: TaskDispatch, control: TaskControl): void {
    const execution = this.executions.get(taskKey(task));
    if (execution?.control === control) {
      execution.control = undefined;
    }
    control.invalidate();
  }

  async cancel(cancel: {
    taskId: string;
    version: number;
    cancelRequestId: string;
  }): Promise<boolean> {
    if (!cancel.taskId.trim()) {
      return false;
    }
    return this.cancelKey(`task:${cancel.taskId}`, cancel.version, cancel.cancelRequestId);
  }

  /** Platform cancel of a schedule run, anchored on `runRecordId`. */
  async scheduleCancel(cancel: { runRecordId: string; cancelRequestId: string }): Promise<boolean> {
    if (!cancel.runRecordId.trim()) {
      return false;
    }
    return this.cancelKey(`schedule:${cancel.runRecordId}`, 0, cancel.cancelRequestId);
  }

  async pauseAll(): Promise<void> {
    for (const execution of [...this.executions.values()]) {
      if (!execution.control || execution.state !== TaskExecutionState.RUNNING) {
        continue;
      }
      try {
        await execution.control.pause();
        execution.pauseRequested = true;
        execution.state = TaskExecutionState.PAUSED;
      } catch {
        execution.state = TaskExecutionState.REPORT_UNKNOWN;
      }
    }
  }

  async resumeAll(): Promise<void> {
    for (const execution of [...this.executions.values()]) {
      if (
        !execution.control ||
        execution.state !== TaskExecutionState.PAUSED ||
        execution.cancelRequested
      ) {
        continue;
      }
      try {
        await execution.control.resume();
        execution.pauseRequested = false;
        execution.state = TaskExecutionState.RUNNING;
      } catch {
        execution.state = TaskExecutionState.REPORT_UNKNOWN;
      }
    }
  }

  async cancelAll(requestPrefix: string): Promise<void> {
    for (const execution of [...this.executions.values()]) {
      if (isTerminal(execution)) {
        continue;
      }
      const cancelRequestId = `${requestPrefix}:${execution.key}`;
      if (execution.task.taskType === "schedule") {
        await this.scheduleCancel({
          runRecordId: execution.task.runRecordId,
          cancelRequestId,
        });
        continue;
      }
      await this.cancel({
        taskId: execution.task.taskId,
        version: execution.task.version,
        cancelRequestId,
      });
    }
  }

  /**
   * Local-only shutdown detach: releases local slots without cancelling or reporting to the
   * platform, so tasks stay RUNNING server-side for a restarted instance.
   */
  async detachAll(): Promise<void> {
    for (const execution of [...this.executions.values()]) {
      if (isTerminal(execution)) {
        continue;
      }
      execution.detached = true;
      try {
        await execution.control?.detach?.();
      } catch (error) {
        this.logger.warn(`Local detach failed for ${execution.key}`, {
          error: errorText(error),
        });
      }
      abortExecution(execution);
      await locked(execution, async () => {
        // REPORT_UNKNOWN is never reported; restart reconciliation restores the state from the platform.
        execution.state = TaskExecutionState.REPORT_UNKNOWN;
        execution.pendingStatus = undefined;
      });
    }
  }

  /**
   * Terminal outcome for an adopted task whose original run loop unwound during a local detach.
   * Reports exactly once and never re-executes the task.
   */
  async completeAdopted(
    task: TaskDispatch,
    result: JsonValue = null,
    error?: string,
  ): Promise<TaskExecutionState | undefined> {
    const key = taskKey(task);
    let execution = this.executions.get(key);
    if (!execution) {
      execution = newExecution(key, task);
      this.executions.set(key, execution);
    }
    const settled = await locked(
      execution,
      async () => isTerminal(execution) || execution.cancelRequested,
    );
    if (settled) {
      return execution.state;
    }
    return error === undefined
      ? this.completeSuccess(execution, result)
      : this.completeFailure(execution, error);
  }

  /** Retries terminal reports that earlier failed, after the connection is ready again. */
  async flushUnknownReports(): Promise<void> {
    for (const execution of [...this.executions.values()]) {
      if (execution.state !== TaskExecutionState.REPORT_UNKNOWN) {
        continue;
      }
      if (execution.pendingStatus === "success") {
        await this.completeSuccess(execution, execution.pendingResult ?? null);
      } else if (execution.pendingStatus === "failed") {
        await this.completeFailure(execution, execution.pendingError ?? "");
      } else if (execution.pendingStatus === "timeout") {
        await this.completeTimeout(
          execution,
          execution.pendingError ?? "",
          execution.pendingDurationMs,
        );
      } else if (execution.pendingStatus === "cancelled") {
        await this.completeCancellation(execution);
      }
    }
  }

  /** Restores local state from a platform task or run-record snapshot. */
  reconcile(snapshot: Readonly<Record<string, unknown>>): void {
    const taskId = text(snapshot, "task_id") || text(snapshot, "id");
    const runRecordId = text(snapshot, "run_record_id");
    if (!taskId && !runRecordId) {
      return;
    }
    const key = runRecordId ? `schedule:${runRecordId}` : `task:${taskId}`;
    const state = RECONCILED_STATES[text(snapshot, "status")];
    if (!state) {
      return;
    }
    const version = snapshot["version"];
    const snapshotVersion = typeof version === "number" && Number.isInteger(version) ? version : 0;
    const execution = this.executions.get(key);
    if (!execution) {
      this.executions.set(
        key,
        newExecution(
          key,
          TaskDispatch.fromPayload(snapshot, runRecordId ? "schedule" : "task"),
          state,
        ),
      );
      return;
    }
    if (snapshotVersion > 0 && execution.task.version > snapshotVersion) {
      return;
    }
    execution.state = state;
    if (isTerminal(execution)) {
      execution.pendingStatus = undefined;
      execution.pendingResult = undefined;
      execution.pendingError = undefined;
    }
  }

  private async executeReserved(reservation: TaskReservation): Promise<TaskExecutionState> {
    const { task } = reservation.execution;
    const span = this.telemetry?.startSpan(
      "worker.task",
      definedAttributes({ task_id: task.taskId, task_kind: task.taskKind }),
    );
    let state: TaskExecutionState;
    try {
      state = await this.runReserved(reservation);
    } catch (error) {
      span?.end({ error });
      throw error;
    }
    span?.setAttribute("task.state", state);
    span?.end();
    return state;
  }

  private async runReserved(reservation: TaskReservation): Promise<TaskExecutionState> {
    const execution = reservation.execution as MutableExecution;
    if (!reservation.accepted) {
      return execution.state;
    }
    let cancelled: boolean | undefined;
    const settled = await locked(execution, async () => {
      cancelled = execution.cancelRequested;
      if (!cancelled) {
        if (execution.state !== TaskExecutionState.QUEUED) {
          return true;
        }
        execution.handlerStarted = true;
        execution.state = TaskExecutionState.RUNNING;
      }
      return false;
    });
    if (settled) {
      return execution.state;
    }
    if (cancelled) {
      return this.completeCancellation(execution);
    }
    try {
      // The WS task.ack on dispatch already moved the task to acknowledged, so only
      // acknowledged -> running is reported here.
      await this.reporter.running(execution.task);
    } catch {
      if (execution.cancelRequested) {
        return this.completeCancellation(execution);
      }
      execution.state = TaskExecutionState.REPORT_UNKNOWN;
      return execution.state;
    }
    // A cancel may land during the running-report window; never start the handler for it.
    if (execution.cancelRequested) {
      return this.completeCancellation(execution);
    }
    let result: JsonValue;
    try {
      result = await this.invoke(execution);
    } catch (error) {
      if (execution.detached || error instanceof TaskDetachedError) {
        await locked(execution, async () => {
          execution.state = TaskExecutionState.REPORT_UNKNOWN;
          execution.pendingStatus = undefined;
        });
        return execution.state;
      }
      if (execution.cancelRequested || error instanceof TaskCancelledError) {
        return this.completeCancellation(execution);
      }
      if (error instanceof TaskTimeoutError) {
        return this.completeTimeout(execution, error.message, error.durationMs);
      }
      return this.completeFailure(execution, errorText(error));
    }
    if (execution.cancelRequested) {
      return this.completeCancellation(execution);
    }
    return this.completeSuccess(execution, result);
  }

  private async invoke(execution: MutableExecution): Promise<JsonValue> {
    const signal = execution.controller.signal;
    const running = Promise.resolve(
      this.handler.execute(
        execution.task,
        (progress) => this.progress(execution, progress),
        signal,
      ),
    );
    running.catch(() => undefined);
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        reject(execution.detached ? new TaskDetachedError() : new TaskCancelledError());
      };
      signal.addEventListener("abort", onAbort, { once: true });
      running.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  }

  private async progress(execution: MutableExecution, value: JsonValue): Promise<void> {
    if (!execution.cancelRequested && execution.state === TaskExecutionState.RUNNING) {
      await this.reporter.running(execution.task, value);
    }
  }

  private applyPendingCancel(execution: MutableExecution): void {
    const pending = this.pendingCancels.get(execution.key);
    if (!pending) {
      return;
    }
    this.pendingCancels.delete(execution.key);
    if (
      pending.version > 0 &&
      execution.task.version > 0 &&
      pending.version < execution.task.version
    ) {
      return;
    }
    if (pending.version > execution.task.version) {
      execution.task = execution.task.withVersion(pending.version);
    }
    execution.cancelRequested = true;
    execution.cancelRequestId = pending.cancelRequestId;
  }

  private putPendingCancel(key: string, pending: PendingCancel): void {
    this.pendingCancels.set(key, pending);
    while (this.pendingCancels.size > this.registryCapacity) {
      const oldest = this.pendingCancels.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.pendingCancels.delete(oldest);
      this.logger.warn(
        `Pending cancel registry exceeded capacity ${this.registryCapacity}; evicting oldest cancel for ${oldest} which may now start unchecked`,
      );
    }
  }

  private async cancelKey(key: string, version: number, cancelRequestId: string): Promise<boolean> {
    const execution = this.executions.get(key);
    if (!execution) {
      this.putPendingCancel(key, { version, cancelRequestId });
      return true;
    }
    this.pendingCancels.delete(key);
    const verdict = await locked(execution, async () => {
      if (version > 0 && execution.task.version > 0 && version < execution.task.version) {
        return false;
      }
      if (cancelRequestId && cancelRequestId === execution.cancelRequestId) {
        return true;
      }
      if (execution.state === TaskExecutionState.CANCELLED) {
        return true;
      }
      if (version > execution.task.version) {
        execution.task = execution.task.withVersion(version);
      }
      if (isTerminal(execution)) {
        return false;
      }
      execution.cancelRequested = true;
      execution.cancelRequestId = cancelRequestId;
      return undefined;
    });
    if (verdict !== undefined) {
      return verdict;
    }
    if (!execution.handlerStarted) {
      abortExecution(execution);
      await this.completeCancellation(execution);
      return true;
    }
    try {
      await execution.control?.cancel();
    } catch {
      execution.state = TaskExecutionState.REPORT_UNKNOWN;
      return true;
    } finally {
      abortExecution(execution);
    }
    await this.completeCancellation(execution);
    return true;
  }

  private async completeSuccess(
    execution: MutableExecution,
    result: JsonValue,
  ): Promise<TaskExecutionState> {
    return locked(execution, async () => {
      if (isTerminal(execution) || execution.cancelRequested) {
        return execution.state;
      }
      execution.pendingStatus = "success";
      execution.pendingResult = result;
      execution.pendingError = undefined;
      execution.result = result;
      execution.error = undefined;
      try {
        await this.reporter.success(execution.task, result);
        execution.state = TaskExecutionState.SUCCESS;
        execution.pendingStatus = undefined;
        execution.pendingResult = undefined;
      } catch {
        execution.state = TaskExecutionState.REPORT_UNKNOWN;
      }
      execution.completedAt = Date.now();
      return execution.state;
    });
  }

  private async completeFailure(
    execution: MutableExecution,
    error: string,
  ): Promise<TaskExecutionState> {
    return locked(execution, async () => {
      if (isTerminal(execution) || execution.cancelRequested) {
        return execution.state;
      }
      execution.pendingStatus = "failed";
      execution.pendingResult = undefined;
      execution.pendingError = redact(error) || "Task execution failed";
      execution.error = execution.pendingError;
      try {
        await this.reporter.failure(execution.task, execution.pendingError);
        execution.state = TaskExecutionState.FAILED;
        execution.pendingStatus = undefined;
        execution.pendingError = undefined;
      } catch {
        execution.state = TaskExecutionState.REPORT_UNKNOWN;
      }
      execution.completedAt = Date.now();
      return execution.state;
    });
  }

  private async completeTimeout(
    execution: MutableExecution,
    error: string,
    durationMs = 0,
  ): Promise<TaskExecutionState> {
    return locked(execution, async () => {
      if (isTerminal(execution) || execution.cancelRequested) {
        return execution.state;
      }
      execution.pendingStatus = "timeout";
      execution.pendingDurationMs = durationMs;
      execution.pendingResult = undefined;
      execution.pendingError = redact(error) || "Task execution timed out";
      execution.error = execution.pendingError;
      try {
        if (this.reporter.timeout) {
          await this.reporter.timeout(execution.task, execution.pendingError, durationMs);
        } else {
          await this.reporter.failure(execution.task, execution.pendingError);
        }
        execution.state = TaskExecutionState.TIMEOUT;
        execution.pendingStatus = undefined;
        execution.pendingDurationMs = 0;
        execution.pendingError = undefined;
      } catch {
        execution.state = TaskExecutionState.REPORT_UNKNOWN;
      }
      execution.completedAt = Date.now();
      return execution.state;
    });
  }

  private async completeCancellation(execution: MutableExecution): Promise<TaskExecutionState> {
    return locked(execution, async () => {
      if (isTerminal(execution)) {
        return execution.state;
      }
      execution.pendingStatus = "cancelled";
      execution.pendingResult = undefined;
      execution.pendingError = undefined;
      try {
        await this.reporter.cancelled(execution.task, execution.cancelRequestId);
        execution.state = TaskExecutionState.CANCELLED;
        execution.pendingStatus = undefined;
      } catch {
        execution.state = TaskExecutionState.REPORT_UNKNOWN;
      }
      execution.completedAt = Date.now();
      return execution.state;
    });
  }

  private evictTerminal(): void {
    while (this.executions.size >= this.registryCapacity) {
      let oldest: MutableExecution | undefined;
      for (const execution of this.executions.values()) {
        if (isTerminal(execution) && (!oldest || execution.completedAt < oldest.completedAt)) {
          oldest = execution;
        }
      }
      if (!oldest) {
        return;
      }
      this.executions.delete(oldest.key);
    }
  }
}

export class PlatformTaskReporter implements TaskReporter {
  private readonly tasks: CollaborationTaskClient;
  private readonly schedules: ScheduleClient;
  private cancelledStatusSender: CancelledStatusSender | undefined;
  private cancelledFeedbackIdentity: { clientId: string; deviceId: string } | undefined;
  private scheduleStatusSender: ScheduleStatusSender | undefined;

  constructor(rest: RestClient) {
    this.tasks = new CollaborationTaskClient(rest);
    this.schedules = new ScheduleClient(rest);
  }

  /** Wires the collaboration-WS sender for cancelled terminal confirmation. */
  setCancelledStatusSender(sender: CancelledStatusSender): this {
    this.cancelledStatusSender = sender;
    return this;
  }

  /** Enables the REST feedback channel for cancelled confirmation; without it only the WS sender is used. */
  setCancelledFeedbackIdentity(clientId: string, deviceId: string): this {
    this.cancelledFeedbackIdentity = { clientId, deviceId };
    return this;
  }

  /** Once wired, schedule reports travel over the WS only; a failed send raises instead of falling back to REST. */
  setScheduleStatusSender(sender: ScheduleStatusSender): this {
    this.scheduleStatusSender = sender;
    return this;
  }

  /** Report dispatched -> acknowledged for REST-only flows; schedule runs keep running semantics. */
  async acknowledged(task: TaskDispatch): Promise<void> {
    if (isSchedule(task)) {
      await this.reportSchedule(task, { status: "running" });
      return;
    }
    await this.reportTask(task, "acknowledged");
  }

  async running(task: TaskDispatch, progress?: JsonValue): Promise<void> {
    if (isSchedule(task)) {
      await this.reportSchedule(task, { status: "running" });
      return;
    }
    // With progress this is an in-flight update: the platform rejects running -> running (409),
    // so only status_payload is sent.
    if (progress !== undefined && progress !== null) {
      await this.reportTask(task, "progress", { progress });
    } else {
      await this.reportTask(task, "running");
    }
  }

  async success(task: TaskDispatch, result: JsonValue): Promise<void> {
    const payload = objectPayload(result, "result");
    if (isSchedule(task)) {
      await this.reportSchedule(task, { status: "success", result_payload: payload });
      return;
    }
    await this.reportTask(task, "success", { result: payload });
  }

  async failure(task: TaskDispatch, error: string): Promise<void> {
    const message = redact(error) || "Task execution failed";
    if (isSchedule(task)) {
      await this.reportSchedule(task, { status: "failed", error_message: message });
      return;
    }
    await this.reportTask(task, "failed", { detail: message });
  }

  async timeout(task: TaskDispatch, error: string, durationMs = 0): Promise<void> {
    const message = redact(error) || "Task execution timed out";
    if (isSchedule(task)) {
      // Only schedule run records accept the timeout terminal status.
      await this.reportSchedule(task, { status: "timeout", error_message: message }, durationMs);
      return;
    }
    await this.failure(task, message);
  }

  async cancelled(task: TaskDispatch, cancelRequestId: string): Promise<void> {
    if (isSchedule(task)) {
      await this.reportSchedule(task, {
        status: "cancelled",
        status_payload: { cancel_request_id: cancelRequestId },
      });
      return;
    }
    // REST PATCH rejects cancelled (422): the confirmation goes over REST feedback, falling back
    // to the collaboration WS. When both are unusable the call raises so the executor records
    // REPORT_UNKNOWN and flushUnknownReports() retries once the connection is ready.
    if (!task.taskId.trim()) {
      throw new ConfigurationError("Platform reporting requires task_id");
    }
    let snapshot: Record<string, unknown> = {};
    for (let attempt = 0; attempt < 2; attempt += 1) {
      snapshot = object(await this.tasks.get(task.taskId));
      if (matchesTerminal(snapshot, "cancelled", undefined, cancelRequestId)) {
        return;
      }
      requireMutable(snapshot, task.taskId, "cancelled");
      if (!this.cancelledFeedbackIdentity) {
        break;
      }
      try {
        if (await this.reportCancelledOverRest(task.taskId, snapshot, cancelRequestId)) {
          return;
        }
        break;
      } catch (error) {
        // 409: the task changed under us; re-read once.
        if (!(error instanceof ApiError) || error.status !== 409 || attempt === 1) {
          throw error;
        }
      }
    }
    const sender = this.cancelledStatusSender;
    if (!sender) {
      throw new TransportError(
        "Cancelled confirmation requires the collaboration WS task.status channel; no sender wired (REST PATCH rejects status=cancelled)",
      );
    }
    const version = snapshot["version"];
    await sender(
      task.taskId,
      cancelRequestId,
      typeof version === "number" && Number.isInteger(version) ? version : undefined,
    );
  }

  /** True once the platform shows the task as cancelled; false when the caller should fall back to WS. */
  private async reportCancelledOverRest(
    taskId: string,
    snapshot: Record<string, unknown>,
    cancelRequestId: string,
  ): Promise<boolean> {
    const identity = this.cancelledFeedbackIdentity;
    const statusPayload: Record<string, unknown> = {};
    if (cancelRequestId.trim()) {
      statusPayload["cancel_request_id"] = cancelRequestId;
    }
    const fields: Record<string, unknown> = {
      status: "cancelled",
      client_id: identity?.clientId ?? "",
      device_id: identity?.deviceId ?? "",
      status_payload: statusPayload,
    };
    const version = snapshot["version"];
    if (typeof version === "number" && Number.isInteger(version)) {
      fields["expected_version"] = version;
    }
    try {
      await this.tasks.feedback(taskId, "status", fields as JsonObject);
    } catch (error) {
      if (error instanceof ApiError && (error.status === 409 || error.status === 401)) {
        throw error;
      }
      return false;
    }
    return object(await this.tasks.get(taskId))["status"] === "cancelled";
  }

  private async reportTask(
    task: TaskDispatch,
    status: string,
    init: {
      result?: Record<string, unknown>;
      progress?: JsonValue;
      detail?: string;
    } = {},
  ): Promise<void> {
    if (!task.taskId.trim()) {
      throw new ConfigurationError("Platform reporting requires task_id");
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const snapshot = object(await this.tasks.get(task.taskId));
      if (matchesTerminal(snapshot, status, init.result, init.detail)) {
        return;
      }
      requireMutable(snapshot, task.taskId, status);
      const version = snapshot["version"];
      const options = {
        expectedVersion:
          typeof version === "number" && Number.isInteger(version) ? version : undefined,
      };
      try {
        switch (status) {
          case "acknowledged":
            await this.tasks.acknowledged(task.taskId, options);
            break;
          case "running":
            await this.tasks.running(task.taskId, undefined, options);
            break;
          case "progress":
            await this.tasks.progress(task.taskId, init.progress, options);
            break;
          case "success":
            await this.tasks.success(task.taskId, init.result as JsonValue, options);
            break;
          case "failed":
            await this.tasks.failure(task.taskId, init.detail, options);
            break;
          default:
            // cancelled is routed via cancelled(); REST PATCH would be 422.
            throw new ConfigurationError(`Unsupported task report status ${status}`);
        }
        return;
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 409 || attempt === 1) {
          throw error;
        }
      }
    }
  }

  private async reportSchedule(
    task: TaskDispatch,
    report: Record<string, unknown>,
    durationMs?: number,
  ): Promise<void> {
    if (!task.runRecordId.trim()) {
      throw new ConfigurationError("Schedule reporting requires run_record_id");
    }
    const sender = this.scheduleStatusSender;
    if (sender) {
      const statusPayload = report["status_payload"];
      const result = report["result_payload"];
      await sender({
        scheduleId: task.scheduleId,
        runRecordId: task.runRecordId,
        status: text(report, "status"),
        result: isRecord(result) ? result : undefined,
        error: text(report, "error_message") || undefined,
        durationMs,
        cancelRequestId: isRecord(statusPayload) ? text(statusPayload, "cancel_request_id") : "",
      });
      return;
    }
    await this.schedules.report(task.runRecordId, {
      ...report,
      ...(durationMs === undefined ? {} : { duration_ms: durationMs }),
    } as JsonMapping);
  }
}

const RECONCILED_STATES: Readonly<Record<string, TaskExecutionState>> = {
  success: TaskExecutionState.SUCCESS,
  failed: TaskExecutionState.FAILED,
  offline: TaskExecutionState.FAILED,
  timeout: TaskExecutionState.TIMEOUT,
  cancelled: TaskExecutionState.CANCELLED,
  dispatched: TaskExecutionState.REPORT_UNKNOWN,
  acknowledged: TaskExecutionState.REPORT_UNKNOWN,
  running: TaskExecutionState.REPORT_UNKNOWN,
  pending: TaskExecutionState.REPORT_UNKNOWN,
};

function newExecution(
  key: string,
  task: TaskDispatch,
  state: TaskExecutionState = TaskExecutionState.QUEUED,
): MutableExecution {
  return {
    key,
    task,
    state,
    result: undefined,
    error: undefined,
    controller: new AbortController(),
    control: undefined,
    detached: false,
    handlerStarted: false,
    cancelRequested: false,
    pauseRequested: false,
    cancelRequestId: "",
    pendingStatus: undefined,
    pendingDurationMs: 0,
    pendingResult: undefined,
    pendingError: undefined,
    completedAt: Date.now(),
    lock: Promise.resolve(),
  };
}

function taskKey(task: TaskDispatch): string {
  if (task.taskType === "schedule") {
    if (!task.runRecordId.trim()) {
      throw new ConfigurationError("Schedule task requires run_record_id");
    }
    return `schedule:${task.runRecordId}`;
  }
  if (!task.taskId.trim()) {
    throw new ConfigurationError("Collaboration task requires task_id");
  }
  return `task:${task.taskId}`;
}

function executionResult(execution: TaskExecution): TaskRunResult {
  return {
    task_id: execution.task.taskId,
    status: execution.state,
    result: execution.result,
    error: execution.error,
  };
}

function abortExecution(execution: MutableExecution): void {
  execution.controller.abort(
    execution.detached ? new TaskDetachedError() : new TaskCancelledError(),
  );
}

function isTerminal(execution: TaskExecution): boolean {
  return TERMINAL_STATES.has(execution.state);
}

function isSchedule(task: TaskDispatch): boolean {
  return task.taskType === "schedule";
}

async function locked<T>(execution: MutableExecution, fn: () => Promise<T>): Promise<T> {
  const previous = execution.lock;
  let release!: () => void;
  execution.lock = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await fn();
  } finally {
    release();
  }
}

function matchesTerminal(
  snapshot: Record<string, unknown>,
  target: string,
  result: Readonly<Record<string, unknown>> | undefined,
  detail: string | undefined,
): boolean {
  const status = text(snapshot, "status");
  if (!TERMINAL_PLATFORM_STATUSES.has(status) || status !== target) {
    return false;
  }
  if (target === "success") {
    return JSON.stringify(snapshot["result_payload"]) === JSON.stringify(result);
  }
  if (target === "failed") {
    return text(snapshot, "error_message") === (detail ?? "");
  }
  if (target === "cancelled") {
    // A top-level cancel_request_id wins; the nested one is used only when it is absent or empty.
    const payload = snapshot["status_payload"];
    const actual =
      text(snapshot, "cancel_request_id") ||
      (isRecord(payload) ? text(payload, "cancel_request_id") : "");
    return actual === (detail ?? "");
  }
  return true;
}

const TERMINAL_PLATFORM_STATUSES: ReadonlySet<string> = new Set([
  "success",
  "failed",
  "cancelled",
  "timeout",
  "offline",
]);

function requireMutable(snapshot: Record<string, unknown>, taskId: string, target: string): void {
  const status = text(snapshot, "status");
  if (TERMINAL_PLATFORM_STATUSES.has(status)) {
    throw new ReportConflictError(
      `Platform task ${taskId} is already ${status}; cannot report ${target}`,
    );
  }
}

function object(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new ConfigurationError("Platform task snapshot must be an object");
  }
  return value;
}

function objectPayload(value: JsonValue | undefined, field: string): Record<string, unknown> {
  return isRecord(value) ? { ...value } : { [field]: value };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: Readonly<Record<string, unknown>>, name: string): string {
  const result = value[name];
  return typeof result === "string" ? result : "";
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
