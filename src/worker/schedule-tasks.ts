import { ConfigurationError, SessionConflictError, ToolExecutionError, redact } from "../errors.js";
import { NOOP_LOGGER, type Logger } from "../logger.js";
import type { PermissionHook, ToolExecutionHook } from "../hooks.js";
import { SessionState } from "../models/constants.js";
import { ChatRequest } from "../models/chat-request.js";
import type { JsonObject, JsonValue } from "../transport/json.js";
import type { ExecutionController } from "../transport/execution.js";
import type { ScheduleClient } from "../transport/platform.js";
import type { AgentSession, CreateSessionOptions, SessionStream } from "../session.js";
import type { ResumableCheckpoint } from "../models/run.js";
import { ToolCall } from "../models/tool.js";
import type { ToolDispatcher } from "../tools/dispatch.js";
import type { ToolExecutionContext } from "../plugins/manager.js";
import type { TaskControl, WorkerTaskHandler } from "./tasks.js";
import { TaskCancelledError, TaskDetachedError, TaskTimeoutError } from "./tasks.js";
import type { TaskDispatch } from "../collaboration/models.js";

export const SCHEDULE_DEFAULT_TIMEOUT_SECONDS = 300;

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

  private commit(): void {
    const text = this.segment.join("");
    if (stripThink(text)) {
      this.lastVisible = text;
    }
  }
}

/** The agent surface a schedule run needs; `TaiyiAgent` satisfies it. */
export interface ScheduleAgent {
  readonly workspace: string;
  readonly toolHooks: readonly ToolExecutionHook[];
  readonly permissionHooks: readonly PermissionHook[];
  readonly schedules: ScheduleClient;
  readonly execution: ExecutionController;
  readonly tools: ToolDispatcher;
  createSession(init?: CreateSessionOptions): AgentSession;
  sessionStatus(sessionId: string): Promise<Record<string, unknown> | undefined>;
  renameSession(sessionId: string, sessionName: string): Promise<void>;
}

export type ScheduleControlRegistrar = (
  task: TaskDispatch,
  control: TaskControl,
  registered: boolean,
) => void | Promise<void>;

export interface ScheduleTaskHandlerInit {
  readonly onControl?: ScheduleControlRegistrar;
  readonly recoveryDelaysMs?: readonly number[];
  readonly logger?: Logger;
}

interface SessionExecution {
  readonly session: AgentSession;
  lock: Promise<void>;
}

class BudgetExpired extends Error {}

/**
 * Runs schedule dispatches. `request_mode` routes the run: `command` executes the prompt through
 * the shell tool chain, `ask`/`plan`/`agent` start a chat with the persisted metadata applied.
 * A client-side budget (`timeout_seconds`) interrupts local execution and reports timeout.
 */
export class ScheduleTaskHandler implements WorkerTaskHandler {
  private readonly agentFor: (flowId: string) => ScheduleAgent;
  private readonly onControl: ScheduleControlRegistrar | undefined;
  private readonly recoveryDelaysMs: readonly number[];
  private readonly logger: Logger;
  private readonly sessions = new Map<string, SessionExecution>();

  constructor(agentFor: (flowId: string) => ScheduleAgent, init: ScheduleTaskHandlerInit = {}) {
    if (init.recoveryDelaysMs !== undefined && init.recoveryDelaysMs.length === 0) {
      throw new ConfigurationError("Schedule recovery delays must not be empty");
    }
    this.agentFor = agentFor;
    this.onControl = init.onControl;
    this.recoveryDelaysMs = init.recoveryDelaysMs ?? SCHEDULE_RECOVERY_DELAYS_MS;
    this.logger = init.logger ?? NOOP_LOGGER;
  }

  async execute(task: TaskDispatch, _progress: unknown, signal: AbortSignal): Promise<JsonObject> {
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
    let execution: SessionExecution;
    let newSession = false;
    if (task.sessionId) {
      const key = `${task.flowId}\0${task.sessionId}`;
      let shared = this.sessions.get(key);
      if (!shared) {
        shared = {
          session: agent.createSession({ sessionId: task.sessionId }),
          lock: Promise.resolve(),
        };
        this.sessions.set(key, shared);
      }
      execution = shared;
    } else {
      execution = { session: agent.createSession(), lock: Promise.resolve() };
      newSession = true;
    }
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
        const running = this.run(execution.session, task, mode, local.signal);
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
    mode: string,
    signal: AbortSignal,
  ): Promise<JsonObject> {
    const control = new SessionControl(session);
    await this.onControl?.(task, control, true);
    const segments = new TextSegments();
    let stream: SessionStream | undefined;
    try {
      // Registration replays a pending cancel; re-check so a cancel during preparation is never lost.
      if (control.cancelRequested || signal.aborted) {
        throw new TaskCancelledError();
      }
      stream = session.chat(this.chatRequest(task, mode));
      for (;;) {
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
          await control.waitResume(signal);
          if (control.cancelRequested || control.detached) {
            continue;
          }
          if (FROZEN_STATES.has(session.state)) {
            stream = await session.resume();
            continue;
          }
          stream = undefined;
        }
        if (
          session.state === SessionState.CANCELLED ||
          session.state === SessionState.INTERRUPTED
        ) {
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
      }
    } finally {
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
