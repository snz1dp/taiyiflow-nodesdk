import { setTimeout as delay } from "node:timers/promises";
import { ChatRequest } from "../models/chat-request.js";
import { isRecord } from "../models/wire.js";
import {
  ConfigurationError,
  FlowRunError,
  FlowRunTimeoutError,
  ProtocolError,
  SubmissionUnknownError,
} from "../errors.js";
import { apiErrorFromResponse, pathSegment, type RestClient } from "./rest.js";

const TERMINAL_STATUSES: ReadonlySet<string> = new Set(["success", "failed", "cancelled"]);
const ACTIVE_STATUSES: ReadonlySet<string> = new Set(["pending", "running"]);

export interface FlowRunResult {
  readonly httpStatus: number;
  readonly mediaType: string | undefined;
  readonly sessionId: string | undefined;
  /** The `x-session-id` response header. */
  readonly responseSessionHeader: string | undefined;
  readonly outputs: readonly string[];
  readonly rawBody: string;
  readonly json: unknown;
}

export interface FlowRunTask {
  readonly taskId: string;
  readonly status: string;
  readonly flowId: string | undefined;
  readonly sessionId: string | undefined;
  readonly runId: string | undefined;
  readonly result: FlowRunResult | undefined;
  readonly error: unknown;
  readonly raw: Readonly<Record<string, unknown>>;
  /** success, failed or cancelled. */
  readonly terminal: boolean;
}

export interface FlowRunPollOptions {
  readonly requestTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly overallTimeoutMs?: number;
}

interface ResolvedPollOptions {
  readonly requestTimeoutMs: number;
  readonly pollIntervalMs: number;
  readonly overallTimeoutMs: number;
}

function resolvePollOptions(options: FlowRunPollOptions = {}): ResolvedPollOptions {
  const resolved = {
    requestTimeoutMs: options.requestTimeoutMs ?? 30_000,
    pollIntervalMs: options.pollIntervalMs ?? 2_000,
    overallTimeoutMs: options.overallTimeoutMs ?? 300_000,
  };
  if (Object.values(resolved).some((value) => !(value > 0))) {
    throw new ConfigurationError("Flow run timeouts and poll interval must be positive");
  }
  return resolved;
}

/** Non-streaming and asynchronous flow runs over REST; the agent loop stays on the platform. */
export class FlowRunClient {
  private closed = false;

  constructor(private readonly rest: RestClient) {}

  async run(
    flowId: string,
    request: ChatRequest,
    init: { requestTimeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<FlowRunResult> {
    const path = runPath(flowId);
    const response = await this.rest.requestRaw("POST", path, {
      json: body(request, false),
      timeoutMs: init.requestTimeoutMs,
      signal: init.signal,
    });
    if (response.status === 202) {
      throw new ProtocolError("Synchronous run unexpectedly returned an asynchronous task");
    }
    return resultFromResponse(response);
  }

  /** A transport failure, a non-2xx status or a malformed body leave the outcome unknown. */
  async submitAsync(
    flowId: string,
    request: ChatRequest,
    init: { requestTimeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<FlowRunTask> {
    const path = runPath(flowId);
    let response: Response;
    try {
      response = await this.rest.requestRaw("POST", path, {
        json: body(request, true),
        timeoutMs: init.requestTimeoutMs,
        signal: init.signal,
        raiseForStatus: false,
      });
    } catch (error) {
      // A caller's cancellation is not an SDK error and must stay distinguishable.
      if (init.signal?.aborted) {
        throw error;
      }
      throw new SubmissionUnknownError("Flow task submission outcome is unknown", { cause: error });
    }
    if (response.status < 200 || response.status >= 300) {
      throw await apiErrorFromResponse("POST", path, response);
    }
    if (response.status !== 202) {
      throw new SubmissionUnknownError("Flow task submission did not return HTTP 202");
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch (cause) {
      throw new SubmissionUnknownError("Flow task submission returned invalid JSON", { cause });
    }
    const taskId = isRecord(payload) ? payload["task_id"] : undefined;
    if (typeof taskId !== "string" || !taskId.trim()) {
      throw new SubmissionUnknownError("Flow task submission returned no task_id");
    }
    return taskFromWire(payload);
  }

  async poll(
    taskId: string,
    init: { requestTimeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<FlowRunTask> {
    const response = await this.rest.requestRaw("GET", taskPath(taskId), {
      timeoutMs: init.requestTimeoutMs,
      signal: init.signal,
    });
    return taskFromWire(await parseJson(response, "Flow task poll returned invalid JSON"));
  }

  async cancel(
    taskId: string,
    init: { requestTimeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<FlowRunTask> {
    const path = `${taskPath(taskId)}/cancel`;
    const response = await this.rest.requestRaw("POST", path, {
      json: {},
      timeoutMs: init.requestTimeoutMs,
      signal: init.signal,
    });
    if (response.status !== 202) {
      throw new ProtocolError("Task cancellation did not return HTTP 202");
    }
    return taskFromWire(await parseJson(response, "Task cancellation returned invalid JSON"));
  }

  /**
   * Polls until the task reaches a terminal status. On timeout or caller cancellation the task
   * is cancelled on the platform (best effort); the task itself is never resubmitted.
   */
  async awaitTask(
    taskId: string,
    init: { options?: FlowRunPollOptions; signal?: AbortSignal } = {},
  ): Promise<FlowRunTask> {
    this.assertNotClosed();
    const options = resolvePollOptions(init.options);
    const deadline = Date.now() + options.overallTimeoutMs;
    let cancelRequested = false;
    const requestCancel = async (): Promise<void> => {
      if (cancelRequested) {
        return;
      }
      cancelRequested = true;
      await this.bestEffortCancel(taskId, options.requestTimeoutMs);
    };
    try {
      while (!this.closed) {
        const task = await this.poll(taskId, {
          requestTimeoutMs: options.requestTimeoutMs,
          signal: init.signal,
        });
        if (task.terminal) {
          return task;
        }
        if (!ACTIVE_STATUSES.has(task.status)) {
          throw new ProtocolError(`Unknown flow task status: ${task.status}`);
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          await requestCancel();
          throw new FlowRunTimeoutError(taskId, cancelRequested);
        }
        await delay(Math.min(options.pollIntervalMs, remaining), undefined, {
          signal: init.signal,
        });
      }
    } catch (error) {
      if (init.signal?.aborted) {
        await requestCancel();
        throw init.signal.reason;
      }
      throw error;
    }
    throw new FlowRunError("Flow run client is closed");
  }

  close(): void {
    this.closed = true;
  }

  private assertNotClosed(): void {
    if (this.closed) {
      throw new FlowRunError("Flow run client is closed");
    }
  }

  private async bestEffortCancel(taskId: string, requestTimeoutMs: number): Promise<void> {
    try {
      await this.cancel(taskId, { requestTimeoutMs });
    } catch {
      // Best effort by contract: the caller already holds the timeout or cancellation outcome.
    }
  }
}

function body(request: ChatRequest, asynchronous: boolean): Record<string, unknown> {
  return { ...ChatRequest.toWire(request), async: asynchronous };
}

function runPath(flowId: string): string {
  if (!flowId.trim()) {
    throw new ConfigurationError("flow_id is required");
  }
  return `/api/v1/run/${pathSegment(flowId)}`;
}

function taskPath(taskId: string): string {
  if (!taskId.trim()) {
    throw new ConfigurationError("task_id is required");
  }
  return `/api/v1/run/tasks/${pathSegment(taskId)}`;
}

async function parseJson(response: Response, message: string): Promise<unknown> {
  try {
    return await response.json();
  } catch (cause) {
    throw new ProtocolError(message, { cause });
  }
}

function text(value: unknown, key: string): string | undefined {
  const item = isRecord(value) ? value[key] : undefined;
  return typeof item === "string" ? item : undefined;
}

function outputs(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

async function resultFromResponse(response: Response): Promise<FlowRunResult> {
  const rawBody = new TextDecoder().decode(await response.arrayBuffer());
  let mediaType = (response.headers.get("content-type") ?? "").split(";", 1)[0] || undefined;
  let parsed: unknown;
  if (mediaType && mediaType.toLowerCase().includes("json") && rawBody) {
    try {
      parsed = JSON.parse(rawBody);
    } catch (cause) {
      throw new ProtocolError("Flow run returned invalid JSON", { cause });
    }
    const declared = text(parsed, "media_type");
    if (declared !== undefined) {
      mediaType = declared;
    }
  }
  return {
    httpStatus: response.status,
    mediaType,
    sessionId: text(parsed, "session_id"),
    responseSessionHeader: response.headers.get("x-session-id") ?? undefined,
    outputs: outputs(isRecord(parsed) ? parsed["outputs"] : undefined),
    rawBody,
    json: parsed,
  };
}

function resultFromTaskResult(result: Readonly<Record<string, unknown>>): FlowRunResult {
  return {
    httpStatus: 200,
    mediaType: text(result, "media_type"),
    sessionId: text(result, "session_id"),
    responseSessionHeader: undefined,
    outputs: outputs(result["outputs"]),
    rawBody: JSON.stringify(result),
    json: structuredClone(result),
  };
}

function taskFromWire(value: unknown): FlowRunTask {
  if (!isRecord(value)) {
    throw new ProtocolError("Flow task response must be an object");
  }
  const taskId = value["task_id"];
  const status = value["status"];
  if (typeof taskId !== "string" || !taskId.trim()) {
    throw new ProtocolError("Flow task response requires task_id");
  }
  if (typeof status !== "string" || !status.trim()) {
    throw new ProtocolError("Flow task response requires status");
  }
  const rawResult = value["result"];
  return {
    taskId,
    status,
    flowId: text(value, "flow_id"),
    sessionId: text(value, "session_id"),
    runId: text(value, "run_id"),
    result: isRecord(rawResult) ? resultFromTaskResult(rawResult) : undefined,
    error: structuredClone(value["error"]),
    raw: structuredClone(value),
    terminal: TERMINAL_STATUSES.has(status),
  };
}
