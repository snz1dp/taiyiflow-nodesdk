import { randomUUID } from "node:crypto";
import {
  ApiError,
  ConfigurationError,
  LicenseError,
  LicenseExpiredError,
  ProtocolError,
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
import { ChatRequest, normalizeRelationSessions } from "./models/chat-request.js";
import {
  CloseCode,
  EventType,
  RecoveryPolicy,
  SessionState,
  type SessionState as SessionStateValue,
} from "./models/constants.js";
import { applyRequestDefaults } from "./models/request-defaults.js";
import { RunContext } from "./models/run.js";
import { StreamEvent } from "./models/stream-event.js";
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

const RESTART_STATES: ReadonlySet<string> = new Set<string>([
  SessionState.IDLE,
  SessionState.DONE,
  SessionState.CANCELLED,
  SessionState.INTERRUPTED,
  SessionState.ERROR,
  SessionState.DISCONNECTED,
]);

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
  // must not replay it (enforced in Phase 5).
  private toolExecutionObservedValue = false;
  private terminalStreamError: Error | undefined;

  constructor(agent: TaiyiAgent, sessionId: string, hooks: SessionHooks = {}) {
    this.agent = agent;
    this.sessionIdValue = sessionId;
    this.streamHooks = hooks.streamHooks ?? [];
    this.sessionHooks = hooks.sessionHooks ?? [];
    this.toolHooks = hooks.toolHooks ?? [];
    this.permissionHooks = hooks.permissionHooks ?? [];
    this.events = new SessionEventQueue(agent.eventQueueSize, agent.logger);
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
    return this.startStream(request, SessionState.CONNECTING, {
      notifyStart: true,
      concurrencyPending,
      signal: options.signal,
    });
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
    try {
      const request = this.context.lastRequest;
      if (!request) {
        throw new ProtocolError("Session request has not been initialized");
      }
      if (this.concurrencyPending) {
        await this.agent.recheckExecutionConcurrency(this);
      }
      await this.agent.prepareToolSupply(this, request);
      if (stream.notifyStart) {
        await this.notifyStart();
      }
      const abort = this.runAbort;
      const signal = abort.signal;
      while (this.stream === stream && !this.terminalNotified) {
        let serverClosed = false;
        try {
          const watchdog = this.agent.newStreamWatchdog();
          const events = await this.agent.openStream(request, signal);
          this.stateValue = SessionState.STREAMING;
          for await (const event of withIdleWatchdog(events, watchdog, abort)) {
            if (this.stream !== stream || this.terminalNotified) {
              return;
            }
            this.context.update(event);
            await this.notifyStreamEvent(event);
            if (event.isUserPauseCheckpoint) {
              // The server marks unfinished calls cancelled at the pause checkpoint; without
              // this branch the run would be misread as DONE.
              this.toolCancellation.cancelled = true;
              await this.events.putEvent(event);
              await this.finish(SessionState.PAUSED, "Execution requires user resume");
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
            if (this.suspensionObserved) {
              await this.finish(
                SessionState.SUSPENDED,
                "Execution is waiting for external tool results",
              );
            } else if (freezeOutranksClose) {
              await this.disconnected("network-freeze");
            } else {
              await this.finish(SessionState.DONE, "Execution completed");
            }
            return;
          }
          await this.disconnected("Stream ended before the server close event");
        } catch (error) {
          if (this.stream !== stream || this.terminalNotified) {
            return;
          }
          if (error instanceof StreamClosedError && error.code === CloseCode.SERVICE_RESTART) {
            // The server is draining for a restart: a recoverable disconnect, never a failure.
            await this.disconnected(error.message);
            return;
          }
          await this.fail(error);
          return;
        }
      }
    } catch (error) {
      if (!this.terminalNotified) {
        await this.fail(error);
      }
    }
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
      readonly concurrencyPending: boolean;
      readonly signal?: AbortSignal;
    },
  ): SessionStream {
    if (this.closed) {
      throw new SessionClosedError("Session has been closed");
    }
    this.agent.sessions.register(this);
    this.context.nextRecoveryGeneration();
    this.context.lastRequest = structuredClone(request);
    this.stateValue = state;
    this.concurrencyPending = init.concurrencyPending;
    this.toolCancellation = { cancelled: false };
    this.events = new SessionEventQueue(this.agent.eventQueueSize, this.agent.logger);
    this.terminalNotified = false;
    this.terminalStreamError = undefined;
    this.suspensionObserved = false;
    this.toolExecutionObservedValue = false;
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

  private requireRestartState(): void {
    if (this.closed) {
      throw new SessionClosedError("Session has been closed");
    }
    if (!RESTART_STATES.has(this.stateValue)) {
      throw new SessionConflictError(`Session cannot start a new run: ${this.stateValue}`);
    }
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

  private async disconnected(reason: string): Promise<void> {
    if (this.agent.options.recoveryPolicy === RecoveryPolicy.AUTO) {
      this.agent.logger.warn(
        "Automatic recovery is not available yet; the session settled as disconnected",
        { sessionId: this.sessionIdValue },
      );
    }
    this.stateValue = SessionState.DISCONNECTED;
    this.context.consumeNetworkFreeze();
    await this.notifyStreamClose(reason);
    await this.finish(SessionState.DISCONNECTED, reason);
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

function asLicenseError(error: unknown): unknown {
  if (error instanceof ApiError && error.status === 403 && isLicenseDetail(error.detail)) {
    return new LicenseExpiredError(String(error.detail), error.detail);
  }
  if (error instanceof StreamClosedError && error.code === 4003) {
    return licenseErrorFromCloseReason(error.message) ?? error;
  }
  return error;
}
