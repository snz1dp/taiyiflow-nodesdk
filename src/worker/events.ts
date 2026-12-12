export const WorkerEventKind = {
  CONNECTION: "connection",
  TASK: "task",
  OUTBOX: "outbox",
  ERROR: "error",
} as const;
export type WorkerEventKind = (typeof WorkerEventKind)[keyof typeof WorkerEventKind];

export interface WorkerEventInit {
  readonly kind: WorkerEventKind;
  readonly action: string;
  readonly detail?: Readonly<Record<string, unknown>>;
  readonly occurredAt?: string;
}

/**
 * A single worker observation. `action` is one of `connected` / `disconnected` / `kicked` /
 * `refused` for connections, `started` / `finished` for tasks, `flushed` / `flush_failed` for
 * the outbox and the error stage (`start` / `task` / `drain` / `report-outbox` / `hook`) for
 * errors. Events carry identifiers and state only, never tokens or tool result bodies.
 */
export class WorkerEvent {
  readonly kind: WorkerEventKind;
  readonly action: string;
  readonly detail: Readonly<Record<string, unknown>>;
  readonly occurredAt: string;

  constructor(init: WorkerEventInit) {
    this.kind = init.kind;
    this.action = init.action;
    this.detail = init.detail ?? {};
    this.occurredAt = init.occurredAt ?? new Date().toISOString();
  }
}
