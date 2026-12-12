import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { OutboxError, ReportConflictError } from "../errors.js";
import { NOOP_LOGGER, type Logger } from "../logger.js";

export const OutboxType = {
  CLIENT_TOOL_RESULT: "client_tool_result",
  CHECKPOINT_TOOL_RESULTS: "checkpoint_tool_results",
} as const;
export type OutboxType = (typeof OutboxType)[keyof typeof OutboxType];

export const OutboxStatus = {
  PENDING: "pending",
  REPORTING: "reporting",
  DEAD_LETTER: "dead_letter",
} as const;
export type OutboxStatus = (typeof OutboxStatus)[keyof typeof OutboxStatus];

export interface OutboxLimits {
  readonly maxEntries: number;
  readonly maxEntryBytes: number;
  readonly maxTotalBytes: number;
  readonly maxRetries: number;
}

export const OUTBOX_LIMIT_DEFAULTS: OutboxLimits = {
  maxEntries: 1000,
  maxEntryBytes: 1024 * 1024,
  maxTotalBytes: 16 * 1024 * 1024,
  maxRetries: 32,
};

export function resolveOutboxLimits(init: Partial<OutboxLimits> = {}): OutboxLimits {
  const limits = { ...OUTBOX_LIMIT_DEFAULTS, ...init };
  if (Object.values(limits).some((value) => !(value > 0))) {
    throw new RangeError("Outbox limits and retry budget must be positive");
  }
  if (limits.maxEntryBytes > limits.maxTotalBytes) {
    throw new RangeError("Outbox entry limit must not exceed total limit");
  }
  return limits;
}

/** One result that still has to reach the platform; the payload is a deep-frozen JSON value. */
export class OutboxEntry {
  payload: unknown;
  status: OutboxStatus = OutboxStatus.PENDING;
  flowId: string | undefined = undefined;
  sessionId: string | undefined = undefined;
  messageId: string | undefined = undefined;
  runId: string | undefined = undefined;
  callId: string | undefined = undefined;
  checkpointId: string | undefined = undefined;
  checkpointVersion = 0;
  submissionId: string | undefined = undefined;
  submissionHash: string | undefined = undefined;
  createdAtEpochMs = 0;
  retryCount = 0;
  nextAttemptAtEpochMs = 0;
  lastError: string | undefined = undefined;

  private constructor(
    readonly id: string,
    readonly type: OutboxType,
    readonly dedupeKey: string,
  ) {}

  static create(init: {
    readonly id: string;
    readonly type: OutboxType;
    readonly dedupeKey: string;
    readonly payload: unknown;
    readonly flowId?: string;
    readonly sessionId?: string;
    readonly messageId?: string;
    readonly runId?: string;
    readonly callId?: string;
    readonly checkpointId?: string;
    readonly checkpointVersion?: number;
    readonly submissionId?: string;
    readonly submissionHash?: string;
    readonly createdAtEpochMs?: number;
  }): OutboxEntry {
    const entry = new OutboxEntry(init.id, init.type, init.dedupeKey);
    entry.payload = structuredClone(init.payload);
    entry.flowId = init.flowId;
    entry.sessionId = init.sessionId;
    entry.messageId = init.messageId;
    entry.runId = init.runId;
    entry.callId = init.callId;
    entry.checkpointId = init.checkpointId;
    entry.checkpointVersion = init.checkpointVersion ?? 0;
    entry.submissionId = init.submissionId;
    entry.submissionHash = init.submissionHash;
    entry.createdAtEpochMs = init.createdAtEpochMs ?? 0;
    return entry;
  }

  copy(): OutboxEntry {
    return OutboxEntry.fromRecord(this.toRecord());
  }

  get isDue(): boolean {
    return this.status === OutboxStatus.PENDING && this.nextAttemptAtEpochMs <= Date.now();
  }

  toRecord(): Record<string, unknown> {
    return {
      id: this.id,
      type: this.type,
      dedupeKey: this.dedupeKey,
      payload: structuredClone(this.payload),
      status: this.status,
      flowId: this.flowId,
      sessionId: this.sessionId,
      messageId: this.messageId,
      runId: this.runId,
      callId: this.callId,
      checkpointId: this.checkpointId,
      checkpointVersion: this.checkpointVersion,
      submissionId: this.submissionId,
      submissionHash: this.submissionHash,
      createdAtEpochMs: this.createdAtEpochMs,
      retryCount: this.retryCount,
      nextAttemptAtEpochMs: this.nextAttemptAtEpochMs,
      lastError: this.lastError,
    };
  }

  static fromRecord(value: unknown): OutboxEntry {
    const record = value as Record<string, unknown>;
    if (typeof record !== "object" || record === null || Array.isArray(record)) {
      throw new OutboxError("Outbox record must be an object");
    }
    const type = record["type"];
    const status = record["status"];
    if (typeof type !== "string" || !Object.values(OutboxType).includes(type as OutboxType)) {
      throw new OutboxError("Outbox record has an unknown type");
    }
    if (
      typeof status !== "string" ||
      !Object.values(OutboxStatus).includes(status as OutboxStatus)
    ) {
      throw new OutboxError("Outbox record has an unknown status");
    }
    const entry = OutboxEntry.create({
      id: text(record["id"]),
      type: type as OutboxType,
      dedupeKey: text(record["dedupeKey"]),
      payload: record["payload"],
      flowId: optionalText(record["flowId"]),
      sessionId: optionalText(record["sessionId"]),
      messageId: optionalText(record["messageId"]),
      runId: optionalText(record["runId"]),
      callId: optionalText(record["callId"]),
      checkpointId: optionalText(record["checkpointId"]),
      checkpointVersion: number(record["checkpointVersion"]),
      submissionId: optionalText(record["submissionId"]),
      submissionHash: optionalText(record["submissionHash"]),
      createdAtEpochMs: number(record["createdAtEpochMs"]),
    });
    entry.status = status as OutboxStatus;
    entry.retryCount = number(record["retryCount"]);
    entry.nextAttemptAtEpochMs = number(record["nextAttemptAtEpochMs"]);
    entry.lastError = optionalText(record["lastError"]);
    return entry;
  }
}

export interface PreparedToolResults {
  readonly entry: OutboxEntry | undefined;
  readonly toolResults: Record<string, unknown>[];
  readonly persisted: boolean;
}

export function preparedToolResults(
  entry: OutboxEntry | undefined,
  toolResults: readonly unknown[],
  persisted: boolean,
): PreparedToolResults {
  return {
    entry,
    toolResults: canonical(toolResults) as Record<string, unknown>[],
    persisted,
  };
}

export function clientResultEntry(payload: Record<string, unknown>): OutboxEntry {
  const runId = required(payload["run_id"], "run_id");
  const callId = required(payload["call_id"], "call_id");
  const dedupeKey = `${runId}\0${callId}`;
  return OutboxEntry.create({
    id: entryId(OutboxType.CLIENT_TOOL_RESULT, dedupeKey),
    type: OutboxType.CLIENT_TOOL_RESULT,
    dedupeKey,
    flowId: optionalText(payload["flow_id"]),
    sessionId: optionalText(payload["session_id"]),
    messageId: optionalText(payload["message_id"]),
    runId,
    callId,
    payload: canonical(payload),
    createdAtEpochMs: Date.now(),
  });
}

export function checkpointResultsEntry(init: {
  readonly flowId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly checkpointId: string;
  readonly checkpointVersion: number;
  readonly submissionId: string;
  readonly payload: readonly Record<string, unknown>[];
}): OutboxEntry {
  const canonicalPayload = canonical(init.payload);
  const checkpointId = required(init.checkpointId, "checkpoint_id");
  const submissionId = required(init.submissionId, "submission_id");
  return OutboxEntry.create({
    id: entryId(OutboxType.CHECKPOINT_TOOL_RESULTS, `${checkpointId}\0${submissionId}`),
    type: OutboxType.CHECKPOINT_TOOL_RESULTS,
    dedupeKey: `${checkpointId}\0${submissionId}`,
    flowId: required(init.flowId, "flow_id"),
    sessionId: required(init.sessionId, "session_id"),
    runId: required(init.runId, "run_id"),
    checkpointId,
    checkpointVersion: init.checkpointVersion,
    submissionId,
    submissionHash: payloadHash(canonicalPayload),
    payload: canonicalPayload,
    createdAtEpochMs: Date.now(),
  });
}

/** Same content on the same checkpoint yields the same id, so retries stay idempotent. */
export function newSubmissionId(checkpointId: string, payload: readonly unknown[]): string {
  return nameUUID(`${checkpointId}\0${canonicalText(payload)}`);
}

export function entryId(type: OutboxType, dedupeKey: string): string {
  return `${type}-${createHash("sha256").update(dedupeKey).digest("hex")}`;
}

export function canonical<T>(value: T): T {
  return JSON.parse(canonicalText(value)) as T;
}

/** JSON with sorted keys and no padding, so equal payloads compare equal. */
export function canonicalText(value: unknown): string {
  return stringify(value, new Set());
}

export function payloadHash(payload: unknown): string {
  return createHash("sha256").update(canonicalText(payload)).digest("hex");
}

export function safeError(value: string | undefined): string {
  return (value ?? "report-failed").replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 128);
}

function stringify(value: unknown, ancestors: Set<object>): string {
  if (value === null) {
    return "null";
  }
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) {
        throw new OutboxError("Outbox payload is not JSON serializable");
      }
      return String(value);
    case "object":
      break;
    default:
      throw new OutboxError("Outbox payload is not JSON serializable");
  }
  const item = value as object;
  if (ancestors.has(item)) {
    throw new OutboxError("Outbox payload is not JSON serializable");
  }
  ancestors.add(item);
  try {
    if (Array.isArray(item)) {
      return `[${item.map((element) => stringify(element, ancestors)).join(",")}]`;
    }
    const entries = Object.entries(item as Record<string, unknown>)
      .filter(([, element]) => element !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries
      .map(([key, element]) => `${JSON.stringify(key)}:${stringify(element, ancestors)}`)
      .join(",")}}`;
  } finally {
    ancestors.delete(item);
  }
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function required(value: unknown, name: string): string {
  const item = optionalText(value);
  if (item === undefined) {
    throw new OutboxError(`${name} is required for a report outbox entry`);
  }
  return item;
}

function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function nameUUID(input: string): string {
  const digest = createHash("md5").update(input).digest();
  digest[6] = (digest[6]! & 0x0f) | 0x30;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = digest.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Keeps unsent results in memory; entries survive retries inside one process only. */
export class InMemoryReportOutbox {
  readonly limits: OutboxLimits;
  protected readonly logger: Logger;
  protected readonly entries = new Map<string, OutboxEntry>();
  protected totalBytes = 0;

  constructor(limits: Partial<OutboxLimits> = {}, init: { readonly logger?: Logger } = {}) {
    this.limits = resolveOutboxLimits(limits);
    this.logger = init.logger ?? NOOP_LOGGER;
  }

  get isPersistent(): boolean {
    return false;
  }

  put(proposed: OutboxEntry): OutboxEntry {
    const value = this.validated(proposed);
    const existing = this.entries.get(value.id);
    if (existing) {
      if (this.sameFinalResult(existing, value)) {
        return existing.copy();
      }
      const conflict = existing.copy();
      conflict.status = OutboxStatus.DEAD_LETTER;
      conflict.lastError = "result-conflict";
      this.persist(conflict);
      this.entries.set(value.id, conflict);
      this.recount();
      throw new ReportConflictError(value.id);
    }
    const size = this.entrySize(value);
    if (size > this.limits.maxEntryBytes) {
      throw new OutboxError("Outbox entry exceeds max-entry-bytes");
    }
    if (
      this.entries.size >= this.limits.maxEntries ||
      this.totalBytes + size > this.limits.maxTotalBytes
    ) {
      throw new OutboxError("Outbox bounds exceeded");
    }
    this.persist(value);
    this.entries.set(value.id, value.copy());
    this.totalBytes += size;
    return value.copy();
  }

  find(id: string): OutboxEntry | undefined {
    const entry = this.entries.get(id);
    return entry?.copy();
  }

  /** Pending and reporting entries of one type, oldest first; dead letters are excluded. */
  list(type: OutboxType): OutboxEntry[] {
    return [...this.entries.values()]
      .filter((entry) => entry.type === type && entry.status !== OutboxStatus.DEAD_LETTER)
      .sort((left, right) => left.createdAtEpochMs - right.createdAtEpochMs)
      .map((entry) => entry.copy());
  }

  listAll(): OutboxEntry[] {
    return [...this.entries.values()].map((entry) => entry.copy());
  }

  forCheckpoint(checkpointId: string): OutboxEntry[] {
    return this.list(OutboxType.CHECKPOINT_TOOL_RESULTS).filter(
      (entry) => entry.checkpointId === checkpointId,
    );
  }

  markReporting(id: string): OutboxEntry {
    const entry = this.required(id);
    if (entry.status !== OutboxStatus.DEAD_LETTER) {
      entry.status = OutboxStatus.REPORTING;
      this.update(entry);
    }
    return entry;
  }

  markRetry(id: string, error: string, backoffSeconds: number): OutboxEntry {
    const entry = this.required(id);
    if (entry.status !== OutboxStatus.DEAD_LETTER) {
      entry.retryCount += 1;
      entry.lastError = safeError(error);
      if (entry.retryCount >= this.limits.maxRetries) {
        entry.status = OutboxStatus.DEAD_LETTER;
        entry.lastError = "retry-budget-exhausted";
        entry.nextAttemptAtEpochMs = 0;
      } else {
        entry.status = OutboxStatus.PENDING;
        entry.nextAttemptAtEpochMs = Date.now() + Math.max(0, Math.floor(backoffSeconds * 1000));
      }
      this.update(entry);
    }
    return entry;
  }

  markDeadLetter(id: string, error: string): OutboxEntry {
    const entry = this.required(id);
    entry.status = OutboxStatus.DEAD_LETTER;
    entry.lastError = safeError(error);
    entry.nextAttemptAtEpochMs = 0;
    this.update(entry);
    return entry;
  }

  delete(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) {
      return;
    }
    this.remove(id);
    this.entries.delete(id);
    this.totalBytes -= this.entrySize(entry);
  }

  protected persist(_entry: OutboxEntry): void {
    void _entry;
  }

  protected remove(_id: string): void {
    void _id;
  }

  private required(id: string): OutboxEntry {
    const entry = this.entries.get(id);
    if (!entry) {
      throw new OutboxError(`Unknown outbox entry ${id}`);
    }
    return entry.copy();
  }

  private update(entry: OutboxEntry): void {
    this.persist(entry);
    const previous = this.entries.get(entry.id);
    const previousSize = previous ? this.entrySize(previous) : 0;
    this.entries.set(entry.id, entry.copy());
    this.totalBytes += this.entrySize(entry) - previousSize;
  }

  protected validated(proposed: OutboxEntry): OutboxEntry {
    if (
      !proposed.id ||
      !proposed.dedupeKey ||
      proposed.payload === null ||
      proposed.payload === undefined
    ) {
      throw new OutboxError("Invalid outbox entry");
    }
    if (proposed.id !== entryId(proposed.type, proposed.dedupeKey)) {
      throw new OutboxError("Invalid outbox entry identity");
    }
    const value = proposed.copy();
    value.payload = canonical(value.payload);
    if (
      value.type === OutboxType.CHECKPOINT_TOOL_RESULTS &&
      value.submissionHash !== payloadHash(value.payload)
    ) {
      throw new OutboxError("Checkpoint submission hash mismatch");
    }
    return value;
  }

  private sameFinalResult(first: OutboxEntry, second: OutboxEntry): boolean {
    return (
      first.type === second.type &&
      first.dedupeKey === second.dedupeKey &&
      canonicalText(first.payload) === canonicalText(second.payload) &&
      first.submissionHash === second.submissionHash
    );
  }

  protected entrySize(entry: OutboxEntry): number {
    return Buffer.byteLength(canonicalText(entry.toRecord()));
  }

  private recount(): void {
    this.totalBytes = [...this.entries.values()].reduce(
      (total, entry) => total + this.entrySize(entry),
      0,
    );
  }
}

/** One JSON file per entry under `<stateDirectory>/report-outbox`. */
export class FileReportOutbox extends InMemoryReportOutbox {
  readonly directory: string;
  readonly quarantineDirectory: string;

  constructor(
    stateDirectory: string,
    limits: Partial<OutboxLimits> = {},
    init: { readonly logger?: Logger } = {},
  ) {
    super(limits, init);
    const expanded = /^~(?:\/|$)/.test(stateDirectory)
      ? path.join(homedir(), stateDirectory.slice(1))
      : stateDirectory;
    this.directory = path.join(path.resolve(expanded), "report-outbox");
    this.quarantineDirectory = path.join(this.directory, "quarantine");
    mkdirSync(this.quarantineDirectory, { recursive: true, mode: 0o700 });
    chmodSync(this.directory, 0o700);
    chmodSync(this.quarantineDirectory, 0o700);
    this.load();
  }

  override get isPersistent(): boolean {
    return true;
  }

  protected override persist(entry: OutboxEntry): void {
    const target = this.pathOf(entry.id);
    const temporary = path.join(this.directory, `.${path.basename(target)}.${randomUUID()}.tmp`);
    try {
      const descriptor = openSync(temporary, "wx", 0o600);
      try {
        writeFileSync(descriptor, canonicalText(entry.toRecord()));
        fsyncSync(descriptor);
      } finally {
        closeSync(descriptor);
      }
      chmodSync(temporary, 0o600);
      renameSync(temporary, target);
    } catch {
      throw new OutboxError("Unable to persist report outbox entry");
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  protected override remove(id: string): void {
    try {
      rmSync(this.pathOf(id), { force: true });
    } catch {
      throw new OutboxError("Unable to delete report outbox entry");
    }
  }

  private pathOf(id: string): string {
    return path.join(this.directory, `${id}.json`);
  }

  private load(): void {
    for (const name of readdirSync(this.directory)
      .filter((item) => item.endsWith(".json"))
      .sort()) {
      const file = path.join(this.directory, name);
      try {
        if (statSync(file).size > this.limits.maxEntryBytes) {
          this.quarantine(file, "oversized");
          continue;
        }
        const value: unknown = JSON.parse(readFileSync(file, "utf8"));
        if (typeof value !== "object" || value === null || Array.isArray(value)) {
          throw new OutboxError("Outbox record must be an object");
        }
        const entry = this.validated(OutboxEntry.fromRecord(value));
        if (file !== this.pathOf(entry.id)) {
          this.quarantine(file, "identity-mismatch");
          continue;
        }
        if (entry.status === OutboxStatus.REPORTING) {
          entry.status = OutboxStatus.PENDING;
          entry.lastError = "recovered-interrupted-report";
          this.persist(entry);
        }
        const size = Buffer.byteLength(canonicalText(entry.toRecord()));
        if (
          this.entries.size >= this.limits.maxEntries ||
          this.totalBytes + size > this.limits.maxTotalBytes
        ) {
          this.quarantine(file, "bounds-exceeded");
          continue;
        }
        this.entries.set(entry.id, entry);
        this.totalBytes += size;
      } catch {
        this.quarantine(file, "corrupt");
      }
    }
  }

  private quarantine(file: string, reason: string): void {
    const target = path.join(
      this.quarantineDirectory,
      `${path.basename(file)}.${reason}-${randomUUID()}`,
    );
    try {
      renameSync(file, target);
    } catch {
      throw new OutboxError("Unable to quarantine damaged report outbox entry");
    }
    this.logger.warn("Quarantined a report outbox record", { file: path.basename(file), reason });
  }
}
