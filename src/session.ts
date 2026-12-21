import { randomUUID } from "node:crypto";
import {
  ApiError,
  ConfigurationError,
  LicenseError,
  LicenseExpiredError,
  ProtocolError,
  RecoveryError,
  ReportConflictError,
  SessionClosedError,
  SessionConflictError,
  StreamClosedError,
  ToolExecutionError,
  isLicenseDetail,
  licenseErrorFromCloseReason,
  redact,
} from "./errors.js";
import type { PermissionHook, SessionHook, StreamHook, ToolExecutionHook } from "./hooks.js";
import type { Logger } from "./logger.js";
import type { CodeModeOverride } from "./tools/code-mode.js";
import {
  ChatRequest,
  copyRequestOptions,
  normalizeRelationSessions,
} from "./models/chat-request.js";
import {
  CloseCode,
  EventType,
  RecoveryPolicy,
  SessionState,
  type SessionState as SessionStateValue,
} from "./models/constants.js";
import { definedAttributes, type Telemetry, type TelemetrySpan } from "./instrumentation.js";
import { applyRequestDefaults } from "./models/request-defaults.js";
import {
  RunContext,
  type AgentLoopControlResult,
  type ResumableCheckpoint,
  hasUncertainSideEffects,
} from "./models/run.js";
import { StreamEvent } from "./models/stream-event.js";
import {
  type OutboxEntry,
  OutboxStatus,
  OutboxType,
  type PreparedToolResults,
  entryId,
} from "./tools/outbox.js";
import { PlatformResultReconciler, ReconcileVerdict } from "./tools/reconciler.js";
import { StreamIdleWatchdog, withIdleWatchdog } from "./watchdog.js";
import type { TaiyiAgent } from "./agent.js";

export const EXECUTING_STATES: ReadonlySet<string> = new Set<string>([
  SessionState.CONNECTING,
  SessionState.STREAMING,
  SessionState.TOOL_CALLING,
  SessionState.PAUSING,
  SessionState.PAUSED,
  SessionState.RESUMING,
  SessionState.RESTARTING,
]);

/** States an explicit `retry`/`repeat` may start a new run from. */
const RETRY_STATES: ReadonlySet<string> = new Set<string>([
  SessionState.DONE,
  SessionState.ERROR,
  SessionState.CANCELLED,
  SessionState.DISCONNECTED,
  SessionState.INTERRUPTED,
]);

/** States a fresh `chat` may start from. */
const RESTART_STATES: ReadonlySet<string> = new Set<string>([SessionState.IDLE, ...RETRY_STATES]);

const RECOVERABLE_STATES: ReadonlySet<string> = new Set<string>([
  SessionState.PAUSED,
  SessionState.SUSPENDED,
  SessionState.DISCONNECTED,
  SessionState.ERROR,
]);

const CHECKPOINT_RESUME_STATES: ReadonlySet<string> = new Set<string>([
  SessionState.IDLE,
  ...RECOVERABLE_STATES,
]);

const PAUSABLE_STATES: ReadonlySet<string> = new Set<string>([
  SessionState.CONNECTING,
  SessionState.STREAMING,
  SessionState.TOOL_CALLING,
]);

const CANCELLABLE_STATES: ReadonlySet<string> = new Set<string>([
  ...PAUSABLE_STATES,
  SessionState.PAUSING,
  SessionState.PAUSED,
  SessionState.SUSPENDED,
  SessionState.RESUMING,
  SessionState.DISCONNECTED,
  SessionState.RESTARTING,
]);

// Session `run_status` values read during recovery.
const ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set<string>([
  "running",
  "resuming",
  "network_freezing",
  "pause_requested",
  "pausing",
  "waiting",
]);
const COMPLETED_RUN_STATUSES: ReadonlySet<string> = new Set<string>([
  "completed",
  "complete",
  "done",
  "success",
  "succeeded",
]);
const FAILED_RUN_STATUSES: ReadonlySet<string> = new Set<string>([
  "failed",
  "error",
  "expired",
  "producer_lost",
]);

/** Signals that a recovery path already settled the run; the producer must stop silently. */
class RecoveryFinished extends Error {}

const DEFAULT_LEASE_TTL_MS = 300_000;

/** One owner per checkpoint key, owner-matched release, and takeover of expired leases. */
export class ResumeLeaseRegistry {
  private readonly leases = new Map<string, { owner: string; expiresAt: number }>();

  constructor(private readonly defaultTtlMs: number = DEFAULT_LEASE_TTL_MS) {
    if (!(defaultTtlMs > 0)) {
      throw new RangeError("defaultTtlMs must be positive");
    }
  }

  tryAcquire(key: string, owner: string, ttlMs?: number): boolean {
    const now = performance.now();
    const expiresAt = now + Math.max(1, ttlMs ?? this.defaultTtlMs);
    const existing = this.leases.get(key);
    if (existing && existing.expiresAt > now && existing.owner !== owner) {
      return false;
    }
    this.leases.set(key, { owner, expiresAt });
    return true;
  }

  release(key: string, owner: string): void {
    const existing = this.leases.get(key);
    if (existing?.owner === owner) {
      this.leases.delete(key);
    }
  }
}

/** A tool event arriving in one of these states is observed but never executed. */
const TOOL_SKIP_STATES: ReadonlySet<string> = new Set<string>([
  SessionState.PAUSING,
  SessionState.PAUSED,
  SessionState.CANCELLED,
  SessionState.INTERRUPTED,
]);

/** A result computed after the run entered one of these states is discarded, never reported. */
const TOOL_RESULT_REJECT_STATES: ReadonlySet<string> = new Set<string>([
  ...TOOL_SKIP_STATES,
  SessionState.SUSPENDED,
]);

const SETTLED_STATES: ReadonlySet<string> = new Set<string>([
  SessionState.DONE,
  SessionState.ERROR,
  SessionState.CANCELLED,
  SessionState.INTERRUPTED,
]);

const TOOL_EVENTS: ReadonlySet<string> = new Set<string>([
  EventType.CLIENT_TOOL,
  EventType.MCP_TOOL,
  EventType.BUILT_IN,
]);

interface QueueItem {
  readonly event?: StreamEvent;
  readonly closeReason?: string;
  readonly error?: unknown;
}

/** Bounded per-stream buffer. Real events apply backpressure to the producer; heartbeats are dropped first. */
export class SessionEventQueue {
  private readonly items: QueueItem[] = [];
  private readonly readers: Array<(item: QueueItem) => void> = [];
  private readonly writers: Array<() => void> = [];
  private interrupted = false;
  droppedHeartbeats = 0;

  constructor(
    readonly capacity: number,
    private readonly logger: Logger,
  ) {
    if (!(capacity > 0)) {
      throw new RangeError("eventQueueSize must be positive");
    }
  }

  /** Resolves false when the stream was interrupted while waiting for room. */
  putEvent(event: StreamEvent): Promise<boolean> {
    if (event.isHeartbeat) {
      if (this.items.length >= this.capacity) {
        this.droppedHeartbeats += 1;
        return Promise.resolve(true);
      }
      this.push({ event });
      return Promise.resolve(true);
    }
    return this.putPreservingEvents({ event });
  }

  close(reason: string): Promise<boolean> {
    return this.putPreservingEvents({ closeReason: reason });
  }

  fail(error: unknown): Promise<boolean> {
    return this.putPreservingEvents({ error });
  }

  get(): Promise<QueueItem> {
    const item = this.items.shift();
    if (item !== undefined) {
      this.writers.shift()?.();
      return Promise.resolve(item);
    }
    return new Promise((resolve) => {
      this.readers.push(resolve);
    });
  }

  interrupt(): void {
    this.interrupted = true;
    for (const wake of this.writers.splice(0)) {
      wake();
    }
  }

  /** Appends the terminal marker after queued events so an interrupt never swallows unread ones. */
  closeNowait(reason: string): void {
    while (this.items.length >= this.capacity) {
      if (!this.dropHeartbeat()) {
        break;
      }
    }
    if (this.items.length >= this.capacity) {
      this.items.shift();
      this.logger.warn("Session event queue overflow; oldest event replaced by close marker");
    }
    this.push({ closeReason: reason });
  }

  private async putPreservingEvents(item: QueueItem): Promise<boolean> {
    while (this.items.length >= this.capacity) {
      if (this.dropHeartbeat()) {
        continue;
      }
      if (this.interrupted) {
        return false;
      }
      await new Promise<void>((resolve) => {
        this.writers.push(resolve);
      });
      if (this.interrupted) {
        return false;
      }
    }
    this.push(item);
    return true;
  }

  private push(item: QueueItem): void {
    const reader = this.readers.shift();
    if (reader !== undefined) {
      reader(item);
    } else {
      this.items.push(item);
    }
  }

  private dropHeartbeat(): boolean {
    const index = this.items.findIndex((item) => item.event?.isHeartbeat);
    if (index < 0) {
      return false;
    }
    this.items.splice(index, 1);
    this.droppedHeartbeats += 1;
    return true;
  }
}

/** The single event stream of one run; iterating it consumes the session's bounded queue. */
export class SessionStream implements AsyncIterable<StreamEvent> {
  private producer: Promise<void> | undefined;

  constructor(
    private readonly session: AgentSession,
    private readonly queue: SessionEventQueue,
    readonly notifyStart: boolean,
  ) {}

  [Symbol.asyncIterator](): AsyncGenerator<StreamEvent, void, undefined> {
    return this.iterate();
  }

  /** Resolves true once the run has settled, false when `timeoutMs` elapsed first. */
  async wait(timeoutMs?: number): Promise<boolean> {
    const producer = this.producer;
    if (!producer) {
      return true;
    }
    if (timeoutMs === undefined) {
      await producer;
      return true;
    }
    let timer: NodeJS.Timeout | undefined;
    const elapsed = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs).unref();
    });
    try {
      return await Promise.race([producer.then(() => true), elapsed]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Interrupts the run locally; the event stream then ends. */
  close(): Promise<void> {
    return this.session.interrupt();
  }

  /** The SDK owns the producer; it never rejects. */
  start(): void {
    this.producer = this.session.produce(this);
  }

  private async *iterate(): AsyncGenerator<StreamEvent, void, undefined> {
    for (;;) {
      const item = await this.queue.get();
      if (item.event !== undefined) {
        yield item.event;
        continue;
      }
      if (item.error !== undefined) {
        throw item.error;
      }
      return;
    }
  }
}

export interface CreateSessionOptions extends SessionHooks {
  /** Defaults to a random UUID. */
  readonly sessionId?: string;
}

export interface SessionHooks {
  readonly streamHooks?: readonly StreamHook[];
  readonly sessionHooks?: readonly SessionHook[];
  readonly toolHooks?: readonly ToolExecutionHook[];
  readonly permissionHooks?: readonly PermissionHook[];
  /** Initial value of the session's `codeModeOverride`; the agent default when omitted. */
  readonly codeModeOverride?: CodeModeOverride;
}

export interface ChatOptions {
  readonly tweaks?: Readonly<Record<string, unknown>>;
  readonly files?: readonly string[];
  readonly requestType?: "ask" | "agent" | "plan";
  /** Aborting interrupts the run locally: the event stream ends without throwing. */
  readonly signal?: AbortSignal;
}

export class AgentSession {
  private readonly agent: TaiyiAgent;
  private sessionIdValue: string;
  private readonly streamHooks: readonly StreamHook[];
  private readonly sessionHooks: readonly SessionHook[];
  /** Internal: session-level hooks, applied after the agent-level ones. */
  readonly toolHooks: readonly ToolExecutionHook[];
  readonly permissionHooks: readonly PermissionHook[];
  private events: SessionEventQueue;
  private stateValue: SessionStateValue = SessionState.IDLE;
  private readonly context = new RunContext();
  private stream: SessionStream | undefined;
  private terminalNotified = false;
  private closed = false;
  private toolCancellation = { cancelled: false };
  private runAbort = new AbortController();
  private toolAbort = new AbortController();
  private readonly toolTasks = new Set<Promise<void>>();
  private concurrencyPending = false;
  private suspensionObserved = false;
  // Recovery safety: a tool side effect was observed in this run, so an automatic restart
  // must not replay it.
  private toolExecutionObservedValue = false;
  private terminalStreamError: Error | undefined;
  private terminalFailure: unknown;
  private readonly pendingToolResults = new Map<string, Record<string, unknown>>();
  private automaticRecoverySafe = true;
  private activeResumeEntry: OutboxEntry | undefined;
  private activeResumePersisted = false;
  private resumeLease: { readonly key: string; readonly owner: string } | undefined;
  private codeModeOverrideValue: CodeModeOverride;

  constructor(agent: TaiyiAgent, sessionId: string, hooks: SessionHooks = {}) {
    this.agent = agent;
    this.sessionIdValue = sessionId;
    this.streamHooks = hooks.streamHooks ?? [];
    this.sessionHooks = hooks.sessionHooks ?? [];
    this.toolHooks = hooks.toolHooks ?? [];
    this.permissionHooks = hooks.permissionHooks ?? [];
    this.codeModeOverrideValue = hooks.codeModeOverride;
    this.events = new SessionEventQueue(agent.eventQueueSize, agent.logger);
  }

  /**
   * Overrides the agent-level `codeModeEnabled` for the agent requests of this session:
   * `"on"`/`"off"` force the mode, `undefined` follows the agent default.
   */
  get codeModeOverride(): CodeModeOverride {
    return this.codeModeOverrideValue;
  }

  set codeModeOverride(value: CodeModeOverride) {
    if (value !== undefined && value !== "on" && value !== "off") {
      throw new RangeError('codeModeOverride must be "on", "off" or undefined');
    }
    this.codeModeOverrideValue = value;
  }

  get sessionId(): string {
    return this.sessionIdValue;
  }

  get state(): SessionStateValue {
    return this.stateValue;
  }

  get runContext(): RunContext {
    return this.context;
  }

  get droppedHeartbeats(): number {
    return this.events.droppedHeartbeats;
  }

  /** Whether the current run received a tool event, executed or not. */
  get toolExecutionObserved(): boolean {
    return this.toolExecutionObservedValue;
  }

  /** Approves a pending ASK decision; unknown or already decided calls return `false`. */
  approve(callId: string): boolean {
    return this.agent.tools.approvals.approve(callId);
  }

  deny(callId: string, reason?: string): boolean {
    return this.agent.tools.approvals.deny(callId, reason);
  }

  /** Starts a run and returns its event stream; the run starts immediately, before iteration. */
  chat(message: string | ChatRequest, options: ChatOptions = {}): SessionStream {
    this.requireRestartState();
    const concurrencyPending = this.agent.checkExecutionConcurrency(this);
    let request: ChatRequest;
    if (typeof message === "string") {
      request = ChatRequest.fromWire(
        ChatRequest.toWire({
          inputValue: message,
          tweaks: options.tweaks,
          requestType: options.requestType,
          files: options.files ? [...options.files] : undefined,
        }),
      );
    } else {
      if (
        options.tweaks !== undefined ||
        options.files !== undefined ||
        options.requestType !== undefined
      ) {
        throw new ConfigurationError("ChatRequest cannot be combined with chat field overrides");
      }
      request = structuredClone(message);
    }
    request.sessionId = this.sessionIdValue;
    applyRequestDefaults(this.agent.requestDefaults, request);
    request = this.applyFlowAdapter(request);
    request.relationSessions = normalizeRelationSessions(request.relationSessions);
    this.applyIdentity(request);
    request.executionMode = "start";
    // A fresh run has no upstream message, so message_id stays unset unless the caller references one.
    request.subscriptionId ||= randomUUID();
    this.context.begin(request);
    this.resetExecutionTracking();
    return this.startStream(request, SessionState.CONNECTING, {
      notifyStart: true,
      concurrencyPending,
      signal: options.signal,
    });
  }

  /** Re-attaches to the active run; nothing is replayed and no new execution is created. */
  attach(): SessionStream {
    this.requireRecoverableState();
    if (this.context.runId === undefined) {
      throw new RecoveryError("No run is available to attach");
    }
    return this.startStream(this.buildAttachRequest(), SessionState.RESUMING, {
      notifyStart: false,
    });
  }

  /**
   * Resumes the given checkpoint, or discovers one for this session. No new execution is
   * created; a checkpoint waiting for external tool results cannot be resumed here.
   */
  async resume(checkpoint?: ResumableCheckpoint): Promise<SessionStream> {
    const previous = checkpoint
      ? this.requireCheckpointResumeState()
      : this.requireRecoverableState();
    const flowId = await this.agent.resolveFlowId();
    if (!checkpoint) {
      if (this.context.runId === undefined && this.context.checkpointId === undefined) {
        throw new RecoveryError("No run or checkpoint is available to resume");
      }
      this.stateValue = SessionState.RESUMING;
      try {
        const checkpoints = await this.agent.execution.listResumable({
          flowId,
          sessionId: this.sessionIdValue,
        });
        checkpoint = this.selectCheckpoint(checkpoints);
      } catch (error) {
        this.stateValue = previous;
        throw new RecoveryError("Unable to discover a resumable checkpoint", { cause: error });
      }
      if (!checkpoint) {
        this.stateValue = previous;
        throw new RecoveryError("No resumable checkpoint found");
      }
    }
    this.validateCheckpoint(checkpoint);
    try {
      this.holdResumeLease(checkpoint.id);
    } catch (error) {
      this.stateValue = previous;
      throw error;
    }
    try {
      const generation = this.context.nextRecoveryGeneration();
      this.context.updateCheckpoint(checkpoint, generation);
      const request = this.buildResumeRequest(checkpoint, flowId);
      return this.startStream(request, SessionState.RESUMING, {
        notifyStart: false,
        incrementGeneration: false,
      });
    } catch (error) {
      this.releaseResumeLease();
      throw error;
    }
  }

  /**
   * Resumes a stored checkpoint tool-results report without executing any tool. Resolves to
   * `undefined` once the platform is found to already hold the results.
   */
  async recoverReport(entry: OutboxEntry): Promise<SessionStream | undefined> {
    if (this.closed) {
      throw new SessionClosedError("Session has been closed");
    }
    if (this.stateValue !== SessionState.IDLE) {
      throw new SessionConflictError("Stored reports can only be recovered by an idle session");
    }
    const flowId = await this.agent.resolveFlowId();
    if (
      entry.type !== OutboxType.CHECKPOINT_TOOL_RESULTS ||
      entry.status === OutboxStatus.DEAD_LETTER ||
      entry.flowId !== flowId ||
      entry.sessionId !== this.sessionIdValue ||
      !entry.runId ||
      !entry.checkpointId
    ) {
      throw new RecoveryError("Stored checkpoint report identity is invalid");
    }
    const generation = this.context.nextRecoveryGeneration();
    if (!this.context.adoptExecution(entry.runId, undefined, generation)) {
      throw new RecoveryError("Stored checkpoint report run is invalid");
    }
    this.stateValue = SessionState.RESUMING;
    try {
      const checkpoints = await this.agent.execution.listResumable({
        flowId,
        sessionId: this.sessionIdValue,
      });
      const checkpoint = checkpoints.find((item) => item.id === entry.checkpointId);
      if (!checkpoint) {
        const verdict = await new PlatformResultReconciler(
          this.agent.toolCallRecords,
          this.agent.suspendedTools,
        ).classifyCheckpointPayload(entry.payload, flowId, this.sessionIdValue, entry.runId);
        if (verdict !== ReconcileVerdict.UNKNOWN) {
          this.agent.outbox.delete(entry.id);
          this.stateValue = SessionState.DONE;
          return undefined;
        }
        this.agent.outbox.markDeadLetter(entry.id, "checkpoint-not-resumable");
        throw new RecoveryError(`Checkpoint is not resumable: ${entry.checkpointId}`);
      }
      const prepared = await this.agent.checkpointAdapter.reconcileWithRecords(
        entry,
        checkpoint,
        flowId,
        this.sessionIdValue,
        this.agent.toolCallRecords,
        this.agent.suspendedTools,
      );
      if (this.agent.outbox.find(entry.id) === undefined) {
        this.stateValue = SessionState.DONE;
        return undefined;
      }
      this.context.updateCheckpoint(checkpoint, generation);
      this.holdResumeLease(checkpoint.id);
      try {
        const request = this.buildResumeRequest(checkpoint, flowId, prepared);
        return this.startStream(request, SessionState.RESUMING, {
          notifyStart: false,
          incrementGeneration: false,
        });
      } catch (error) {
        this.releaseResumeLease();
        throw error;
      }
    } catch (error) {
      if (!this.terminalNotified) {
        this.stateValue = SessionState.ERROR;
      }
      throw error;
    }
  }

  /** Starts a new run continuing the previous input; never replays the old run. */
  retry(): SessionStream {
    this.requireRestartState(RETRY_STATES);
    const input = this.context.lastInputValue;
    if (input === undefined) {
      throw new RecoveryError("No previous input is available");
    }
    return this.startFromTemplate(this.context.persisted ? "请继续完成上面的任务" : input);
  }

  /** Starts a new run with the previous input; a paused or suspended run is cancelled first. */
  async repeat(): Promise<SessionStream> {
    const frozen =
      this.stateValue === SessionState.PAUSED || this.stateValue === SessionState.SUSPENDED;
    if (frozen) {
      await this.cancel();
    }
    this.requireRestartState(RETRY_STATES);
    const input = this.context.lastInputValue;
    if (input === undefined) {
      throw new RecoveryError("No previous input is available");
    }
    return this.startFromTemplate(input);
  }

  /** Asks the platform to pause the run and stops in-flight tools once it confirms the pause. */
  async pause(): Promise<AgentLoopControlResult> {
    const previous = this.stateValue;
    if (!PAUSABLE_STATES.has(previous)) {
      throw new SessionConflictError(`Session cannot be paused: ${previous}`);
    }
    this.stateValue = SessionState.PAUSING;
    const generation = this.context.recoveryGeneration;
    let result: AgentLoopControlResult;
    try {
      result = await this.agent.execution.pause(this.sessionIdValue, this.context.runId);
    } catch (error) {
      if (this.stateValue === SessionState.PAUSING) {
        this.stateValue = previous;
      }
      throw error;
    }
    if (this.context.updateControl(result, generation) && result.status === "paused") {
      // Unfinished calls are marked cancelled by the server at the pause checkpoint; in-flight
      // tools must stop and their late results must not be reported.
      this.toolCancellation.cancelled = true;
      this.stopLocal(SessionState.PAUSED, "Paused");
      await this.notifyStreamClose("Paused");
    }
    return result;
  }

  /** Asks the platform to cancel the run, then stops it locally. */
  async cancel(): Promise<AgentLoopControlResult> {
    this.toolCancellation.cancelled = true;
    const current = this.stateValue;
    if (!CANCELLABLE_STATES.has(current)) {
      throw new SessionConflictError(`Session cannot be cancelled: ${current}`);
    }
    const result = await this.agent.execution.cancel(this.sessionIdValue, this.context.runId);
    this.context.updateControl(result, this.context.recoveryGeneration);
    this.stopLocal(SessionState.CANCELLED, "Cancelled by user");
    await this.notifyInterrupt("Cancelled by user");
    await this.notifyStreamClose("Cancelled by user");
    return result;
  }

  /**
   * Passively adopts a platform-confirmed waiting run after a restart. Requires a fresh
   * session; no stream is opened and nothing is replayed, while `cancel()` still reaches the
   * server.
   */
  attachWaiting(runId: string): this {
    if (this.closed) {
      throw new SessionClosedError("Session has been closed");
    }
    if (this.stateValue !== SessionState.IDLE) {
      throw new SessionConflictError(
        `Waiting adoption requires a fresh session: ${this.stateValue}`,
      );
    }
    if (!this.context.adoptWaitingRun(runId)) {
      throw new SessionConflictError("A run identity is already known; cannot adopt waiting run");
    }
    this.agent.sessions.register(this);
    this.stateValue = SessionState.SUSPENDED;
    return this;
  }

  /**
   * Resolves true once the current run settled, false when `timeoutMs` elapsed first.
   * An aborted `signal` rejects with the runtime `AbortError`.
   */
  async wait(
    init: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
  ): Promise<boolean> {
    const stream = this.stream;
    if (!stream) {
      return true;
    }
    const signal = init.signal;
    if (!signal) {
      return stream.wait(init.timeoutMs);
    }
    let onAbort: (() => void) | undefined;
    const cancelled = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      if (signal.aborted) {
        onAbort?.();
      }
      return await Promise.race([stream.wait(init.timeoutMs), cancelled]);
    } finally {
      signal.removeEventListener("abort", onAbort as () => void);
    }
  }

  /** Cancels local resources only; the platform run is not told to stop. */
  async interrupt(): Promise<void> {
    this.events.interrupt();
    this.toolCancellation.cancelled = true;
    this.agent.tools.approvals.denyAll("Execution interrupted", this.sessionIdValue);
    if (this.terminalNotified) {
      return;
    }
    // A paused or suspended run stays frozen server-side; a local interrupt must not tear it down.
    if (this.stateValue === SessionState.PAUSED || this.stateValue === SessionState.SUSPENDED) {
      return;
    }
    this.stopLocal(SessionState.INTERRUPTED, "Execution interrupted");
    await this.notifyInterrupt("Execution interrupted");
    await this.notifyFinish();
    await this.notifyStreamClose("Execution interrupted");
  }

  /** Idempotent. */
  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    await this.interrupt();
    this.closed = true;
    this.agent.sessions.remove(this);
    await this.agent.plugins.closeSession(this.sessionIdValue);
    for (const hook of this.allSessionHooks()) {
      await this.invoke(hook.onClose?.bind(hook, this.sessionIdValue), "Session close hook failed");
    }
  }

  /** Internal: drives one run and feeds the session queue; never rejects. */
  async produce(stream: SessionStream): Promise<void> {
    const telemetry = this.agent.options.telemetry;
    const initial = this.context.lastRequest;
    const span = telemetry?.startSpan(
      "session.chat",
      definedAttributes({
        session_id: this.sessionIdValue,
        run_id: initial?.runId,
        execution_mode: initial?.executionMode,
      }),
    );
    const startedAt = performance.now();
    try {
      await this.drive(stream);
    } finally {
      this.endChat(telemetry, span, startedAt);
    }
  }

  private endChat(
    telemetry: Telemetry | undefined,
    span: TelemetrySpan | undefined,
    startedAt: number,
  ): void {
    const state = this.stateValue;
    const runId = this.context.runId;
    if (runId) {
      span?.setAttribute("run_id", runId);
    }
    span?.setAttribute("session.state", state);
    telemetry?.recordDuration("chat_duration", performance.now() - startedAt, {
      "session.state": state,
    });
    if (state === SessionState.ERROR) {
      span?.end({ error: this.terminalFailure });
    } else if (state === SessionState.INTERRUPTED || state === SessionState.CANCELLED) {
      span?.end({ cancelled: true });
    } else {
      span?.end();
    }
  }

  private async drive(stream: SessionStream): Promise<void> {
    let request = this.context.lastRequest;
    try {
      if (!request) {
        throw new ProtocolError("Session request has not been initialized");
      }
      if (this.concurrencyPending) {
        await this.agent.recheckExecutionConcurrency(this);
      }
      if (stream.notifyStart) {
        await this.notifyStart();
      }
      const runAbort = this.runAbort;
      while (this.stream === stream && !this.terminalNotified) {
        let serverClosed = false;
        // One controller per connection: recovery replaces the connection, not the run.
        const connection = new AbortController();
        const onRunAbort = (): void => connection.abort(runAbort.signal.reason);
        runAbort.signal.addEventListener("abort", onRunAbort, { once: true });
        if (runAbort.signal.aborted) {
          onRunAbort();
        }
        let establish: NodeJS.Timeout | undefined;
        let establishError: Error | undefined;
        try {
          // Prepared per connection: a restart after execution loss re-derives its tool supply.
          await this.agent.prepareToolSupply(this, request);
          if (request.executionMode === "attach") {
            await this.agent.toolReporter.flushNow();
            this.pruneAcknowledgedResults();
          }
          const watchdog = this.agent.newStreamWatchdog();
          const establishTimeoutMs = this.agent.options.resumeEstablishTimeoutMs;
          if (
            (request.executionMode === "resume" || request.executionMode === "attach") &&
            establishTimeoutMs > 0
          ) {
            establish = setTimeout(() => {
              establishError = new RecoveryError(
                `Resume stream establishment timed out after ${establishTimeoutMs / 1000}s`,
              );
              connection.abort(establishError);
            }, establishTimeoutMs);
          }
          const events = await this.agent.openStream(request, connection.signal);
          this.stateValue = SessionState.STREAMING;
          for await (const event of withIdleWatchdog(events, watchdog, connection)) {
            if (this.stream !== stream || this.terminalNotified) {
              return;
            }
            clearTimeout(establish);
            establish = undefined;
            this.renewResumeLease();
            this.acknowledgeResumeSubmission();
            this.context.update(event);
            await this.notifyStreamEvent(event);
            if (event.isUserPauseCheckpoint) {
              if (this.state !== SessionState.PAUSING) {
                // The server marks unfinished calls cancelled at the pause checkpoint; without
                // this branch the run would be misread as DONE.
                this.toolCancellation.cancelled = true;
                await this.events.putEvent(event);
                await this.finish(SessionState.PAUSED, "Execution requires user resume");
                return;
              }
              // A locally requested pause landed: the checkpoint confirms it.
              this.toolCancellation.cancelled = true;
              await this.events.putEvent(event);
              await this.finish(SessionState.PAUSED, "Paused");
              return;
            }
            if (event.isToolSuspendCheckpoint) {
              // A ready checkpoint on the same stream supersedes the waiting one.
              this.suspensionObserved = event.checkpointStatus !== "ready";
            } else if (event.isAgentLoopWaiting) {
              this.suspensionObserved = true;
            }
            serverClosed = serverClosed || event.isClose;
            if (event.isError) {
              this.terminalStreamError =
                event.errorType === "license_expired"
                  ? new LicenseExpiredError(event.errorMessage || "License expired", event.data)
                  : new ProtocolError(`Agent error: ${event.errorMessage || "Unknown error"}`);
            }
            if (TOOL_EVENTS.has(event.event)) {
              // The dispatch runs concurrently: a tool awaiting approval must not block the
              // producer, or a consumer calling approve() or interrupt() would deadlock.
              watchdog.toolStarted();
              this.startToolDispatch(event, watchdog);
              // The approval request must be registered before the consumer observes the event.
              for (let spin = 0; spin < 8; spin += 1) {
                if (this.agent.tools.approvals.hasPending(this.sessionIdValue)) {
                  break;
                }
                await new Promise<void>((resolve) => setImmediate(resolve));
              }
            }
            if (!(await this.events.putEvent(event))) {
              return;
            }
          }
          if (this.stream !== stream || this.terminalNotified) {
            return;
          }
          if (establishError !== undefined) {
            throw establishError;
          }
          // Tool dispatch runs concurrently; in-flight dispatches finish their REST report
          // before a terminal transition would cancel them.
          await this.settleToolTasks();
          if (this.stream !== stream || this.terminalNotified) {
            return;
          }
          // A server-initiated network freeze outranks run_finished=true on the close event.
          const freezeOutranksClose = serverClosed && this.context.networkFreezeSeen;
          const terminal = this.terminalStreamError;
          if (terminal && !(freezeOutranksClose && !(terminal instanceof LicenseError))) {
            await this.fail(terminal);
            return;
          }
          if (serverClosed) {
            if (this.state === SessionState.PAUSING) {
              // The pause was accepted; its checkpoint event may have been lost, and this close
              // is the confirmation of the persisted pause.
              this.toolCancellation.cancelled = true;
              await this.finish(SessionState.PAUSED, "Paused");
            } else if (this.suspensionObserved) {
              await this.finish(
                SessionState.SUSPENDED,
                "Execution is waiting for external tool results",
              );
            } else if (request.executionMode === "attach" && this.context.isSnapshotResumable) {
              // The run is frozen at a ready checkpoint and has not continued: only an explicit
              // resume(checkpoint) drives it forward, so this is not a DONE.
              request = await this.disconnected(stream, "attach-snapshot-resumable");
              continue;
            } else if (freezeOutranksClose) {
              // AUTO recovery resumes from the checkpoint without replaying the start.
              request = await this.disconnected(stream, "network-freeze");
              continue;
            } else {
              await this.finish(SessionState.DONE, "Execution completed");
            }
            return;
          }
          // EOF without a server close.
          request = await this.disconnected(stream, "Stream ended before the server close event");
        } catch (error) {
          if (error instanceof RecoveryFinished || this.stream !== stream) {
            return;
          }
          if (this.terminalNotified) {
            return;
          }
          const failure =
            establishError !== undefined && !runAbort.signal.aborted ? establishError : error;
          this.failResumeSubmission(failure);
          const manual = this.agent.options.recoveryPolicy === RecoveryPolicy.MANUAL;
          if (
            failure instanceof StreamClosedError &&
            failure.code === CloseCode.SERVICE_RESTART &&
            manual
          ) {
            // The server is draining for a restart: a recoverable disconnect, never a failure.
            await this.disconnected(stream, failure.message);
            return;
          }
          if (this.nonrecoverable(failure) || manual) {
            await this.fail(failure);
            return;
          }
          await this.notifyStreamError(failure);
          request = await this.recover(stream, failure);
        } finally {
          clearTimeout(establish);
          runAbort.signal.removeEventListener("abort", onRunAbort);
        }
      }
    } catch (error) {
      if (error instanceof RecoveryFinished) {
        return;
      }
      if (!this.terminalNotified) {
        await this.fail(error);
      }
    }
  }

  /** Internal: a tool result awaits its platform acknowledgement until its report settles. */
  notePendingResult(callId: string, payload: Record<string, unknown>): void {
    this.pendingToolResults.set(callId, payload);
  }

  /** Internal: the report reached a terminal state, so the result no longer needs a resume. */
  settlePendingResult(callId: string): void {
    this.pendingToolResults.delete(callId);
  }

  /** Internal: a tool result could not be persisted, so automatic recovery must not continue. */
  markRecoveryUnsafe(): void {
    this.automaticRecoverySafe = false;
  }

  /** Internal: the session manager re-keys the session when the platform assigns its own id. */
  rebindSessionId(resolvedId: string): void {
    this.sessionIdValue = resolvedId;
    if (this.context.lastRequest) {
      this.context.lastRequest.sessionId = resolvedId;
    }
  }

  /** Internal: whether the session still awaits its asynchronous concurrency check. */
  get isConcurrencyPending(): boolean {
    return this.concurrencyPending;
  }

  /** Internal: cleared once the asynchronous concurrency check has admitted the run. */
  admit(): void {
    this.concurrencyPending = false;
  }

  private startStream(
    request: ChatRequest,
    state: SessionStateValue,
    init: {
      readonly notifyStart: boolean;
      readonly concurrencyPending?: boolean;
      readonly signal?: AbortSignal;
      readonly incrementGeneration?: boolean;
    },
  ): SessionStream {
    if (this.closed) {
      throw new SessionClosedError("Session has been closed");
    }
    this.agent.sessions.register(this);
    if (init.incrementGeneration !== false) {
      this.context.nextRecoveryGeneration();
    }
    this.context.lastRequest = structuredClone(request);
    this.stateValue = state;
    this.concurrencyPending = init.concurrencyPending ?? false;
    this.toolCancellation = { cancelled: false };
    this.events = new SessionEventQueue(this.agent.eventQueueSize, this.agent.logger);
    this.terminalNotified = false;
    this.terminalStreamError = undefined;
    this.suspensionObserved = false;
    // A resume supersedes the attach snapshot; its terminal close is then authoritative.
    if (request.executionMode === "resume") {
      this.context.consumeSnapshot();
    }
    this.runAbort.abort();
    this.runAbort = new AbortController();
    this.toolAbort.abort();
    this.toolAbort = new AbortController();
    init.signal?.addEventListener("abort", () => void this.interrupt(), { once: true });
    if (init.signal?.aborted) {
      void this.interrupt();
    }
    const stream = new SessionStream(this, this.events, init.notifyStart);
    this.stream = stream;
    stream.start();
    return stream;
  }

  private requireRestartState(allowed: ReadonlySet<string> = RESTART_STATES): void {
    if (this.closed) {
      throw new SessionClosedError("Session has been closed");
    }
    if (!allowed.has(this.stateValue)) {
      throw new SessionConflictError(`Session cannot start a new run: ${this.stateValue}`);
    }
  }

  private requireRecoverableState(): SessionStateValue {
    if (this.closed) {
      throw new SessionClosedError("Session has been closed");
    }
    if (!RECOVERABLE_STATES.has(this.stateValue)) {
      throw new SessionConflictError(`Session cannot be recovered: ${this.stateValue}`);
    }
    return this.stateValue;
  }

  private requireCheckpointResumeState(): SessionStateValue {
    if (this.closed) {
      throw new SessionClosedError("Session has been closed");
    }
    if (!CHECKPOINT_RESUME_STATES.has(this.stateValue)) {
      throw new SessionConflictError(`Session cannot be recovered: ${this.stateValue}`);
    }
    return this.stateValue;
  }

  private resetExecutionTracking(): void {
    this.pendingToolResults.clear();
    this.toolExecutionObservedValue = false;
    this.automaticRecoverySafe = true;
    this.activeResumeEntry = undefined;
    this.activeResumePersisted = false;
    this.suspensionObserved = false;
  }

  private startFromTemplate(input: string): SessionStream {
    const request = this.templateRequest(input);
    this.context.begin(request);
    this.resetExecutionTracking();
    return this.startStream(request, SessionState.CONNECTING, { notifyStart: true });
  }

  /** A fresh-run request (retry/repeat/safe restart) replaying the previous run's options. */
  private templateRequest(input: string): ChatRequest {
    const context = this.context;
    const request = ChatRequest.fromWire(
      ChatRequest.toWire({
        inputValue: input,
        tweaks: { ...context.lastTweaks },
        requestType: context.requestType,
        clientMcpServers: structuredClone(context.clientMcpServers),
        requestedSkillNames: [...context.requestedSkillNames],
        clientSkillPackages: structuredClone(context.clientSkillPackages),
        runId: randomUUID(),
        executionMode: "start",
        // A fresh run has no upstream message, so message_id stays unset.
        subscriptionId: randomUUID(),
        files: [...context.lastInputFiles],
      }),
    );
    if (context.optionsSnapshot) {
      copyRequestOptions(request, context.optionsSnapshot);
    }
    applyRequestDefaults(this.agent.requestDefaults, request);
    const customized = this.applyFlowAdapter(request);
    this.applyIdentity(customized);
    customized.sessionId = this.sessionIdValue;
    return customized;
  }

  private buildAttachRequest(executionAttemptId?: string): ChatRequest {
    this.activeResumeEntry = undefined;
    const request = this.recoveryRequest("attach");
    request.executionAttemptId = executionAttemptId || this.context.executionAttemptId;
    request.afterEventId = this.context.afterEventId;
    request.subscriptionId = randomUUID();
    return request;
  }

  private buildResumeRequest(
    checkpoint: ResumableCheckpoint,
    flowId: string,
    prepared?: PreparedToolResults,
  ): ChatRequest {
    const request = this.recoveryRequest("resume");
    request.checkpointId = checkpoint.id;
    request.checkpointVersion = checkpoint.version;
    let results = prepared;
    if (!results) {
      const adapter = this.agent.checkpointAdapter;
      const pending = Object.fromEntries(this.pendingToolResults);
      try {
        results = adapter.prepare(checkpoint, flowId, this.sessionIdValue, pending);
        this.activeResumePersisted = true;
      } catch (error) {
        if (error instanceof ReportConflictError) {
          this.activeResumeEntry = undefined;
          throw error;
        }
        results = adapter.direct(checkpoint, flowId, this.sessionIdValue, pending);
        this.activeResumePersisted = false;
        this.agent.logger.error(
          `Unable to persist checkpoint tool results for session ${this.sessionIdValue}`,
        );
      }
    } else {
      this.activeResumePersisted = true;
    }
    this.activeResumeEntry = results.entry;
    if (results.toolResults.length > 0) {
      request.toolResults = results.toolResults.map((item) => ({ ...item }));
      request.submissionId = results.entry?.submissionId;
    }
    request.subscriptionId = randomUUID();
    return request;
  }

  /** An attach/resume request carries the run identity and tool supply, never an input. */
  private recoveryRequest(mode: "attach" | "resume"): ChatRequest {
    const context = this.context;
    const request = ChatRequest.fromWire(
      ChatRequest.toWire({ inputValue: "", runId: context.runId, executionMode: mode }),
    );
    request.sessionId = this.sessionIdValue;
    this.applyIdentity(request);
    request.availableTools = structuredClone(context.availableTools);
    request.clientMcpServers = structuredClone(context.clientMcpServers);
    request.clientSkillPackages = structuredClone(context.clientSkillPackages);
    request.requestedSkillNames = [...context.requestedSkillNames];
    return request;
  }

  /**
   * The lease spans the whole resumed execution: a concurrent resume of the same checkpoint
   * fails while the first one is still streaming.
   */
  private holdResumeLease(checkpointId: string): void {
    const key = `${this.sessionIdValue}/${checkpointId}`;
    const owner = randomUUID();
    if (!this.agent.sessions.resumeLeases.tryAcquire(key, owner)) {
      throw new SessionConflictError(`Resume lease is already held for checkpoint ${checkpointId}`);
    }
    this.releaseResumeLease();
    this.resumeLease = { key, owner };
  }

  private releaseResumeLease(): void {
    const lease = this.resumeLease;
    if (lease) {
      this.agent.sessions.resumeLeases.release(lease.key, lease.owner);
      this.resumeLease = undefined;
    }
  }

  private renewResumeLease(): void {
    const lease = this.resumeLease;
    if (lease) {
      this.agent.sessions.resumeLeases.tryAcquire(lease.key, lease.owner);
    }
  }

  private selectCheckpoint(
    checkpoints: readonly ResumableCheckpoint[],
  ): ResumableCheckpoint | undefined {
    const context = this.context;
    if (context.checkpointId !== undefined) {
      return checkpoints.find((item) => item.id === context.checkpointId);
    }
    if (context.runId !== undefined) {
      return checkpoints.find((item) => item.runId === context.runId);
    }
    return checkpoints.length === 1 ? checkpoints[0] : undefined;
  }

  private validateCheckpoint(checkpoint: ResumableCheckpoint): void {
    if (!checkpoint.id || !checkpoint.runId) {
      throw new RecoveryError("Checkpoint id and run id are required");
    }
    if (checkpoint.sessionId && checkpoint.sessionId !== this.sessionIdValue) {
      throw new RecoveryError("Checkpoint belongs to another session");
    }
    if (this.context.runId && checkpoint.runId !== this.context.runId) {
      throw new RecoveryError("Checkpoint belongs to another run");
    }
    if (checkpoint.status === "waiting") {
      // The platform drives the resume once the external tool results are complete.
      throw new RecoveryError("Checkpoint is waiting for external tool results");
    }
  }

  /** Attach drops results the platform already holds; the rest stay queued for the next resume. */
  private pruneAcknowledgedResults(): void {
    for (const [callId, payload] of [...this.pendingToolResults]) {
      const runId = payload["run_id"];
      if (typeof runId !== "string") {
        continue;
      }
      if (
        this.agent.outbox.find(entryId(OutboxType.CLIENT_TOOL_RESULT, `${runId}\0${callId}`)) ===
        undefined
      ) {
        this.pendingToolResults.delete(callId);
      }
    }
  }

  /** The first event of the resumed stream proves the platform accepted the submission. */
  private acknowledgeResumeSubmission(): void {
    const entry = this.activeResumeEntry;
    if (!entry) {
      return;
    }
    this.activeResumeEntry = undefined;
    if (this.activeResumePersisted) {
      try {
        this.agent.checkpointAdapter.accepted(entry);
      } catch (error) {
        this.agent.logger.error("Unable to clean acknowledged checkpoint submission", {
          error: redact(String(error)),
        });
      }
    }
  }

  private failResumeSubmission(error: unknown): void {
    const entry = this.activeResumeEntry;
    if (!entry) {
      return;
    }
    this.activeResumeEntry = undefined;
    if (!this.activeResumePersisted) {
      this.automaticRecoverySafe = false;
      this.agent.logger.error("Unpersisted checkpoint tool results could not be acknowledged");
      return;
    }
    try {
      this.agent.checkpointAdapter.failed(entry, error);
    } catch (failure) {
      this.agent.logger.error("Unable to update checkpoint submission", {
        error: redact(String(failure)),
      });
    }
  }

  private nonrecoverable(error: unknown): boolean {
    if (
      error instanceof ProtocolError ||
      error instanceof ReportConflictError ||
      error instanceof SessionConflictError ||
      error instanceof LicenseError
    ) {
      return true;
    }
    // 4003 covers permission/quota/license/model-key entry refusal; none is safe to auto-retry.
    if (error instanceof StreamClosedError && error.code === 4003) {
      return true;
    }
    return error instanceof ApiError && [400, 401, 402, 403, 404, 422].includes(error.status);
  }

  /** A 503 server_draining detail carries a retry_after floor for the bounded backoff. */
  private noteDrainingRetryAfter(error: unknown): void {
    if (error instanceof ApiError && error.status === 503 && isRecord(error.detail)) {
      const value = error.detail["retry_after"];
      if (typeof value === "number" && Number.isInteger(value)) {
        this.context.noteRetryAfterHint(value);
      }
    }
  }

  private async disconnected(
    stream: SessionStream,
    reason: string,
    cause?: unknown,
  ): Promise<ChatRequest> {
    if (this.activeResumeEntry) {
      this.failResumeSubmission(new RecoveryError("resume-stream-ended-before-acknowledgement"));
    }
    this.stateValue = SessionState.DISCONNECTED;
    // One freeze fact drives exactly one disconnect settlement.
    this.context.consumeNetworkFreeze();
    this.releaseResumeLease();
    await this.notifyStreamClose(reason);
    if (this.agent.options.recoveryPolicy === RecoveryPolicy.MANUAL) {
      await this.finish(SessionState.DISCONNECTED, reason);
      throw new RecoveryFinished();
    }
    if (!this.automaticRecoverySafe) {
      await this.fail(new RecoveryError("Automatic recovery is unsafe after report failure"));
      throw new RecoveryFinished();
    }
    return this.recover(stream, cause);
  }

  /**
   * Bounded reconciliation with the platform: resume a usable checkpoint, attach to a still
   * active run, settle a run that ended on the server, or restart only after an explicit
   * execution loss. An unknown state is never treated as safe to replay.
   */
  private async recover(stream: SessionStream, disconnectCause: unknown): Promise<ChatRequest> {
    this.stateValue = SessionState.DISCONNECTED;
    this.context.consumeNetworkFreeze();
    this.noteDrainingRetryAfter(disconnectCause);
    this.releaseResumeLease();
    let lastError: unknown = disconnectCause;
    const { recoveryMaxAttempts, recoveryMinBackoffMs, recoveryMaxBackoffMs } = this.agent.options;
    for (let attempt = 1; attempt <= recoveryMaxAttempts; attempt += 1) {
      this.agent.options.telemetry?.addCount("ws_reconnect_count", 1, {
        session_id: this.sessionIdValue,
      });
      let backoffMs = Math.min(recoveryMaxBackoffMs, recoveryMinBackoffMs * 2 ** (attempt - 1));
      const hint = this.context.retryAfterHintSeconds;
      if (hint !== undefined) {
        backoffMs = Math.max(backoffMs, Math.min(recoveryMaxBackoffMs, hint * 1000));
      }
      if (backoffMs > 0) {
        await sleepInterruptible(backoffMs, this.runAbort.signal);
      }
      if (this.stream !== stream || this.terminalNotified) {
        throw new RecoveryFinished();
      }
      try {
        await this.agent.protocol.refresh();
        const flowId = await this.agent.resolveFlowId();
        const checkpoints = await this.agent.execution.listResumable({
          flowId,
          sessionId: this.sessionIdValue,
        });
        const checkpoint = this.selectCheckpoint(checkpoints);
        const session = await this.agent.sessionStatus(this.sessionIdValue);
        const generation = this.context.recoveryGeneration;
        if (this.stream !== stream || this.terminalNotified) {
          throw new RecoveryFinished();
        }
        if (checkpoint && usableCheckpoint(checkpoint)) {
          this.context.updateCheckpoint(checkpoint, generation);
          if (checkpoint.requiresUserResume) {
            await this.finish(SessionState.PAUSED, "Execution requires user resume");
            throw new RecoveryFinished();
          }
          try {
            this.holdResumeLease(checkpoint.id);
          } catch (error) {
            // Another recovery path owns this checkpoint: back off and retry.
            lastError = error;
            continue;
          }
          try {
            return this.buildResumeRequest(checkpoint, flowId);
          } catch (error) {
            this.releaseResumeLease();
            throw error;
          }
        }
        const runStatus = textOf(session, "run_status");
        if (runStatus === "waiting" || checkpoint?.status === "waiting") {
          // Waiting is not execution loss and never a safe start.
          await this.finish(
            SessionState.SUSPENDED,
            "Execution is waiting for external tool results",
          );
          throw new RecoveryFinished();
        }
        if (
          this.context.runId === undefined &&
          session &&
          (session["executing"] === true ||
            (runStatus !== undefined && ACTIVE_RUN_STATUSES.has(runStatus)))
        ) {
          this.context.adoptExecution(
            textOf(session, "executing_run_id"),
            textOf(session, "execution_attempt_id"),
            generation,
          );
        }
        if (this.originalRunActive(session)) {
          return this.buildAttachRequest(textOf(session, "execution_attempt_id"));
        }
        if (runStatus !== undefined && COMPLETED_RUN_STATUSES.has(runStatus)) {
          await this.finish(SessionState.DONE, "Run completed on server");
          throw new RecoveryFinished();
        }
        if (runStatus === "cancelled" || runStatus === "cancel_requested") {
          this.stopLocal(SessionState.CANCELLED, "Cancelled on server");
          await this.notifyInterrupt("Cancelled on server");
          await this.notifyStreamClose("Cancelled on server");
          throw new RecoveryFinished();
        }
        const checkpointLost = checkpoint?.status === "expired";
        const executionLost =
          session === undefined ||
          (runStatus !== undefined && FAILED_RUN_STATUSES.has(runStatus)) ||
          checkpointLost;
        if (executionLost && this.canRestart(checkpoint)) {
          return this.restartAfterExecutionLoss(session === undefined);
        }
        if (executionLost) {
          throw new RecoveryError("Server execution is no longer safely recoverable");
        }
        lastError = new RecoveryError(
          `Server execution state is not yet recoverable: ${runStatus ?? "unknown"}`,
        );
      } catch (error) {
        if (error instanceof RecoveryFinished) {
          throw error;
        }
        if (this.nonrecoverable(error)) {
          await this.fail(error);
          throw new RecoveryFinished();
        }
        lastError = error;
        this.noteDrainingRetryAfter(error);
      }
    }
    await this.fail(new RecoveryError("Recovery attempts exhausted", { cause: lastError }));
    throw new RecoveryFinished();
  }

  private async restartAfterExecutionLoss(sessionMissing: boolean): Promise<ChatRequest> {
    this.releaseResumeLease();
    if (sessionMissing) {
      const resolvedId = await this.agent.newSessionId();
      this.agent.sessions.updateId(this.sessionIdValue, resolvedId, this);
    }
    const input = this.context.lastInputValue;
    if (input === undefined) {
      throw new RecoveryError("No previous input is available for safe restart");
    }
    const request = this.templateRequest(input);
    this.context.begin(request);
    this.pendingToolResults.clear();
    this.activeResumeEntry = undefined;
    this.stateValue = SessionState.RESTARTING;
    return request;
  }

  private originalRunActive(session: Record<string, unknown> | undefined): boolean {
    if (!session || this.context.runId === undefined) {
      return false;
    }
    if (textOf(session, "executing_run_id") !== this.context.runId) {
      return false;
    }
    const runStatus = textOf(session, "run_status");
    return (
      session["executing"] === true ||
      (runStatus !== undefined && ACTIVE_RUN_STATUSES.has(runStatus))
    );
  }

  /** A restart is safe only when no tool ran and the checkpoint holds no uncertain side effect. */
  private canRestart(checkpoint: ResumableCheckpoint | undefined): boolean {
    if (
      !this.agent.options.autoRestartOnExecutionLoss ||
      this.context.lastInputValue === undefined ||
      this.toolExecutionObservedValue ||
      !this.automaticRecoverySafe
    ) {
      return false;
    }
    return (
      checkpoint === undefined ||
      (checkpoint.waitingCallIds.length === 0 && !hasUncertainSideEffects(checkpoint))
    );
  }

  private applyFlowAdapter(request: ChatRequest): ChatRequest {
    // Only new-start paths invoke the adapter; a returned request has its session identity re-pinned.
    const adapter = this.agent.options.flowAdapter;
    if (!adapter) {
      return request;
    }
    const customized = adapter(request);
    if (customized === undefined) {
      return request;
    }
    if (typeof customized !== "object" || customized === null) {
      throw new ConfigurationError("flowAdapter must return a ChatRequest or undefined");
    }
    customized.sessionId = this.sessionIdValue;
    return customized;
  }

  private applyIdentity(request: ChatRequest): void {
    request.clientId = this.agent.clientId;
    request.deviceId = this.agent.deviceId;
    if (!request.clientType?.trim()) {
      request.clientType = this.agent.options.clientType;
    }
  }

  /** Internal: marks the tool call observed before any concurrent work can run. */
  noteToolCall(event: StreamEvent): boolean {
    if (TOOL_SKIP_STATES.has(this.stateValue)) {
      return false;
    }
    this.toolExecutionObservedValue = true;
    this.stateValue = SessionState.TOOL_CALLING;
    return TOOL_EVENTS.has(event.event);
  }

  /** Internal: leaves `tool_calling` once a dispatch settled. */
  endToolCall(): void {
    if (this.stateValue === SessionState.TOOL_CALLING) {
      this.stateValue = SessionState.STREAMING;
    }
  }

  /** Internal: aborted when the run's tool dispatches must stop. */
  get toolAbortSignal(): AbortSignal {
    return this.toolAbort.signal;
  }

  /** Internal: the server voided unfinished calls (pause or cancellation checkpoint). */
  get toolCancellationRequested(): boolean {
    return this.toolCancellation.cancelled;
  }

  /** Internal: false once the run can no longer accept a tool result. */
  get acceptsToolResult(): boolean {
    return !this.terminalNotified && !TOOL_RESULT_REJECT_STATES.has(this.stateValue);
  }

  private startToolDispatch(event: StreamEvent, watchdog: StreamIdleWatchdog): void {
    const task = this.runToolDispatch(event, watchdog);
    this.toolTasks.add(task);
    void task.then(() => this.toolTasks.delete(task));
  }

  private async runToolDispatch(event: StreamEvent, watchdog: StreamIdleWatchdog): Promise<void> {
    try {
      const flowId = await this.agent.resolveFlowId();
      await this.agent.dispatchToolEvent(this, event, flowId);
    } catch (error) {
      // Protocol-level failures (invalid tool event, report failure) end the run.
      if (!this.terminalNotified && !this.toolAbortSignal.aborted) {
        this.agent.logger.error(`Tool dispatch failed for session ${this.sessionIdValue}`, {
          error: redact(String(error)),
        });
        await this.fail(error);
      }
    } finally {
      watchdog.toolFinished();
    }
  }

  private async settleToolTasks(): Promise<void> {
    await Promise.allSettled([...this.toolTasks]);
  }

  private stopLocal(state: SessionStateValue, reason: string): void {
    this.releaseResumeLease();
    this.terminalNotified = true;
    this.agent.tools.approvals.denyAll(reason, this.sessionIdValue);
    this.cancelToolDispatch();
    this.stateValue = state;
    this.context.nextRecoveryGeneration();
    this.runAbort.abort();
    this.events.interrupt();
    this.events.closeNowait(reason);
    this.agent.sessions.remove(this);
  }

  private async finish(state: SessionStateValue, reason: string): Promise<void> {
    this.releaseResumeLease();
    this.terminalNotified = true;
    this.stateValue = state;
    if (state !== SessionState.PAUSED && state !== SessionState.SUSPENDED) {
      this.cancelToolDispatch();
      await this.notifyFinish();
    }
    await this.notifyStreamClose(reason);
    this.agent.sessions.remove(this);
    await this.events.close(reason);
  }

  private async fail(error: unknown): Promise<void> {
    const failure = asLicenseError(error);
    this.terminalFailure = failure;
    this.releaseResumeLease();
    this.terminalNotified = true;
    this.stateValue = SessionState.ERROR;
    this.agent.tools.approvals.denyAll("Session execution failed", this.sessionIdValue);
    this.cancelToolDispatch();
    await this.notifyStreamError(failure);
    await this.notifyFinish();
    await this.notifyStreamClose(String(failure));
    this.agent.sessions.remove(this);
    await this.events.fail(failure);
  }

  private allStreamHooks(): readonly StreamHook[] {
    return [...this.agent.streamHooks, ...this.streamHooks];
  }

  private allSessionHooks(): readonly SessionHook[] {
    return [...this.agent.sessionHooks, ...this.sessionHooks];
  }

  private async invoke(call: (() => unknown) | undefined, message: string): Promise<void> {
    if (!call) {
      return;
    }
    try {
      await call();
    } catch (error) {
      this.agent.logger.error(message, {
        sessionId: this.sessionIdValue,
        error: redact(String(error)),
      });
    }
  }

  private async notifyStreamEvent(event: StreamEvent): Promise<void> {
    for (const hook of this.allStreamHooks()) {
      await this.invoke(
        hook.onEvent?.bind(hook, this.sessionIdValue, event),
        "Stream event hook failed",
      );
    }
    const text = event.messageText;
    if (text !== undefined) {
      for (const hook of this.allStreamHooks()) {
        await this.invoke(
          hook.onChunk?.bind(hook, this.sessionIdValue, text),
          "Stream chunk hook failed",
        );
      }
    }
  }

  private async notifyStart(): Promise<void> {
    for (const hook of this.allSessionHooks()) {
      await this.invoke(hook.onStart?.bind(hook, this.sessionIdValue), "Session start hook failed");
    }
  }

  private cancelToolDispatch(): void {
    this.toolCancellation.cancelled = true;
    this.toolAbort.abort(new ToolExecutionError("Tool dispatch cancelled"));
  }

  private async notifyFinish(): Promise<void> {
    await this.agent.plugins.finishSession(this.sessionIdValue);
    for (const hook of this.allSessionHooks()) {
      await this.invoke(
        hook.onFinish?.bind(hook, this.sessionIdValue),
        "Session finish hook failed",
      );
    }
  }

  private async notifyInterrupt(reason: string): Promise<void> {
    for (const hook of this.allSessionHooks()) {
      await this.invoke(
        hook.onInterrupt?.bind(hook, this.sessionIdValue, reason),
        "Session interrupt hook failed",
      );
    }
  }

  /** Internal: the agent reports a failed tool result here. */
  notifyStreamError(error: unknown): Promise<void> {
    return this.notifyStreamHook("onError", "Stream error hook failed", error);
  }

  private notifyStreamClose(reason: string): Promise<void> {
    return this.notifyStreamHook("onClose", "Stream close hook failed", reason);
  }

  private async notifyStreamHook(
    method: "onError" | "onClose",
    message: string,
    argument: unknown,
  ): Promise<void> {
    for (const hook of this.allStreamHooks()) {
      const call = hook[method] as ((sessionId: string, value: unknown) => unknown) | undefined;
      await this.invoke(call?.bind(hook, this.sessionIdValue, argument), message);
    }
  }
}

export class SessionManager {
  private readonly sessionsById = new Map<string, AgentSession>();
  /** In-process resume leases: one owner per session/checkpoint key. */
  readonly resumeLeases = new ResumeLeaseRegistry();

  constructor(
    private readonly agent: TaiyiAgent,
    readonly maxSessions: number,
  ) {}

  create(init: CreateSessionOptions = {}): AgentSession {
    const session = new AgentSession(this.agent, init.sessionId || randomUUID(), init);
    this.register(session);
    return session;
  }

  register(session: AgentSession): void {
    const existing = this.sessionsById.get(session.sessionId);
    if (existing === session) {
      return;
    }
    if (existing !== undefined) {
      throw new SessionConflictError(`Session ID is already registered: ${session.sessionId}`);
    }
    if (this.sessionsById.size >= this.maxSessions) {
      throw new SessionConflictError(`Maximum number of sessions reached: ${this.maxSessions}`);
    }
    this.sessionsById.set(session.sessionId, session);
  }

  get(sessionId: string): AgentSession | undefined {
    return this.sessionsById.get(sessionId);
  }

  updateId(previousId: string, resolvedId: string, session: AgentSession): void {
    const existing = this.sessionsById.get(resolvedId);
    if (existing !== undefined && existing !== session) {
      throw new SessionConflictError(`Session ID is already registered: ${resolvedId}`);
    }
    if (this.sessionsById.get(previousId) !== session) {
      throw new SessionConflictError("Session registration changed during stream startup");
    }
    this.sessionsById.delete(previousId);
    this.sessionsById.set(resolvedId, session);
    session.rebindSessionId(resolvedId);
  }

  remove(session: AgentSession): void {
    if (this.sessionsById.get(session.sessionId) === session) {
      this.sessionsById.delete(session.sessionId);
    }
  }

  executingCount(excluding?: AgentSession, admittedOnly = false): number {
    let count = 0;
    for (const session of this.sessionsById.values()) {
      if (
        session !== excluding &&
        EXECUTING_STATES.has(session.state) &&
        (!admittedOnly || !session.isConcurrencyPending)
      ) {
        count += 1;
      }
    }
    return count;
  }

  async interruptAll(): Promise<void> {
    await Promise.all(
      [...this.sessionsById.values()].map((session) => session.interrupt().catch(() => undefined)),
    );
  }

  get activeSessionCount(): number {
    let count = 0;
    for (const session of this.sessionsById.values()) {
      if (!SETTLED_STATES.has(session.state)) {
        count += 1;
      }
    }
    return count;
  }
}

function usableCheckpoint(checkpoint: ResumableCheckpoint | undefined): boolean {
  // The platform only lists paused/ready checkpoints as resumable; waiting never is.
  return (
    checkpoint !== undefined && (checkpoint.status === "ready" || checkpoint.status === "paused")
  );
}

function textOf(
  value: Readonly<Record<string, unknown>> | undefined,
  key: string,
): string | undefined {
  const item = value?.[key];
  return typeof item === "string" && item.trim() ? item : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A recovery backoff that ends early once the run is interrupted. */
function sleepInterruptible(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function asLicenseError(error: unknown): unknown {
  if (error instanceof ApiError && error.status === 403 && isLicenseDetail(error.detail)) {
    return new LicenseExpiredError(String(error.detail), error.detail);
  }
  if (error instanceof StreamClosedError && error.code === 4003) {
    return licenseErrorFromCloseReason(error.message) ?? error;
  }
  return error;
}
