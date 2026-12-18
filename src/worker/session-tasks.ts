import { ConfigurationError, SessionConflictError, ToolExecutionError, redact } from "../errors.js";
import { NOOP_LOGGER, type Logger } from "../logger.js";
import type { MaybePromise, PermissionHook, StreamHook, ToolExecutionHook } from "../hooks.js";
import { SessionState } from "../models/constants.js";
import { ChatRequest } from "../models/chat-request.js";
import type { JsonObject, JsonValue } from "../transport/json.js";
import type { ExecutionController } from "../transport/execution.js";
import type { ScheduleClient } from "../transport/platform.js";
import { EXECUTING_STATES } from "../session.js";
import type { AgentSession, CreateSessionOptions, SessionStream } from "../session.js";
import { ToolCall, type WaitingToolCall } from "../models/tool.js";
import type { ResumableCheckpoint } from "../models/run.js";
import type { ToolDispatcher } from "../tools/dispatch.js";
import type { ToolExecutionContext, PluginManager } from "../plugins/manager.js";
import { type FileDelivery } from "../plugins/delivery.js";
import type { SubtaskMcpResolver } from "./subtasks.js";
import { SubtaskCapabilitySnapshot } from "./subtasks.js";
import type { PlatformMcpConnector } from "./platform-mcp.js";
import type { TaskControl, WorkerTaskHandler } from "./tasks.js";
import { TaskCancelledError, TaskDetachedError, TaskTimeoutError } from "./tasks.js";
import type { SessionOwnerStore } from "./session-owner-store.js";
import { TaskDispatch } from "../collaboration/models.js";
import type { ResumeRequest } from "../collaboration/models.js";
import type { InMemoryReportOutbox } from "../tools/outbox.js";
import { OutboxType } from "../tools/outbox.js";

export const SCHEDULE_DEFAULT_TIMEOUT_SECONDS = 300;

const THINKING_EFFORTS: ReadonlySet<string> = new Set(["low", "medium", "high"]);

/** Wire fields of the dispatch run options; absent or invalid keys are dropped. */
export function runOptionsWire(options: Readonly<Record<string, unknown>>): JsonObject {
  const wire: JsonObject = {};
  const reasoning = options["reasoning"];
  if (typeof reasoning === "boolean") {
    wire["reasoning"] = reasoning;
  }
  const effort = options["thinking_effort"];
  if (typeof effort === "string" && THINKING_EFFORTS.has(effort.trim())) {
    wire["thinking_effort"] = effort.trim();
  }
  const model = typeof options["model"] === "string" ? options["model"].trim() : "";
  // A custom model may need the user's desktop tunnel; a background Worker has no client
  // network, so it keeps the default model instead.
  if (model !== "" && !model.startsWith("custom:")) {
    wire["model"] = model;
  }
  const internetSearch = options["internet_search"];
  if (typeof internetSearch === "boolean") {
    wire["internet_search"] = internetSearch;
  }
  for (const key of ["knowledge_scopes", "knowledge_docs"]) {
    const values = options[key];
    if (
      Array.isArray(values) &&
      values.length > 0 &&
      values.every((item) => typeof item === "string" && item.trim() !== "")
    ) {
      wire[key] = [...values];
    }
  }
  return wire;
}

/** Wait before each disconnect-recovery round; the last rounds all wait the maximum delay. */
export const SCHEDULE_RECOVERY_DELAYS_MS: readonly number[] = [
  1000, 2000, 5000, 10000, 20000, 30000, 30000, 30000, 30000,
];

const SCHEDULE_REQUEST_MODES: ReadonlySet<string> = new Set(["agent", "ask", "plan", "command"]);
const SCHEDULE_FINAL_STATUSES: ReadonlySet<string> = new Set([
  "success",
  "failed",
  "timeout",
  "cancelled",
]);
const ACTIVE_STATES: ReadonlySet<string> = new Set([
  SessionState.CONNECTING,
  SessionState.STREAMING,
  SessionState.TOOL_CALLING,
  SessionState.PAUSING,
  SessionState.RESUMING,
  SessionState.DISCONNECTED,
  SessionState.RESTARTING,
]);
// Frozen runs hold no local execution but stay RUNNING as platform tasks.
const FROZEN_STATES: ReadonlySet<string> = new Set([SessionState.PAUSED, SessionState.SUSPENDED]);
const SUMMARY_LENGTH = 100;
// SUSPENDED sessions hold no local execution; a resume push may adopt them once the checkpoint is resumable.
const ADOPTABLE_STATES: ReadonlySet<string> = new Set([
  SessionState.IDLE,
  SessionState.DISCONNECTED,
  SessionState.ERROR,
  SessionState.SUSPENDED,
]);
// A resume notification may arrive while the frozen origin stream is still active.
const PRE_FREEZE_ACTIVE_STATES: ReadonlySet<string> = new Set([
  SessionState.CONNECTING,
  SessionState.STREAMING,
  SessionState.TOOL_CALLING,
]);
const TERMINAL_CANCEL_STATES: ReadonlySet<string> = new Set([
  SessionState.CANCELLED,
  SessionState.INTERRUPTED,
]);
const TASK_REQUEST_MODES: ReadonlySet<string> = new Set(["ask", "plan", "agent"]);
const DISCONNECT_WAIT_TIMEOUT_MS = 300_000;
const DISCONNECT_POLL_MS = 200;
const DEFERRED_RESUME_WAIT_MS = 120_000;
const DEFERRED_RESUME_POLL_MS = 200;
const ADOPTED_WATCH_POLL_MS = 500;
// Fallback for dispatches without a payload flow_id: resolve the platform default flow.
export const SERVER_DEFAULT_FLOW = "SERVER_DEFAULT";
const THINK_OPEN = "<think>";
const THINK_CLOSE = "</think>";

export type RunRecordState = "final" | "superseded" | "active";

/** Wait before round `nextAttempt` (1-based); beyond the ladder the last step is used. */
export function scheduleRecoveryDelayMs(
  nextAttempt: number,
  delays: readonly number[] = SCHEDULE_RECOVERY_DELAYS_MS,
): number {
  const index = Math.min(Math.max(nextAttempt - 1, 0), delays.length - 1);
  return delays[index] ?? 0;
}

/** Ladder delay versus a network-freezing retry-after hint: the larger wins, the hint is capped. */
export function scheduleRunRetryDelayMs(
  nextAttempt: number,
  retryAfterMs = 0,
  delays: readonly number[] = SCHEDULE_RECOVERY_DELAYS_MS,
): number {
  return Math.max(
    scheduleRecoveryDelayMs(nextAttempt, delays),
    Math.min(Math.max(retryAfterMs, 0), delays[delays.length - 1] ?? 0),
  );
}

/** A bare list or a paginated `{data: [...]}` runs response. */
export function scheduleRecordsList(response: unknown): unknown[] {
  if (Array.isArray(response)) {
    return response;
  }
  const data = isRecord(response) ? response["data"] : undefined;
  return Array.isArray(data) ? data : [];
}

/**
 * Run-record state before a recovery round. A missing record is superseded when other records
 * exist and final when the list is empty; a newer `triggered_at` on another record supersedes this run.
 */
export function checkScheduleRunRecord(
  records: readonly unknown[],
  runRecordId: string,
): RunRecordState {
  let mine: Readonly<Record<string, unknown>> | undefined;
  for (const item of records) {
    if (isRecord(item) && item["id"] === runRecordId) {
      mine = item;
      break;
    }
  }
  if (!mine) {
    return records.length > 0 ? "superseded" : "final";
  }
  if (typeof mine["status"] === "string" && SCHEDULE_FINAL_STATUSES.has(mine["status"])) {
    return "final";
  }
  const triggeredAt = parseIso(mine["triggered_at"]);
  if (triggeredAt !== undefined) {
    for (const item of records) {
      if (!isRecord(item) || item["id"] === runRecordId) {
        continue;
      }
      const other = parseIso(item["triggered_at"]);
      if (other !== undefined && other > triggeredAt) {
        return "superseded";
      }
    }
  }
  return "active";
}

/** Only network checkpoints that need no user resume are schedule-resumable. */
export function pickScheduleCheckpoint(
  checkpoints: readonly ResumableCheckpoint[],
  sessionId: string,
  runId: string,
): ResumableCheckpoint | undefined {
  return checkpoints.find(
    (checkpoint) =>
      checkpoint.sessionId === sessionId &&
      checkpoint.runId === runId &&
      checkpoint.pauseReason === "network" &&
      checkpoint.requiresUserResume === false,
  );
}

/** Keeps only the non-think segments; an unclosed think block drops everything after the tag. */
export function stripThink(text: string): string {
  const visible: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const openIndex = text.indexOf(THINK_OPEN, cursor);
    const segment = openIndex < 0 ? text.slice(cursor) : text.slice(cursor, openIndex);
    if (segment.trim()) {
      visible.push(segment.trim());
    }
    if (openIndex < 0) {
      break;
    }
    const closeIndex = text.indexOf(THINK_CLOSE, openIndex + THINK_OPEN.length);
    if (closeIndex < 0) {
      break;
    }
    cursor = closeIndex + THINK_CLOSE.length;
  }
  return visible.join("\n\n");
}

/** Last AI message, think-stripped, truncated to 100 characters. */
export function scheduleSummary(text: string): string {
  const raw = stripThink(text);
  return raw.length > SUMMARY_LENGTH ? `${raw.slice(0, SUMMARY_LENGTH)}...` : raw;
}

/** `timeout_seconds` from the dispatch payload. */
export function scheduleBudgetSeconds(task: TaskDispatch): number {
  const value = task.payload["timeout_seconds"];
  if (typeof value === "number" && value > 0) {
    return value;
  }
  return SCHEDULE_DEFAULT_TIMEOUT_SECONDS;
}

/** Full text plus the last AI message, split on `split_assistant_message`. */
export class TextSegments {
  private readonly chunks: string[] = [];
  private segment: string[] = [];
  private lastVisible = "";

  add(chunk: string): void {
    this.chunks.push(chunk);
    this.segment.push(chunk);
  }

  split(): void {
    this.commit();
    this.segment = [];
  }

  get fullText(): string {
    return this.chunks.join("");
  }

  get lastText(): string {
    this.commit();
    return this.lastVisible;
  }

  /** Text appended after the first `marker` chunks. */
  since(marker: number): string[] {
    return this.chunks.slice(marker);
  }

  get count(): number {
    return this.chunks.length;
  }

  private commit(): void {
    const text = this.segment.join("");
    if (stripThink(text)) {
      this.lastVisible = text;
    }
  }
}

/** The agent surface a worker task needs; `TaiyiAgent` satisfies it. */
export interface McpBoundAgent {
  readonly plugins: PluginManager;
  clientToolGroups: Readonly<Record<string, readonly unknown[]>>;
}

export interface ScheduleAgent {
  readonly workspace: string;
  /** Per-session workspace directory; the task's working directory for relative paths. */
  workspaceFor?(flowId: string, sessionId: string): string;
  /** Shares the workspace of a session with the other sessions of the same owner key. */
  bindSessionOwner?(flowId: string, sessionId: string, owner: string): void;
  /** Worker-only task output delivery ledger (deliver_file). */
  readonly fileDelivery?: FileDelivery;
  /** Worker-only platform MCP connector; connects a flow's via-client servers. */
  readonly platformMcp?: PlatformMcpConnector;
  readonly toolHooks: readonly ToolExecutionHook[];
  readonly permissionHooks: readonly PermissionHook[];
  readonly schedules: ScheduleClient;
  readonly execution: ExecutionController;
  readonly tools: ToolDispatcher;
  createSession(init?: CreateSessionOptions): AgentSession;
  sessionStatus(sessionId: string): Promise<Record<string, unknown> | undefined>;
  renameSession(sessionId: string, sessionName: string): Promise<void>;
  resolveFlowId(): Promise<string>;
  suspendedTools: { listWaiting(init?: { limit?: number }): Promise<WaitingToolCall[]> };
  toolReporter: { flush(): Promise<unknown> };
  reconcileDeadLetters(): Promise<unknown>;
  flushResumeReports(): Promise<void>;
  close(): Promise<void>;
}

export type ScheduleControlRegistrar = (
  task: TaskDispatch,
  control: TaskControl,
  registered: boolean,
) => void | Promise<void>;

export interface AgentSessionTaskHandlerInit {
  readonly onControl?: ScheduleControlRegistrar;
  readonly recoveryDelaysMs?: readonly number[];
  readonly logger?: Logger;
  /** Local-only observation of a tool_suspend freeze; the task stays RUNNING on the platform. */
  readonly onTaskWaiting?: (
    taskId: string,
    waitingCallIds: readonly string[],
  ) => MaybePromise<void>;
  /** Terminal outcome of a task adopted after a restart; never re-executes it. */
  readonly onAdoptedSuccess?: (task: TaskDispatch, result: JsonObject) => MaybePromise<void>;
  readonly onAdoptedFailure?: (task: TaskDispatch, error: string) => MaybePromise<void>;
  /** Fallback flow for dispatches without a payload flow_id; `SERVER_DEFAULT` resolves `/api/v1/config`. */
  readonly defaultFlowId?: string;
  /** A todo whose flow_id differs from this binding is refused; unset disables the check. */
  readonly boundFlowId?: string;
  /** Session-ownership principal, resolved per request; undefined keeps the platform default. */
  readonly sessionPrincipalId?: () => string | undefined;
  /** Read-only proof that a todo's agent source principal belongs to this account. */
  readonly sameOwnerProbe?: (task: TaskDispatch) => MaybePromise<boolean | undefined>;
  /** Resolves the client MCP server configurations a dialogue subtask is allowed to use. */
  readonly mcpResolver?: SubtaskMcpResolver;
  /** Owner key of a task's session workspace; unset keeps one directory per session. */
  readonly sessionOwner?: (task: TaskDispatch) => string;
  /** Keeps the owner bindings across restarts; unset keeps them in memory only. */
  readonly sessionOwnerStore?: SessionOwnerStore;
}

/** Owner key of sessions the worker itself initiated: no source principal to share with. */
export const WORKER_OWNED_SESSION_OWNER = "worker";

/** Sessions of one source principal (a user or an agent) share a workspace; the rest are the worker's own. */
export function sessionWorkspaceOwner(task: TaskDispatch): string {
  const type = task.sourcePrincipalType.trim();
  const id = task.sourcePrincipalId.trim();
  return !type || type === WORKER_OWNED_SESSION_OWNER || !id
    ? WORKER_OWNED_SESSION_OWNER
    : `${type}\0${id}`;
}

interface ResumeAck {
  callback: ((result: string) => Promise<void>) | undefined;
  accepted: boolean;
}

interface BackgroundTask {
  readonly controller: AbortController;
  readonly done: Promise<void>;
}

interface SessionExecution {
  readonly session: AgentSession;
  readonly resumeAck: ResumeAck;
  lock: Promise<void>;
  resumeTask: BackgroundTask | undefined;
  // Text and protocol error observed on a platform-driven resume stream after restart re-adoption.
  adoptedSegments: TextSegments;
  adoptedError: string | undefined;
  adoptedWatch: AbortController | undefined;
  // One parked resume waiter per execution; redeliveries while parked are absorbed.
  deferredResume: AbortController | undefined;
}

/** The first stream event proves the backend processed the resume; only then is the ack sent. */
class ResumeAckHook implements StreamHook {
  constructor(private readonly ack: ResumeAck) {}

  async onEvent(): Promise<void> {
    if (this.ack.callback !== undefined && !this.ack.accepted) {
      this.ack.accepted = true;
      await this.ack.callback("accepted");
    }
  }
}

class BudgetExpired extends Error {}

/**
 * Runs schedule dispatches. `request_mode` routes the run: `command` executes the prompt through
 * the shell tool chain, `ask`/`plan`/`agent` start a chat with the persisted metadata applied.
 * A client-side budget (`timeout_seconds`) interrupts local execution and reports timeout.
 */
export class AgentSessionTaskHandler implements WorkerTaskHandler {
  private readonly agentFactory: (flowId: string) => ScheduleAgent;
  private readonly onControl: ScheduleControlRegistrar | undefined;
  private readonly recoveryDelaysMs: readonly number[];
  private readonly logger: Logger;
  private readonly onTaskWaiting: AgentSessionTaskHandlerInit["onTaskWaiting"];
  private readonly onAdoptedSuccess: AgentSessionTaskHandlerInit["onAdoptedSuccess"];
  private readonly onAdoptedFailure: AgentSessionTaskHandlerInit["onAdoptedFailure"];
  private readonly defaultFlowId: string;
  private readonly bound: string;
  private readonly sessionPrincipalId: (() => string | undefined) | undefined;
  private readonly sameOwnerProbe: AgentSessionTaskHandlerInit["sameOwnerProbe"];
  private readonly sessionOwner: AgentSessionTaskHandlerInit["sessionOwner"];
  private readonly sessionOwnerStore: SessionOwnerStore | undefined;
  private readonly mcpResolver: SubtaskMcpResolver | undefined;
  private readonly sessions = new Map<string, SessionExecution>();
  private readonly resumeGates = new Map<string, Promise<void>>();
  private readonly agents = new Map<string, ScheduleAgent>();
  private defaultFlowAgent: ScheduleAgent | undefined;
  private recoveryInFlight = false;

  constructor(agentFor: (flowId: string) => ScheduleAgent, init: AgentSessionTaskHandlerInit = {}) {
    if (init.recoveryDelaysMs !== undefined && init.recoveryDelaysMs.length === 0) {
      throw new ConfigurationError("Schedule recovery delays must not be empty");
    }
    this.agentFactory = agentFor;
    this.onControl = init.onControl;
    this.recoveryDelaysMs = init.recoveryDelaysMs ?? SCHEDULE_RECOVERY_DELAYS_MS;
    this.logger = init.logger ?? NOOP_LOGGER;
    this.mcpResolver = init.mcpResolver;
    this.onTaskWaiting = init.onTaskWaiting;
    this.onAdoptedSuccess = init.onAdoptedSuccess;
    this.onAdoptedFailure = init.onAdoptedFailure;
    this.defaultFlowId = (init.defaultFlowId ?? "").trim();
    this.bound = (init.boundFlowId ?? "").trim();
    this.sessionPrincipalId = init.sessionPrincipalId;
    this.sameOwnerProbe = init.sameOwnerProbe;
    this.sessionOwner = init.sessionOwner;
    this.sessionOwnerStore = init.sessionOwnerStore;
  }

  private bindSessionOwner(agent: ScheduleAgent, task: TaskDispatch, sessionId: string): void {
    if (this.sessionOwner !== undefined) {
      const owner = this.sessionOwner(task);
      agent.bindSessionOwner?.(task.flowId, sessionId, owner);
      this.sessionOwnerStore?.save(task.flowId, sessionId, owner);
    }
  }

  /** Owners bound before a restart: a resumed session finds its source user's workspace again. */
  private restoreSessionOwners(agent: ScheduleAgent, flowId: string): void {
    for (const [sessionId, owner] of this.sessionOwnerStore?.load(flowId) ?? []) {
      agent.bindSessionOwner?.(flowId, sessionId, owner);
    }
  }

  private agentFor(flowId: string): ScheduleAgent {
    let agent = this.agents.get(flowId);
    if (!agent) {
      agent = this.agentFactory(flowId);
      this.restoreSessionOwners(agent, flowId);
      this.agents.set(flowId, agent);
    }
    return agent;
  }

  /** D9: the Worker connects the platform's via-client MCP servers itself; a failure never blocks. */
  private async connectPlatformMcp(agent: ScheduleAgent, flowId: string): Promise<void> {
    const connector = agent.platformMcp;
    if (!connector) {
      return;
    }
    try {
      const bound = agent as unknown as McpBoundAgent;
      bound.clientToolGroups = await connector.connect(flowId, bound.plugins);
    } catch (error) {
      this.logger.warn(`Platform MCP assembly skipped: ${redact(error)}`);
    }
  }

  async execute(task: TaskDispatch, _progress: unknown, signal: AbortSignal): Promise<JsonObject> {
    const routed = await this.route(task);
    if (routed.taskType === "schedule") {
      return this.runSchedule(routed, signal);
    }
    const shared = this.sharedExecution(this.agentFor(routed.flowId), routed);
    const request = await this.taskChatRequest(routed);
    return locked(shared.execution, () =>
      this.run(shared.execution.session, routed, request, signal, shared.execution),
    );
  }

  private async runSchedule(task: TaskDispatch, signal: AbortSignal): Promise<JsonObject> {
    const mode = task.requestMode || "agent";
    if (!SCHEDULE_REQUEST_MODES.has(mode)) {
      throw new ConfigurationError(`Unsupported schedule request_mode: ${mode}`);
    }
    if (mode === "command") {
      return this.runCommand(task, signal);
    }
    return this.runPrompt(task, mode, signal);
  }

  /** command mode: the prompt runs through the tool chain, so permissions, hooks and the whitelist apply. */
  private async runCommand(task: TaskDispatch, signal: AbortSignal): Promise<JsonObject> {
    const agent = this.agentFor(task.flowId);
    const budget = scheduleBudgetSeconds(task);
    const workingDirectory = task.payload["working_directory"];
    const arguments_: Record<string, unknown> = {
      command: task.inputValue.trim(),
      timeout: budget,
    };
    if (typeof workingDirectory === "string" && workingDirectory.trim()) {
      arguments_["workingDirectory"] = workingDirectory;
    }
    const context: ToolExecutionContext = {
      sessionId: task.sessionId || `schedule:${task.runRecordId}`,
      runId: task.runRecordId || undefined,
      taskId: task.taskId || undefined,
      requestMode: "agent",
      flowId: task.flowId,
      workspace: agent.workspace,
      signal,
    };
    const call = ToolCall.fromWire({
      id: task.runRecordId || task.taskId,
      name: "shell_exec",
      arguments: arguments_,
    });
    const started = Date.now();
    const result = await agent.tools.dispatch(context, call, {
      toolHooks: agent.toolHooks,
      permissionHooks: agent.permissionHooks,
      signal,
    });
    const durationMs = Date.now() - started;
    if (!result.success) {
      const output = result.result;
      if (isRecord(output) && output["timedOut"] === true) {
        throw new TaskTimeoutError(`任务执行超时（${Math.floor(budget)} 秒）`);
      }
      throw new ToolExecutionError(result.error || "command 执行失败");
    }
    return { output: result.result as JsonValue, exit_code: 0, duration_ms: durationMs };
  }

  private async runPrompt(
    task: TaskDispatch,
    mode: string,
    signal: AbortSignal,
  ): Promise<JsonObject> {
    const agent = this.agentFor(task.flowId);
    const shared = this.sharedExecution(agent, task);
    const execution = shared.execution;
    const newSession = shared.fresh;
    const budgetMs = scheduleBudgetSeconds(task) * 1000;
    const started = Date.now();
    const result = await locked(execution, async () => {
      const local = new AbortController();
      const forward = (): void => local.abort(signal.reason);
      signal.addEventListener("abort", forward, { once: true });
      if (signal.aborted) {
        forward();
      }
      let timer: NodeJS.Timeout | undefined;
      const expired = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new BudgetExpired()), budgetMs);
      });
      try {
        const running = this.run(
          execution.session,
          task,
          this.chatRequest(task, mode),
          local.signal,
        );
        running.catch(() => undefined);
        return await Promise.race([running, expired]);
      } catch (error) {
        if (error instanceof BudgetExpired) {
          // Interrupt local execution only; the terminal status is decided by the timeout report.
          await execution.session.interrupt();
          local.abort(new TaskCancelledError());
          throw new TaskTimeoutError(
            `任务执行超时（${Math.floor(budgetMs / 1000)} 秒）`,
            Date.now() - started,
          );
        }
        if (
          !(error instanceof ToolExecutionError) ||
          execution.session.state !== SessionState.DISCONNECTED
        ) {
          throw error;
        }
        // A mid-stream disconnect leaves the server loop frozen; recover inside the remaining budget.
        // `await` keeps the finally block from aborting the recovery's own signal.
        return await this.recover(
          agent,
          execution,
          task,
          budgetMs - (Date.now() - started),
          local.signal,
        );
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", forward);
        local.abort(new TaskCancelledError());
      }
    });
    result["duration_ms"] = Date.now() - started;
    const lastText = result["last_text"];
    const source = typeof lastText === "string" && lastText ? lastText : result["text"];
    delete result["last_text"];
    result["summary"] = scheduleSummary(typeof source === "string" ? source : "");
    if (newSession) {
      await this.titleSession(agent, task, execution);
    }
    return result;
  }

  /** Ladder recovery: one probe plus one round per delay step, bounded by the remaining budget. */
  private async recover(
    agent: ScheduleAgent,
    execution: SessionExecution,
    task: TaskDispatch,
    remainingMs: number,
    signal: AbortSignal,
  ): Promise<JsonObject> {
    const session = execution.session;
    const delays = this.recoveryDelaysMs;
    const rounds = delays.length + 1;
    const maxDelay = delays[delays.length - 1] ?? 0;
    const deadline = Date.now() + Math.max(remainingMs, 0);
    let attempt = 0;
    let discoveryFailures = 0;
    let extended = false;
    let checked = false;
    let delay = 0;
    for (;;) {
      if (delay > 0) {
        const wait = Math.min(delay, Math.max(deadline - Date.now(), 0));
        delay = 0;
        if (wait > 0) {
          await sleep(wait, signal);
        }
      }
      if (Date.now() >= deadline) {
        await session.interrupt();
        throw new TaskTimeoutError(`任务执行超时（${Math.floor(scheduleBudgetSeconds(task))} 秒）`);
      }
      if (!checked) {
        let state: RunRecordState | "unavailable" = "active";
        try {
          state = await this.checkRecoverable(agent, task);
          checked = true;
        } catch (error) {
          if (signal.aborted) {
            throw error;
          }
          this.logger.warn(
            `Schedule recovery pre-check failed for ${task.runRecordId}; retrying later`,
            {
              error: errorText(error),
            },
          );
        }
        if (state === "final") {
          // The run already settled on the platform; a late report would be ignored.
          throw new TaskDetachedError();
        }
        if (state === "superseded" || state === "unavailable") {
          throw new TaskCancelledError();
        }
      }
      const executing = await this.sessionExecuting(agent, task);
      if (executing === false) {
        throw new ToolExecutionError("连接中断，自动恢复未成功");
      }
      if (executing === undefined) {
        if (!extended && attempt + 1 < rounds) {
          attempt += 1;
          delay = scheduleRunRetryDelayMs(attempt, 0, delays);
          continue;
        }
        throw new ToolExecutionError("连接中断，自动恢复未成功");
      }
      let checkpoint: ResumableCheckpoint | undefined;
      try {
        const checkpoints = await agent.execution.listResumable({
          flowId: task.flowId,
          sessionId: session.sessionId,
        });
        checkpoint = pickScheduleCheckpoint(checkpoints, session.sessionId, task.runRecordId);
        discoveryFailures = 0;
      } catch (error) {
        // Discovery failures back off on their own counter and never consume a round.
        if (signal.aborted) {
          throw error;
        }
        discoveryFailures += 1;
        this.logger.warn(
          `Schedule checkpoint discovery failed (${discoveryFailures} consecutive) for ${task.runRecordId}`,
          { error: errorText(error) },
        );
        delay = scheduleRecoveryDelayMs(discoveryFailures, delays);
        continue;
      }
      if (checkpoint) {
        try {
          return await this.drainResume(execution, task, checkpoint, signal);
        } catch (error) {
          if (
            !(error instanceof ToolExecutionError) ||
            session.state !== SessionState.DISCONNECTED
          ) {
            throw error;
          }
          // Interrupted again mid-resume: climb the ladder, then extend while the server loop executes.
          if (!extended) {
            attempt += 1;
            if (attempt >= rounds) {
              extended = true;
            }
          }
          delay = extended ? maxDelay : scheduleRunRetryDelayMs(attempt, 0, delays);
          continue;
        }
      }
      if (!extended && attempt + 1 < rounds) {
        attempt += 1;
        delay = scheduleRunRetryDelayMs(attempt, 0, delays);
        continue;
      }
      extended = true;
      delay = maxDelay;
    }
  }

  private async checkRecoverable(
    agent: ScheduleAgent,
    task: TaskDispatch,
  ): Promise<RunRecordState | "unavailable"> {
    const records = scheduleRecordsList(await agent.schedules.runs(task.scheduleId, { limit: 20 }));
    const state = checkScheduleRunRecord(records, task.runRecordId);
    if (state !== "active") {
      return state;
    }
    const saved = await agent.schedules.get(task.scheduleId);
    if (isRecord(saved)) {
      if (saved["disabled"] === true) {
        return "unavailable";
      }
      const endAt = parseIso(saved["effective_end_at"]);
      if (endAt !== undefined && endAt <= Date.now()) {
        return "unavailable";
      }
    }
    return "active";
  }

  /** True or false from the session snapshot; undefined when the status is unavailable. */
  private async sessionExecuting(
    agent: ScheduleAgent,
    task: TaskDispatch,
  ): Promise<boolean | undefined> {
    if (!task.flowId.trim() || !task.sessionId.trim()) {
      return undefined;
    }
    let snapshot: Record<string, unknown> | undefined;
    try {
      snapshot = await agent.sessionStatus(task.sessionId);
    } catch (error) {
      this.logger.warn(`Schedule session status unavailable for ${task.sessionId}`, {
        error: errorText(error),
      });
      return undefined;
    }
    return isRecord(snapshot) && typeof snapshot["executing"] === "boolean"
      ? snapshot["executing"]
      : undefined;
  }

  /** Resumes from a network checkpoint without re-sending the prompt and drains to a terminal state. */
  private async drainResume(
    execution: SessionExecution,
    task: TaskDispatch,
    checkpoint: ResumableCheckpoint,
    signal: AbortSignal,
  ): Promise<JsonObject> {
    const session = execution.session;
    const segments = new TextSegments();
    const stream = await session.resume(checkpoint);
    try {
      for await (const event of abortable(stream, signal)) {
        if (event.isSplitAssistantMessage) {
          segments.split();
        }
        if (event.messageText !== undefined) {
          segments.add(event.messageText);
        }
        if (event.isError) {
          throw new ToolExecutionError(
            `Agent session failed: ${event.errorMessage || "unknown error"}`,
          );
        }
      }
      if (session.state === SessionState.DISCONNECTED) {
        throw new ToolExecutionError("Schedule resume stream disconnected");
      }
      if (session.state === SessionState.CANCELLED || session.state === SessionState.INTERRUPTED) {
        throw new TaskCancelledError();
      }
      if (session.state !== SessionState.DONE) {
        throw new ToolExecutionError(`Agent session ended in state ${session.state}`);
      }
      return {
        session_id: session.sessionId,
        run_id: session.runContext.runId ?? "",
        text: stripThink(segments.fullText),
        last_text: segments.lastText,
      };
    } finally {
      await stream.close();
    }
  }

  /** Default routing: an explicit payload flow_id always wins and is never rewritten. */
  private async route(task: TaskDispatch): Promise<TaskDispatch> {
    if (task.taskType === "schedule") {
      return task;
    }
    if (task.taskKind === "todo" && task.flowId.trim()) {
      const bound = await this.boundFlowId();
      if (bound && bound !== task.flowId.trim()) {
        throw new ConfigurationError(
          `Todo task flow_id ${task.flowId} does not match the worker's bound flow ${bound}; ` +
            "cross-flow todo execution is not supported",
        );
      }
    }
    let routed = task;
    if (!routed.flowId.trim()) {
      if (!this.defaultFlowId) {
        throw new ConfigurationError(
          "Agent session task requires flow_id (payload flow_id is missing " +
            "and no default flow is configured)",
        );
      }
      const flowId = await this.resolveDefaultFlowId();
      this.logger.info(`Task ${task.taskId} has no payload flow_id; falling back to default flow`);
      routed = withFields(routed, { flow_id: flowId });
    }
    if (!routed.flowId.trim() || !routed.inputValue.trim()) {
      throw new ConfigurationError("Agent session task requires flow_id and input_value");
    }
    // The platform-issued child session identifies the run's owner side.
    if (routed.taskKind === "todo" && routed.childSessionId.trim()) {
      routed = withFields(routed, { session_id: routed.childSessionId });
    }
    return routed;
  }

  private async resolveDefaultFlowId(): Promise<string> {
    if (SERVER_DEFAULT_FLOW !== this.defaultFlowId) {
      return this.defaultFlowId;
    }
    // The factory receives an empty flow id: the agent resolves /config default_flow_id lazily.
    this.defaultFlowAgent ??= this.agentFactory("");
    return (await this.defaultFlowAgent.resolveFlowId()).trim();
  }

  /** The todo cross-flow binding; empty when unset or not resolvable yet, which skips the check. */
  private async boundFlowId(): Promise<string> {
    if (this.bound !== SERVER_DEFAULT_FLOW) {
      return this.bound;
    }
    try {
      return await this.resolveDefaultFlowId();
    } catch (error) {
      this.logger.debug("Flow binding unavailable; todo cross-flow check skipped", {
        error: errorText(error),
      });
      return "";
    }
  }

  private sharedExecution(
    agent: ScheduleAgent,
    task: TaskDispatch,
  ): { execution: SessionExecution; fresh: boolean } {
    if (task.sessionId) {
      const key = `${task.flowId}\0${task.sessionId}`;
      let shared = this.sessions.get(key);
      if (!shared) {
        // Bind before the first request: the session workspace is derived from the owner.
        this.bindSessionOwner(agent, task, task.sessionId);
        shared = newExecution(agent, task.sessionId);
        this.sessions.set(key, shared);
      }
      return { execution: shared, fresh: false };
    }
    const fresh = newExecution(agent);
    this.bindSessionOwner(agent, task, fresh.session.sessionId);
    return { execution: fresh, fresh: true };
  }

  private async taskChatRequest(task: TaskDispatch): Promise<ChatRequest> {
    let request: ChatRequest;
    if (task.taskKind === "todo") {
      request = await this.todoChatRequest(task);
    } else if (task.taskKind === "dialogue_subtask") {
      if (!task.childRunId || !task.childSessionId || !task.sourceRunId) {
        throw new ConfigurationError(
          "Dialogue subtask requires child_run_id, child_session_id and source_run_id",
        );
      }
      if (!TASK_REQUEST_MODES.has(task.requestMode)) {
        throw new ConfigurationError("Dialogue subtask request_mode is invalid");
      }
      const command = task.payload["command_payload"] ?? task.payload["command"];
      const snapshot = SubtaskCapabilitySnapshot.fromMapping(
        isRecord(command) ? command : task.payload,
      );
      request = ChatRequest.fromWire({
        input_value: task.inputValue,
        run_id: task.childRunId,
        parent_id: task.sourceRunId,
        request_type: task.requestMode,
      });
      snapshot.apply(request);
      if (snapshot.clientMcpServerNames.length > 0) {
        if (!this.mcpResolver) {
          throw new ConfigurationError("Dialogue subtask MCP resolver is not configured");
        }
        const allowed = new Set(snapshot.clientMcpServerNames);
        const resolved = await this.mcpResolver.resolve(task.flowId, allowed);
        if (!isRecord(resolved)) {
          throw new ConfigurationError("Subtask MCP resolver must return an object");
        }
        const servers: Record<string, unknown> = {};
        for (const [name, config] of Object.entries(resolved)) {
          if (allowed.has(name) && isRecord(config)) {
            servers[name] = structuredClone(config);
          }
        }
        request.clientMcpServers = servers;
      }
    } else {
      request = ChatRequest.fromWire({ input_value: task.inputValue });
    }
    const principal = this.sessionPrincipalId?.();
    return principal ? { ...request, principalId: principal } : request;
  }

  /**
   * A todo forwards its dispatching principal as the acting principal only for the agent source
   * form and only after a read-only same-owner probe; an inconclusive probe never blocks the task.
   */
  private async todoChatRequest(task: TaskDispatch): Promise<ChatRequest> {
    const mode = task.requestMode.trim();
    if (mode && !TASK_REQUEST_MODES.has(mode)) {
      throw new ConfigurationError(`Todo task requires a valid request_mode, got: ${mode}`);
    }
    const actor = task.sourcePrincipalId.trim();
    const own = this.sessionPrincipalId?.() ?? "";
    let actorPrincipalId: string | undefined;
    if (task.sourcePrincipalType === "agent" && actor && actor !== own) {
      let sameOwner: boolean | undefined;
      try {
        sameOwner = await this.sameOwnerProbe?.(task);
      } catch (error) {
        this.logger.debug(
          `Same-owner probe failed for todo ${task.taskId}; actor_principal_id not forwarded`,
          { error: errorText(error) },
        );
      }
      if (sameOwner === true) {
        actorPrincipalId = actor;
      }
    }
    return ChatRequest.fromWire({
      input_value: task.inputValue,
      ...(task.files ? { files: [...task.files] } : {}),
      ...(mode ? { request_type: mode } : {}),
      ...(task.childRunId ? { run_id: task.childRunId } : {}),
      ...(actorPrincipalId ? { actor_principal_id: actorPrincipalId } : {}),
      ...runOptionsWire(task.runOptions),
    });
  }

  /**
   * Platform-driven checkpoint resume. Unacknowledged failures propagate so the connection releases
   * its dedup claim and the platform can redeliver; the per-key gate keeps retries from racing.
   */
  async resumeAgentLoop(
    request: ResumeRequest,
    ack: (result: string) => Promise<void>,
  ): Promise<void> {
    const agent = this.agentFor(request.flowId);
    const key = `${request.flowId}\0${request.sessionId}`;
    await withGate(this.resumeGates, key, async () => {
      const existing = this.sessions.get(key);
      const state = existing?.session.state;
      if (existing && state !== undefined && EXECUTING_STATES.has(state)) {
        if (
          PRE_FREEZE_ACTIVE_STATES.has(state) &&
          existing.session.runContext.hasOutstandingSuspensions
        ) {
          // The notification can arrive before the frozen origin stream closes; acking it now
          // would consume it and strand the task, so the resume is parked until the stream settles.
          this.deferResume(existing, request, ack);
          return;
        }
        await ack("already_running");
        return;
      }
      const checkpoints = await agent.execution.listResumable({
        flowId: request.flowId,
        sessionId: request.sessionId,
      });
      const match = checkpoints.find(
        (candidate) =>
          candidate.id === request.checkpointId && candidate.version === request.checkpointVersion,
      );
      if (!match) {
        await ack("ignored_stale");
        return;
      }
      if (existing && state !== undefined && ADOPTABLE_STATES.has(state)) {
        const currentRunId = existing.session.runContext.runId;
        if (currentRunId !== undefined && currentRunId !== match.runId) {
          await ack("ignored_stale");
          return;
        }
        await this.resumeCheckpoint(existing, match, ack);
        return;
      }
      this.sessions.delete(key);
      const execution = newExecution(agent, request.sessionId);
      this.sessions.set(key, execution);
      await this.resumeCheckpoint(execution, match, ack);
    });
  }

  private deferResume(
    execution: SessionExecution,
    request: ResumeRequest,
    ack: (result: string) => Promise<void>,
  ): void {
    // Already parked: no second driver and no early ack; the platform redelivers until it settles.
    if (execution.deferredResume) {
      return;
    }
    const controller = new AbortController();
    execution.deferredResume = controller;
    void this.deferredResumeWaiter(execution, request, ack, controller.signal).finally(() => {
      if (execution.deferredResume === controller) {
        execution.deferredResume = undefined;
      }
    });
  }

  /** Re-enters resumeAgentLoop once the origin stream settles; on expiry nothing is acked. */
  private async deferredResumeWaiter(
    execution: SessionExecution,
    request: ResumeRequest,
    ack: (result: string) => Promise<void>,
    signal: AbortSignal,
  ): Promise<void> {
    const where = `Deferred resume for checkpoint ${request.checkpointId}`;
    try {
      const deadline = Date.now() + DEFERRED_RESUME_WAIT_MS;
      while (Date.now() < deadline) {
        const state = execution.session.state;
        if (state === SessionState.SUSPENDED || ADOPTABLE_STATES.has(state)) {
          await this.resumeAgentLoop(request, ack);
          return;
        }
        if (TERMINAL_CANCEL_STATES.has(state) || state === SessionState.DONE) {
          await ack("ignored_stale");
          return;
        }
        await sleep(Math.min(DEFERRED_RESUME_POLL_MS, Math.max(deadline - Date.now(), 1)), signal);
      }
      this.logger.warn(`${where} timed out; leaving the notification unacknowledged`, {
        detail: { taskId: request.checkpointId },
      });
    } catch (error) {
      if (!signal.aborted) {
        this.logger.warn(`${where} failed; leaving the notification unacknowledged`, {
          error: errorText(error),
        });
      }
    }
  }

  private async resumeCheckpoint(
    execution: SessionExecution,
    checkpoint: ResumableCheckpoint,
    ack: (result: string) => Promise<void>,
  ): Promise<void> {
    execution.resumeTask?.controller.abort();
    execution.resumeAck.accepted = false;
    execution.resumeAck.callback = ack;
    this.startDrain(execution, await execution.session.resume(checkpoint));
  }

  private startDrain(execution: SessionExecution, stream: SessionStream): void {
    const controller = new AbortController();
    const done = (async () => {
      try {
        for await (const event of abortable(stream, controller.signal)) {
          if (event.isSplitAssistantMessage) {
            execution.adoptedSegments.split();
          }
          if (event.messageText !== undefined) {
            execution.adoptedSegments.add(event.messageText);
          }
          if (event.isError) {
            execution.adoptedError = event.errorMessage || "unknown error";
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          execution.adoptedError = errorText(error);
          this.logger.warn("Platform-driven agent loop resume failed", {
            error: errorText(error),
          });
        }
      } finally {
        await stream.close();
      }
    })();
    execution.resumeTask = { controller, done };
  }

  /**
   * Restart reconciliation for a RUNNING task snapshot. Read-only: a session that still has
   * waiting suspensions on the platform is adopted passively so a later resume notification can
   * drive it here. Nothing is replayed and no task status is reported.
   */
  async adoptWaitingTask(task: TaskDispatch): Promise<void> {
    if (!task.flowId.trim() || !task.sessionId.trim()) {
      return;
    }
    const key = `${task.flowId}\0${task.sessionId}`;
    await withGate(this.resumeGates, key, async () => {
      if (this.sessions.has(key)) {
        return;
      }
      try {
        const agent = this.agentFor(task.flowId);
        const waiting = (await agent.suspendedTools.listWaiting({ limit: 200 })).filter(
          (call) => call.sessionId === task.sessionId,
        );
        const runId = waiting[0]?.runId;
        if (!runId) {
          return;
        }
        this.bindSessionOwner(agent, task, task.sessionId);
        const execution = newExecution(agent, task.sessionId);
        // Only the run identity is adopted; stale call ids could re-trigger the missed-event freeze.
        execution.session.attachWaiting(runId);
        this.sessions.set(key, execution);
        await this.notifyTaskWaiting(
          task.taskId,
          waiting.filter((call) => call.runId === runId).map((call) => call.callId),
        );
        const controller = new AbortController();
        execution.adoptedWatch = controller;
        void this.watchAdopted(execution, task, controller.signal).catch((error: unknown) => {
          if (!controller.signal.aborted) {
            this.logger.warn(`Adopted-task outcome watch failed for task ${task.taskId}`, {
              error: errorText(error),
            });
          }
        });
        this.logger.info(
          `Adopted waiting session ${task.sessionId} for RUNNING task ${task.taskId} after restart`,
        );
      } catch (error) {
        // A failed probe leaves the task untouched for the next round; work is never replayed.
        this.logger.warn(`Waiting-task reconciliation stays pending for task ${task.taskId}`, {
          error: errorText(error),
        });
      }
    });
  }

  /** Reports the outcome of an adopted task exactly once; re-freezes and transport states keep waiting. */
  private async watchAdopted(
    execution: SessionExecution,
    task: TaskDispatch,
    signal: AbortSignal,
  ): Promise<void> {
    const session = execution.session;
    for (;;) {
      const owner = execution.resumeTask;
      if (owner) {
        await settleWithin(owner.done, ADOPTED_WATCH_POLL_MS, signal);
      } else {
        await sleep(ADOPTED_WATCH_POLL_MS, signal);
      }
      const state = session.state;
      if (FROZEN_STATES.has(state) || ACTIVE_STATES.has(state)) {
        continue;
      }
      // A platform-side cancel already reconciles the task.
      if (!TERMINAL_CANCEL_STATES.has(state)) {
        if (state === SessionState.DONE && execution.adoptedError === undefined) {
          const fullText = stripThink(execution.adoptedSegments.fullText);
          await this.onAdoptedSuccess?.(task, {
            session_id: session.sessionId,
            run_id: session.runContext.runId ?? "",
            text:
              task.taskKind === "todo"
                ? stripThink(execution.adoptedSegments.lastText) || fullText
                : fullText,
          });
        } else {
          await this.onAdoptedFailure?.(
            task,
            execution.adoptedError || `Adopted session ended in state ${state}`,
          );
        }
      }
      return;
    }
  }

  private async awaitDisconnectRecovery(
    control: SessionControl,
    execution: SessionExecution,
    signal: AbortSignal,
  ): Promise<BackgroundTask | undefined> {
    // Returns the recovery consumer that now owns the session queue, or undefined when the
    // existing stream can be iterated again.
    const session = execution.session;
    const before = execution.resumeTask;
    const deadline = Date.now() + DISCONNECT_WAIT_TIMEOUT_MS;
    while (session.state === SessionState.DISCONNECTED) {
      if (control.detached) {
        throw new TaskDetachedError();
      }
      if (control.cancelRequested) {
        return undefined;
      }
      if (Date.now() >= deadline) {
        throw new ToolExecutionError(
          "Agent session disconnected; automatic recovery did not complete",
        );
      }
      await sleep(DISCONNECT_POLL_MS, signal);
    }
    // A recovery that is mid-flight may not have published its consumer yet.
    await sleep(DISCONNECT_POLL_MS, signal);
    const owner = execution.resumeTask;
    return owner && owner !== before ? owner : undefined;
  }

  private async notifyTaskWaiting(
    taskId: string,
    waitingCallIds: readonly string[],
  ): Promise<void> {
    try {
      await this.onTaskWaiting?.(taskId, waitingCallIds);
    } catch (error) {
      this.logger.warn("Task waiting observer failed", { error: errorText(error) });
    }
  }

  async flushToolReports(): Promise<void> {
    for (const agent of this.agents.values()) {
      await agent.toolReporter.flush();
      await agent.reconcileDeadLetters();
    }
  }

  /** Replays the persisted checkpoint submissions of the flows that have due entries. */
  async flushResumeReports(outbox?: InMemoryReportOutbox): Promise<void> {
    if (!outbox) {
      for (const agent of this.agents.values()) {
        await agent.flushResumeReports();
      }
      return;
    }
    const flowIds = new Set<string>();
    for (const entry of outbox.list(OutboxType.CHECKPOINT_TOOL_RESULTS)) {
      if (entry.isDue && entry.flowId) {
        flowIds.add(entry.flowId);
      }
    }
    for (const flowId of [...flowIds].sort()) {
      await this.agentFor(flowId).flushResumeReports();
    }
  }

  /**
   * Reconnect recovery round: single-flight, every disconnected session resumes. An explicit
   * external trigger, so it also applies under the MANUAL policy; one failing session never
   * aborts the round.
   */
  async recoverDisconnectedSessions(): Promise<void> {
    if (this.recoveryInFlight) {
      return;
    }
    this.recoveryInFlight = true;
    try {
      await Promise.all(
        [...this.sessions.values()]
          .filter((execution) => execution.session.state === SessionState.DISCONNECTED)
          .map(async (execution) => {
            try {
              this.startDrain(execution, await execution.session.resume());
            } catch (error) {
              this.logger.warn(
                `Recovery stays pending for session ${execution.session.sessionId}`,
                {
                  error: errorText(error),
                },
              );
            }
          }),
      );
    } finally {
      this.recoveryInFlight = false;
    }
  }

  async close(): Promise<void> {
    const agents = [...this.agents.values()];
    if (this.defaultFlowAgent) {
      agents.push(this.defaultFlowAgent);
    }
    this.defaultFlowAgent = undefined;
    const executions = [...this.sessions.values()];
    this.agents.clear();
    this.sessions.clear();
    this.resumeGates.clear();
    const pending = executions.flatMap((execution) => [
      execution.resumeTask?.controller,
      execution.adoptedWatch,
      execution.deferredResume,
    ]);
    for (const controller of pending) {
      controller?.abort();
    }
    await Promise.allSettled(
      executions.map((execution) => execution.resumeTask?.done ?? Promise.resolve()),
    );
    for (const agent of agents) {
      await agent.close();
    }
  }

  private async titleSession(
    agent: ScheduleAgent,
    task: TaskDispatch,
    execution: SessionExecution,
  ): Promise<void> {
    const name = task.payload["name"];
    const sessionId = execution.session.sessionId;
    if (typeof name !== "string" || !name.trim() || !sessionId) {
      return;
    }
    try {
      await agent.renameSession(sessionId, `定时任务标题：${name}`);
    } catch (error) {
      this.logger.warn(`Failed to title schedule session ${sessionId}`, {
        error: errorText(error),
      });
    }
  }

  private async run(
    session: AgentSession,
    task: TaskDispatch,
    request: ChatRequest,
    signal: AbortSignal,
    // Present for ordinary tasks: they wait for freeze wake-ups and reconnect recovery.
    execution?: SessionExecution,
  ): Promise<JsonObject> {
    const control = new SessionControl(session);
    await this.onControl?.(task, control, true);
    const segments = new TextSegments();
    let stream: SessionStream | undefined;
    let waitingNotified = false;
    const agent = this.agentFor(task.flowId);
    const delivery = task.taskKind === "todo" ? agent.fileDelivery : undefined;
    let deliveryStarted = false;
    try {
      // Registration replays a pending cancel; re-check so a cancel during preparation is never lost.
      if (control.cancelRequested || signal.aborted) {
        throw new TaskCancelledError();
      }
      await this.connectPlatformMcp(agent, task.flowId);
      stream = session.chat(request);
      for (;;) {
        if (delivery && !deliveryStarted && session.sessionId) {
          deliveryStarted = true;
          delivery.begin(
            session.sessionId,
            task.flowId,
            agent.workspaceFor?.(task.flowId, session.sessionId) ?? agent.workspace,
          );
        }
        if (control.cancelRequested) {
          if (ACTIVE_STATES.has(session.state)) {
            try {
              await session.cancel();
            } catch (error) {
              if (!(error instanceof SessionConflictError)) {
                throw error;
              }
            }
          }
          throw new TaskCancelledError();
        }
        if (stream) {
          for await (const event of abortable(stream, signal)) {
            if (event.isSplitAssistantMessage) {
              segments.split();
            }
            if (event.messageText !== undefined) {
              segments.add(event.messageText);
            }
            if (event.isError) {
              throw new ToolExecutionError(
                `Agent session failed: ${event.errorMessage || "unknown error"}`,
              );
            }
          }
        }
        if (FROZEN_STATES.has(session.state)) {
          // A frozen run waits for an external wake-up: the task stays RUNNING and nothing is reported.
          if (execution && session.state === SessionState.SUSPENDED && !waitingNotified) {
            waitingNotified = true;
            await this.notifyTaskWaiting(task.taskId, [...session.runContext.waitingCallIds]);
          }
          await control.waitResume(signal);
          if (control.cancelRequested || control.detached) {
            continue;
          }
          if (FROZEN_STATES.has(session.state)) {
            stream = await session.resume();
            continue;
          }
          if (execution) {
            // The platform-driven resume owns the new stream; let it settle before judging the state.
            const owner = execution.resumeTask;
            if (owner) {
              await settleWithin(owner.done, 1000, signal);
            }
          }
          stream = undefined;
        }
        waitingNotified = false;
        if (execution && session.state === SessionState.DISCONNECTED && !control.cancelRequested) {
          // A dropped connection is not a task failure: the task stays RUNNING until a recovery
          // round resumes the session.
          const marker = execution.adoptedSegments.count;
          const owner = await this.awaitDisconnectRecovery(control, execution, signal);
          if (owner) {
            await owner.done;
            for (const text of execution.adoptedSegments.since(marker)) {
              segments.add(text);
            }
          }
          stream = undefined;
          continue;
        }
        if (
          session.state === SessionState.CANCELLED ||
          session.state === SessionState.INTERRUPTED
        ) {
          throw new TaskCancelledError();
        }
        if (session.state !== SessionState.DONE) {
          const detail = session.state === SessionState.ERROR ? execution?.adoptedError : undefined;
          throw new ToolExecutionError(
            `Agent session ended in state ${session.state}${detail ? `: ${detail}` : ""}`,
          );
        }
        // A todo result is the final AI message; earlier rounds only narrate tool calls.
        const fullText = stripThink(segments.fullText);
        const result: JsonObject = {
          session_id: session.sessionId,
          run_id: session.runContext.runId ?? "",
          text: task.taskKind === "todo" ? stripThink(segments.lastText) || fullText : fullText,
        };
        if (task.taskType === "schedule") {
          result["last_text"] = segments.lastText;
        }
        if (delivery && deliveryStarted) {
          deliveryStarted = false;
          const files = await delivery.flush(session.sessionId);
          if (files.length > 0) {
            result["files"] = files;
          }
        }
        return result;
      }
    } finally {
      if (delivery && deliveryStarted) {
        delivery.discard(session.sessionId);
      }
      control.invalidate();
      if (stream && !control.detached) {
        await stream.close();
      }
      await this.onControl?.(task, control, false);
    }
  }

  /** Consumes the persisted run policy from the dispatch metadata, not the desktop UI selection. */
  private chatRequest(task: TaskDispatch, mode: string): ChatRequest {
    const metadata = task.payload["metadata"];
    const model = isRecord(metadata) ? metadata["model"] : undefined;
    return ChatRequest.fromWire({
      input_value: task.inputValue,
      request_type: mode,
      ...(isRecord(metadata) && metadata["reasoning"] === true ? { reasoning: true } : {}),
      ...(typeof model === "string" && model.trim() ? { model } : {}),
    });
  }
}

class SessionControl implements TaskControl {
  private readonly session: AgentSession;
  private readonly waiters = new Set<() => void>();
  private valid = true;
  cancelRequested = false;
  detached = false;

  constructor(session: AgentSession) {
    this.session = session;
  }

  async pause(): Promise<void> {
    if (this.valid) {
      await this.session.pause();
    }
  }

  async resume(): Promise<void> {
    if (this.valid) {
      this.wake();
    }
  }

  async cancel(): Promise<void> {
    if (!this.valid) {
      return;
    }
    this.cancelRequested = true;
    try {
      // Before chat() there is no run to cancel remotely; frozen runs are cancellable.
      if (ACTIVE_STATES.has(this.session.state) || FROZEN_STATES.has(this.session.state)) {
        await this.session.cancel();
      }
    } finally {
      this.wake();
    }
  }

  /** Local-only detach: interrupt() is a no-op on frozen states, so those runs stay frozen server-side. */
  async detach(): Promise<void> {
    this.detached = true;
    this.session.interrupt();
    this.wake();
  }

  invalidate(): void {
    this.valid = false;
    this.wake();
  }

  /** Returns once the run loop should drive the session itself; polling covers silent state changes. */
  async waitResume(signal: AbortSignal): Promise<void> {
    for (;;) {
      if (this.detached) {
        throw new TaskDetachedError();
      }
      if (!this.valid || !FROZEN_STATES.has(this.session.state)) {
        return;
      }
      if (await this.wakeOrTimeout(200, signal)) {
        return;
      }
    }
  }

  private wake(): void {
    for (const waiter of [...this.waiters]) {
      waiter();
    }
  }

  private wakeOrTimeout(ms: number, signal: AbortSignal): Promise<boolean> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(abortReason(signal));
        return;
      }
      const settle = (woken: boolean): void => {
        clearTimeout(timer);
        this.waiters.delete(waiter);
        signal.removeEventListener("abort", onAbort);
        resolve(woken);
      };
      const waiter = (): void => settle(true);
      const onAbort = (): void => {
        clearTimeout(timer);
        this.waiters.delete(waiter);
        reject(abortReason(signal));
      };
      const timer = setTimeout(() => settle(false), ms);
      this.waiters.add(waiter);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new TaskCancelledError();
}

async function* abortable<T>(source: AsyncIterable<T>, signal: AbortSignal): AsyncGenerator<T> {
  const iterator = source[Symbol.asyncIterator]();
  for (;;) {
    const next = await new Promise<IteratorResult<T>>((resolve, reject) => {
      if (signal.aborted) {
        reject(abortReason(signal));
        return;
      }
      const onAbort = (): void => reject(abortReason(signal));
      signal.addEventListener("abort", onAbort, { once: true });
      iterator.next().then(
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
    if (next.done) {
      return;
    }
    yield next.value;
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortReason(signal));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortReason(signal));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function parseIso(value: unknown): number | undefined {
  if (typeof value !== "string" || !value.trim()) {
    return undefined;
  }
  const parsed = Date.parse(value.replace("Z", "+00:00"));
  return Number.isNaN(parsed) ? undefined : parsed;
}

function withFields(task: TaskDispatch, fields: Record<string, unknown>): TaskDispatch {
  return TaskDispatch.fromPayload({ ...task.payload, ...fields }, task.taskType);
}

function newExecution(agent: ScheduleAgent, sessionId?: string): SessionExecution {
  const resumeAck: ResumeAck = { callback: undefined, accepted: false };
  return {
    session: agent.createSession({ sessionId, streamHooks: [new ResumeAckHook(resumeAck)] }),
    resumeAck,
    lock: Promise.resolve(),
    resumeTask: undefined,
    adoptedSegments: new TextSegments(),
    adoptedError: undefined,
    adoptedWatch: undefined,
    deferredResume: undefined,
  };
}

/** Serializes per-key work such as resume retries; the gate entry is removed once it is released. */
async function withGate<T>(
  gates: Map<string, Promise<void>>,
  key: string,
  task: () => Promise<T>,
): Promise<T> {
  const previous = gates.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  gates.set(key, current);
  await previous;
  try {
    return await task();
  } finally {
    release();
    if (gates.get(key) === current) {
      gates.delete(key);
    }
  }
}

/** Waits for `target` for at most `ms`; a rejected target is treated as settled. */
async function settleWithin(
  target: Promise<unknown>,
  ms: number,
  signal: AbortSignal,
): Promise<void> {
  await Promise.race([target.catch(() => undefined), sleep(ms, signal)]);
}

async function locked<T>(execution: SessionExecution, fn: () => Promise<T>): Promise<T> {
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error));
}
