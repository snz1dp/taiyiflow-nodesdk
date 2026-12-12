import type { JsonValue } from "../transport/json.js";
import { NOOP_LOGGER, type Logger } from "../logger.js";
import { TaskExecutionState } from "./tasks.js";

const RECONCILE_CAPACITY = 1000;
const LOOKUP_FAILURE_COOLDOWN_MS = 60_000;

const TERMINAL_STATES: Readonly<Record<string, TaskExecutionState>> = {
  success: TaskExecutionState.SUCCESS,
  failed: TaskExecutionState.FAILED,
  offline: TaskExecutionState.FAILED,
  timeout: TaskExecutionState.TIMEOUT,
  cancelled: TaskExecutionState.CANCELLED,
};

/**
 * In-memory record of todos this worker dispatched as the source side. Only the identity and the
 * last observed platform terminal status are kept; the platform stays authoritative and nothing
 * survives a restart.
 */
export class TodoDispatchRegistry {
  private readonly capacity: number;
  private readonly terminalStatus = new Map<string, string>();

  constructor(capacity = RECONCILE_CAPACITY) {
    if (!(capacity > 0)) {
      throw new RangeError("capacity must be positive");
    }
    this.capacity = capacity;
  }

  register(taskId: string): void {
    const key = taskId.trim();
    if (!key) {
      return;
    }
    this.terminalStatus.delete(key);
    this.terminalStatus.set(key, "");
    while (this.terminalStatus.size > this.capacity) {
      const oldest = this.terminalStatus.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.terminalStatus.delete(oldest);
    }
  }

  status(taskId: string): string | undefined {
    return this.terminalStatus.get(taskId.trim());
  }

  /** Caches the platform terminal status; true only when the task is registered and the status is new. */
  recordTerminal(taskId: string, status: string): boolean {
    const key = taskId.trim();
    const known = this.terminalStatus.get(key);
    if (known === undefined || status === known) {
      return false;
    }
    this.terminalStatus.set(key, status);
    return true;
  }
}

export interface TaskResultReconcilerInit {
  readonly dispatchRegistry?: TodoDispatchRegistry;
  readonly capacity?: number;
  readonly cooldownMs?: number;
  readonly logger?: Logger;
}

/**
 * Read-only terminal reconciliation driven by `task_result` notifications. The only platform call
 * is the task-record lookup, and only for tasks this worker executed. A platform/local mismatch is
 * reported to the observer and never triggers a cancel, replay or local-state rewrite.
 */
export class TaskResultReconciler {
  private readonly lookup: (taskId: string) => Promise<JsonValue>;
  private readonly localState: (taskId: string) => TaskExecutionState | undefined;
  private readonly onMismatch: (
    taskId: string,
    platformStatus: string,
    localState: TaskExecutionState,
  ) => Promise<void> | void;
  private readonly dispatchRegistry: TodoDispatchRegistry | undefined;
  private readonly capacity: number;
  private readonly cooldownMs: number;
  private readonly logger: Logger;
  private readonly reconciled = new Map<string, null>();
  private readonly failedAt = new Map<string, number>();

  constructor(
    lookup: (taskId: string) => Promise<JsonValue>,
    localState: (taskId: string) => TaskExecutionState | undefined,
    onMismatch: (
      taskId: string,
      platformStatus: string,
      localState: TaskExecutionState,
    ) => Promise<void> | void,
    init: TaskResultReconcilerInit = {},
  ) {
    const capacity = init.capacity ?? RECONCILE_CAPACITY;
    const cooldownMs = init.cooldownMs ?? LOOKUP_FAILURE_COOLDOWN_MS;
    if (!(capacity > 0) || cooldownMs < 0) {
      throw new RangeError("capacity must be positive and cooldown non-negative");
    }
    this.lookup = lookup;
    this.localState = localState;
    this.onMismatch = onMismatch;
    this.dispatchRegistry = init.dispatchRegistry;
    this.capacity = capacity;
    this.cooldownMs = cooldownMs;
    this.logger = init.logger ?? NOOP_LOGGER;
  }

  /** Never throws: reconciliation must not break notification processing. */
  async onDelivery(delivery: Record<string, unknown>): Promise<void> {
    try {
      await this.reconcile(delivery);
    } catch (error) {
      this.logger.warn("task_result reconciliation failed unexpectedly", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async reconcile(delivery: Record<string, unknown>): Promise<void> {
    if (delivery["intent"] !== "task_result") {
      return;
    }
    const payload = delivery["payload"];
    if (!isRecord(payload)) {
      return;
    }
    const taskId = payload["task_id"];
    if (typeof taskId !== "string" || !taskId.trim()) {
      return;
    }
    const status = payload["status"];
    const notifiedStatus = typeof status === "string" ? status : "";
    const dedupKey = `${taskId}:${notifiedStatus}`;
    if (!claim(this.reconciled, dedupKey, this.capacity)) {
      return;
    }
    const localState = this.localState(taskId);
    if (localState === undefined) {
      if (this.dispatchRegistry?.recordTerminal(taskId, notifiedStatus)) {
        return;
      }
      // Not executed or dispatched by this worker: no platform call.
      this.logger.debug(`task_result for unknown task ${taskId}; no reconciliation query`);
      return;
    }
    const failedAt = this.failedAt.get(taskId);
    if (failedAt !== undefined && Date.now() - failedAt < this.cooldownMs) {
      // A delivery after the cooldown may reconcile the same status again.
      this.reconciled.delete(dedupKey);
      return;
    }
    let record: JsonValue;
    try {
      record = await this.lookup(taskId);
    } catch (error) {
      this.failedAt.set(taskId, Date.now());
      this.trim(this.failedAt);
      this.reconciled.delete(dedupKey);
      this.logger.warn(`task_result reconciliation lookup failed for task ${taskId}`, {
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    this.failedAt.delete(taskId);
    const platformStatus = isRecord(record) ? record["status"] : undefined;
    if (typeof platformStatus !== "string") {
      return;
    }
    const platformState = TERMINAL_STATES[platformStatus];
    if (platformState === undefined || platformState === localState) {
      return;
    }
    this.logger.warn(
      `task_result terminal mismatch for task ${taskId}: platform=${platformStatus}, local=${localState} (read-only, no action)`,
    );
    try {
      await this.onMismatch(taskId, platformStatus, localState);
    } catch (error) {
      this.logger.warn(`task_result mismatch observer failed for task ${taskId}`, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private trim(store: Map<string, number>): void {
    while (store.size > this.capacity) {
      const oldest = store.keys().next().value;
      if (oldest === undefined) {
        return;
      }
      store.delete(oldest);
    }
  }
}

function claim(store: Map<string, null>, key: string, capacity: number): boolean {
  if (store.has(key)) {
    return false;
  }
  store.set(key, null);
  while (store.size > capacity) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    store.delete(oldest);
  }
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
