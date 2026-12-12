import { randomUUID } from "node:crypto";

import { redact } from "../errors.js";
import { ChatRequest } from "../models/chat-request.js";
import type { ToolCall } from "../models/tool.js";
import type { Logger } from "../logger.js";
import { NOOP_LOGGER } from "../logger.js";
import type { PluginManager, ToolExecutionContext } from "../plugins/manager.js";
import { CollaborationTaskClient } from "../transport/platform.js";
import type { RestClient } from "../transport/rest.js";
import type { JsonMapping, JsonObject } from "../transport/json.js";

export const SUBTASK_TOOL_NAME = "run_subtask";
export const SUBTASK_TASK_KIND = "dialogue_subtask";

const REQUEST_MODES: Readonly<Record<string, number>> = { ask: 0, plan: 1, agent: 2 };
const SUCCESS_STATES = new Set(["success", "succeeded", "completed"]);
const FAILURE_STATES = new Set(["failed", "cancelled", "expired"]);
const DISPATCHED_STATUSES = new Set(["dispatched", "acknowledged", "running", "success", "failed"]);
const CAPABILITY_KEYS = [
  "reasoning",
  "internet_search",
  "knowledge_scopes",
  "knowledge_docs",
  "requested_skill_names",
  "client_skill_packages",
  "available_tools",
  "client_mcp_servers",
  "model",
] as const;

export type SubtaskDispatcher = (task: SubtaskTask) => Promise<JsonObject>;
export type SubtaskCanceller = (task: SubtaskTask) => Promise<void>;

/** Resolves the configuration of the client MCP servers a subtask may use. */
export interface SubtaskMcpResolver {
  resolve(
    flowId: string,
    serverNames: ReadonlySet<string>,
  ): Record<string, JsonMapping> | Promise<Record<string, JsonMapping>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function stringsOrText(value: unknown): string[] | string | undefined {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => text(item) !== undefined);
  }
  return text(value);
}

function toolNames(value: readonly unknown[]): string[] {
  const names: string[] = [];
  for (const item of value) {
    const name = typeof item === "string" ? item : isRecord(item) ? item["name"] : undefined;
    if (text(name) !== undefined && !names.includes(name as string)) {
      names.push(name as string);
    }
  }
  return names;
}

function mcpNames(value: unknown): string[] {
  let source: unknown = value;
  if (typeof source === "string") {
    try {
      source = JSON.parse(source);
    } catch {
      return [];
    }
  }
  return isRecord(source) ? Object.keys(source) : [];
}

/** Capability set a subtask inherits from its parent request; MCP server configurations are never carried. */
export class SubtaskCapabilitySnapshot {
  readonly reasoning: boolean | undefined;
  readonly internetSearch: boolean | undefined;
  readonly knowledgeScopes: string[] | string | undefined;
  readonly knowledgeDocs: string[] | string | undefined;
  readonly requestedSkillNames: readonly string[];
  readonly clientSkillPackages: readonly JsonMapping[];
  readonly clientMcpServerNames: readonly string[];
  readonly model: string | undefined;
  readonly #allowedTools: ReadonlySet<string> | undefined;

  constructor(
    init: {
      readonly reasoning?: boolean;
      readonly internetSearch?: boolean;
      readonly knowledgeScopes?: string[] | string;
      readonly knowledgeDocs?: string[] | string;
      readonly requestedSkillNames?: readonly string[];
      readonly clientSkillPackages?: readonly JsonMapping[];
      readonly clientMcpServerNames?: readonly string[];
      readonly allowedTools?: readonly string[];
      readonly model?: string;
    } = {},
  ) {
    this.reasoning = init.reasoning;
    this.internetSearch = init.internetSearch;
    this.knowledgeScopes = init.knowledgeScopes;
    this.knowledgeDocs = init.knowledgeDocs;
    this.requestedSkillNames = [...(init.requestedSkillNames ?? [])];
    this.clientSkillPackages = (init.clientSkillPackages ?? []).map((item) =>
      structuredClone(item),
    );
    this.clientMcpServerNames = [...(init.clientMcpServerNames ?? [])];
    this.model = init.model;
    this.#allowedTools = init.allowedTools === undefined ? undefined : new Set(init.allowedTools);
  }

  static fromRequest(request: ChatRequest | undefined): SubtaskCapabilitySnapshot {
    if (!request) {
      return new SubtaskCapabilitySnapshot();
    }
    const packages = request.clientSkillPackages;
    return new SubtaskCapabilitySnapshot({
      reasoning: request.reasoning,
      internetSearch: request.internetSearch,
      knowledgeScopes: stringsOrText(request.knowledgeScopes),
      knowledgeDocs: stringsOrText(request.knowledgeDocs),
      requestedSkillNames: request.requestedSkillNames ?? [],
      clientSkillPackages: Array.isArray(packages) ? (packages as JsonMapping[]) : [],
      clientMcpServerNames: mcpNames(request.clientMcpServers),
      allowedTools:
        request.availableTools === undefined ? undefined : toolNames(request.availableTools),
      model: text(request.model),
    });
  }

  /** Builds a snapshot from `features` plus the top-level capability keys of a mapped value. */
  static fromMapping(value: JsonMapping | Record<string, unknown>): SubtaskCapabilitySnapshot {
    const source = isRecord(value) ? value : {};
    const features: Record<string, unknown> = isRecord(source["features"])
      ? { ...source["features"] }
      : {};
    const names = features["client_mcp_server_names"];
    delete features["client_mcp_server_names"];
    for (const key of CAPABILITY_KEYS) {
      if (key in source) {
        features[key] = structuredClone(source[key]);
      }
    }
    const request = ChatRequest.fromWire(features as never);
    const snapshot = SubtaskCapabilitySnapshot.fromRequest(request);
    const serverNames = Array.isArray(names)
      ? names.filter((name): name is string => text(name) !== undefined)
      : [];
    return serverNames.length > 0
      ? new SubtaskCapabilitySnapshot({
          ...snapshot,
          allowedTools: snapshot.availableTools(),
          clientMcpServerNames: serverNames,
        })
      : snapshot;
  }

  toFeatures(): JsonObject {
    const features: JsonObject = {
      requested_skill_names: [...this.requestedSkillNames],
      client_mcp_server_names: [...this.clientMcpServerNames],
    };
    if (this.reasoning !== undefined) {
      features["reasoning"] = this.reasoning;
    }
    if (this.internetSearch !== undefined) {
      features["internet_search"] = this.internetSearch;
    }
    if (this.knowledgeScopes !== undefined) {
      features["knowledge_scopes"] = [...this.knowledgeScopes];
    }
    if (this.knowledgeDocs !== undefined) {
      features["knowledge_docs"] = [...this.knowledgeDocs];
    }
    if (this.model !== undefined) {
      features["model"] = this.model;
    }
    return features;
  }

  availableTools(): string[] | undefined {
    return this.#allowedTools === undefined ? undefined : [...this.#allowedTools].sort();
  }

  apply(request: ChatRequest): void {
    const target = request as unknown as Record<string, unknown>;
    target["reasoning"] = this.reasoning;
    target["internetSearch"] = this.internetSearch;
    target["knowledgeScopes"] =
      this.knowledgeScopes === undefined ? undefined : [...this.knowledgeScopes];
    target["knowledgeDocs"] =
      this.knowledgeDocs === undefined ? undefined : [...this.knowledgeDocs];
    target["requestedSkillNames"] = [...this.requestedSkillNames];
    target["clientSkillPackages"] = this.clientSkillPackages.map((item) => structuredClone(item));
    target["model"] = this.model;
    const tools = this.availableTools();
    target["availableTools"] = tools === undefined ? undefined : tools.map((name) => ({ name }));
  }
}

/** A platform collaboration task as seen by the orchestrator. */
export class SubtaskTask {
  readonly taskId: string;
  readonly version: number;
  readonly payload: JsonObject;

  constructor(taskId: string, version: number, payload: JsonObject) {
    this.taskId = taskId;
    this.version = version;
    this.payload = structuredClone(payload);
  }

  static fromPlatform(value: JsonMapping | Record<string, unknown>): SubtaskTask {
    const taskId = text(value["id"]) ?? text(value["task_id"]);
    if (taskId === undefined) {
      throw new RangeError("Subtask id is required");
    }
    const version = value["version"];
    return new SubtaskTask(
      taskId,
      typeof version === "number" && Number.isInteger(version) ? version : 0,
      value as JsonObject,
    );
  }

  get status(): string | undefined {
    return text(this.payload["status"]);
  }
}

interface SubtaskSpec {
  readonly index: number;
  readonly prompt: string;
  readonly flowId: string;
  readonly requestMode: string;
  readonly targetClientId: string | undefined;
  readonly targetDeviceId: string | undefined;
  readonly deliveryPolicy: string;
  readonly timeoutMs: number;
  readonly idempotencyKey: string;
  readonly childSessionId: string;
  readonly childRunId: string;
  readonly waitForCompletion: boolean;
}

interface CreatedTask {
  task: SubtaskTask;
  cancelRequested: boolean;
}

/** Signals that the parent run was cancelled while a subtask runner was pending. */
class ParentAborted {
  constructor(readonly reason: unknown) {}
}

export interface SubtaskOrchestratorInit {
  readonly canceller?: SubtaskCanceller;
  readonly localClientId?: string;
  readonly localDeviceId?: string;
  readonly maxTasks?: number;
  readonly maxParallelism?: number;
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly logger?: Logger;
}

/** Supplies `run_subtask`, which fans out dialogue subtasks through the platform or a local executor. */
export class SubtaskOrchestrator {
  readonly maxTasks: number;
  readonly maxParallelism: number;
  readonly timeoutMs: number;
  private readonly tasks: CollaborationTaskClient;
  private readonly canceller: SubtaskCanceller | undefined;
  private readonly localClientId: string | undefined;
  private readonly localDeviceId: string | undefined;
  private readonly pollIntervalMs: number;
  private readonly logger: Logger;

  constructor(
    rest: RestClient,
    plugins: PluginManager,
    private readonly dispatcher: SubtaskDispatcher | undefined = undefined,
    init: SubtaskOrchestratorInit = {},
  ) {
    const maxTasks = init.maxTasks ?? 16;
    const maxParallelism = init.maxParallelism ?? 4;
    const timeoutMs = init.timeoutMs ?? 3_600_000;
    const pollIntervalMs = init.pollIntervalMs ?? 250;
    if (!(maxTasks > 0) || !(maxParallelism > 0) || !(timeoutMs > 0) || !(pollIntervalMs > 0)) {
      throw new RangeError("Subtask limits must be positive");
    }
    this.tasks = new CollaborationTaskClient(rest);
    this.canceller = init.canceller;
    this.localClientId = init.localClientId;
    this.localDeviceId = init.localDeviceId;
    this.maxTasks = maxTasks;
    this.maxParallelism = Math.min(maxParallelism, maxTasks);
    this.timeoutMs = timeoutMs;
    this.pollIntervalMs = pollIntervalMs;
    this.logger = init.logger ?? NOOP_LOGGER;
    plugins.register(SUBTASK_TOOL_NAME, (context, call) => this.execute(context, call), {
      maxExecutionTimeMs: timeoutMs,
    });
  }

  async execute(context: ToolExecutionContext, call: ToolCall): Promise<JsonObject> {
    const arguments_ = isRecord(call.arguments) ? call.arguments : {};
    let specs: SubtaskSpec[];
    let parallelism: number;
    try {
      specs = this.specs(context, arguments_);
      parallelism = this.parallelism(arguments_, specs.length);
    } catch (error) {
      return { results: [], count: 0, successful: 0, error: errorText(error) };
    }
    const signal = context.signal;
    const created: CreatedTask[] = [];
    let active = 0;
    const waiting: (() => void)[] = [];
    const release = (): void => {
      const next = waiting.shift();
      if (next) {
        next();
      } else {
        active -= 1;
      }
    };
    const runners = specs.map(async (spec) => {
      if (active >= parallelism) {
        await new Promise<void>((resolve) => waiting.push(resolve));
      } else {
        active += 1;
      }
      try {
        return await this.runOne(context, call, spec, created, signal);
      } finally {
        release();
      }
    });
    const settled = await Promise.allSettled(runners);
    const failure = settled.find((item) => item.status === "rejected");
    if (failure && failure.status === "rejected") {
      await this.stop(created);
      throw failure.reason instanceof ParentAborted ? failure.reason.reason : failure.reason;
    }
    const results = settled.flatMap((item) => (item.status === "fulfilled" ? [item.value] : []));
    results.sort((left, right) => Number(left["index"]) - Number(right["index"]));
    return {
      results,
      count: results.length,
      successful: results.filter(
        (item) => item["status"] === "success" || item["detached"] === true,
      ).length,
    };
  }

  private specs(context: ToolExecutionContext, arguments_: Record<string, unknown>): SubtaskSpec[] {
    const rawTasks = arguments_["subtasks"] === undefined ? [arguments_] : arguments_["subtasks"];
    if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
      throw new RangeError("subtasks must be a non-empty array");
    }
    if (rawTasks.length > this.maxTasks) {
      throw new RangeError(`At most ${this.maxTasks} subtasks are allowed`);
    }
    const parentMode = context.requestMode || "agent";
    if (!(parentMode in REQUEST_MODES)) {
      throw new RangeError("Parent request mode is invalid");
    }
    return rawTasks.map((raw, index) => {
      const item = typeof raw === "string" ? { prompt: raw } : raw;
      if (!isRecord(item)) {
        throw new RangeError("Each subtask must be a prompt or object");
      }
      const prompt = text(item["prompt"]) ?? text(item["input"]);
      if (prompt === undefined) {
        throw new RangeError("Subtask prompt is required");
      }
      const requestMode =
        text(item["request_mode"]) ?? text(arguments_["request_mode"]) ?? parentMode;
      if (!(requestMode in REQUEST_MODES)) {
        throw new RangeError("Subtask request mode is invalid");
      }
      if (REQUEST_MODES[requestMode]! > REQUEST_MODES[parentMode]!) {
        throw new RangeError("Subtask request mode cannot exceed the parent mode");
      }
      const flowId = text(item["flow_id"]) ?? text(arguments_["flow_id"]) ?? context.flowId;
      if (flowId === undefined) {
        throw new RangeError("Subtask flow_id is required");
      }
      return {
        index,
        prompt,
        flowId,
        requestMode,
        targetClientId:
          text(item["target_client_id"]) ??
          text(arguments_["target_client_id"]) ??
          this.localClientId,
        targetDeviceId:
          text(item["target_device_id"]) ??
          text(arguments_["target_device_id"]) ??
          this.localDeviceId,
        deliveryPolicy:
          text(item["delivery_policy"]) ?? text(arguments_["delivery_policy"]) ?? "local_default",
        timeoutMs: subtaskTimeout(item, arguments_, this.timeoutMs),
        idempotencyKey: randomUUID().replace(/-/g, ""),
        childSessionId: randomUUID().replace(/-/g, ""),
        childRunId: randomUUID().replace(/-/g, ""),
        waitForCompletion: waitFlag(item, arguments_),
      };
    });
  }

  private parallelism(arguments_: Record<string, unknown>, count: number): number {
    if (arguments_["serial"] === true) {
      return 1;
    }
    const value = arguments_["max_parallelism"] ?? Math.min(count, this.maxParallelism);
    if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
      throw new RangeError("max_parallelism must be positive");
    }
    if (value > this.maxParallelism) {
      throw new RangeError("max_parallelism exceeds configured maximum");
    }
    return Math.min(value, count);
  }

  private async runOne(
    context: ToolExecutionContext,
    call: ToolCall,
    spec: SubtaskSpec,
    created: CreatedTask[],
    signal: AbortSignal | undefined,
  ): Promise<JsonObject> {
    const sourceRunId = context.runId || call.runId;
    if (!sourceRunId) {
      return failure(spec.index, "failed", "A persisted parent run is required");
    }
    const payload = this.createPayload(context, call, spec, sourceRunId);
    let task: SubtaskTask | undefined;
    try {
      const response = await raceAbort(this.tasks.create(payload), signal);
      if (isRecord(response)) {
        task = SubtaskTask.fromPlatform(response);
      }
    } catch (error) {
      if (error instanceof ParentAborted) {
        throw error;
      }
      task = undefined;
    }
    if (!task) {
      try {
        task = await this.reconcile(spec, sourceRunId);
      } catch {
        task = undefined;
      }
      if (!task) {
        return failure(
          spec.index,
          "unknown",
          "Task creation outcome is unknown; no matching platform task was found",
        );
      }
    }
    const runLocal = this.isLocal(spec) && !DISPATCHED_STATUSES.has(task.status ?? "");
    if (!spec.waitForCompletion && !runLocal) {
      return this.detachedResult(context, call, spec, task, sourceRunId);
    }
    const holder: CreatedTask = {
      task: new SubtaskTask(task.taskId, task.version, {
        ...task.payload,
        ...payload,
        id: task.taskId,
        task_id: task.taskId,
        version: task.version,
      }),
      cancelRequested: false,
    };
    created.push(holder);
    const runner = new AbortController();
    let timedOut = false;
    const onAbort = (): void => runner.abort(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      runner.abort();
    }, spec.timeoutMs);
    try {
      const work = runLocal
        ? this.dispatcher
          ? this.dispatcher(holder.task)
          : Promise.reject(new RangeError("No local subtask executor is configured"))
        : this.awaitRemote(holder.task, runner.signal);
      const result = await raceAbort(work, runner.signal);
      result["index"] ??= spec.index;
      result["task_id"] ??= holder.task.taskId;
      return result;
    } catch (error) {
      if (signal?.aborted) {
        throw new ParentAborted(signal.reason);
      }
      if (timedOut) {
        await this.cancel(holder);
        return failure(
          spec.index,
          "timeout",
          "Subtask did not finish before its deadline",
          holder.task,
        );
      }
      await this.cancel(holder);
      return failure(spec.index, "failed", errorText(error), holder.task);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  private createPayload(
    context: ToolExecutionContext,
    call: ToolCall,
    spec: SubtaskSpec,
    sourceRunId: string,
  ): JsonObject {
    const capabilities = SubtaskCapabilitySnapshot.fromRequest(context.chatRequest);
    const command: JsonObject = {
      input_value: spec.prompt,
      flow_id: spec.flowId,
      request_mode: spec.requestMode,
      parent_id: sourceRunId,
      wait_for_completion: spec.waitForCompletion,
      features: capabilities.toFeatures(),
      client_skill_packages: capabilities.clientSkillPackages.map((item) => structuredClone(item)),
    };
    const tools = capabilities.availableTools();
    if (tools !== undefined) {
      command["available_tools"] = tools;
    }
    const payload: JsonObject = {
      command_payload: command,
      task_kind: SUBTASK_TASK_KIND,
      delivery_policy: spec.deliveryPolicy,
      source_session_id: context.sessionId,
      source_run_id: sourceRunId,
      child_session_id: spec.childSessionId,
      child_run_id: spec.childRunId,
      correlation_id: randomUUID().replace(/-/g, ""),
      idempotency_key: spec.idempotencyKey,
      batch_id: randomUUID().replace(/-/g, ""),
    };
    const message = context.messageId || call.messageId;
    if (message) {
      payload["source_message_id"] = message;
    }
    if (context.taskId) {
      payload["parent_task_id"] = context.taskId;
    }
    if (spec.targetClientId) {
      payload["target_client_id"] = spec.targetClientId;
    }
    if (spec.targetDeviceId) {
      payload["target_device_id"] = spec.targetDeviceId;
    }
    return payload;
  }

  private detachedResult(
    context: ToolExecutionContext,
    call: ToolCall,
    spec: SubtaskSpec,
    task: SubtaskTask,
    sourceRunId: string,
  ): JsonObject {
    // Detached tasks stay out of the parent cancel chain: the platform task keeps
    // running after parent cancellation or SDK shutdown.
    const result: JsonObject = {
      index: spec.index,
      status: task.status ?? null,
      task_id: task.taskId,
      detached: true,
      task_kind: SUBTASK_TASK_KIND,
      child_session_id: spec.childSessionId,
      child_run_id: spec.childRunId,
      source_session_id: context.sessionId,
      source_run_id: sourceRunId,
    };
    const message = context.messageId || call.messageId;
    if (message) {
      result["source_message_id"] = message;
    }
    return result;
  }

  private async reconcile(
    spec: SubtaskSpec,
    sourceRunId: string,
  ): Promise<SubtaskTask | undefined> {
    const response = await this.tasks.list({
      filters: {
        source_run_id: sourceRunId,
        task_kind: SUBTASK_TASK_KIND,
        active_only: false,
        limit: 100,
      },
    });
    for (const value of taskList(response)) {
      if (
        value["idempotency_key"] === spec.idempotencyKey ||
        (value["child_session_id"] === spec.childSessionId &&
          value["child_run_id"] === spec.childRunId)
      ) {
        return SubtaskTask.fromPlatform(value);
      }
    }
    return undefined;
  }

  private isLocal(spec: SubtaskSpec): boolean {
    // An explicit client target must match the local client id (unknown local id means
    // not-local); a device target only mismatches when the local device id is known.
    // delivery_policy is platform-side dispatch, not routing.
    if (
      spec.targetClientId !== undefined &&
      (this.localClientId === undefined || spec.targetClientId !== this.localClientId)
    ) {
      return false;
    }
    return (
      spec.targetDeviceId === undefined ||
      this.localDeviceId === undefined ||
      spec.targetDeviceId === this.localDeviceId
    );
  }

  private async awaitRemote(task: SubtaskTask, signal: AbortSignal): Promise<JsonObject> {
    for (;;) {
      const current = await this.tasks.get(task.taskId, { signal });
      if (!isRecord(current)) {
        throw new RangeError("Subtask status response must be an object");
      }
      const latest = SubtaskTask.fromPlatform(current);
      const status = latest.status ?? "";
      if (SUCCESS_STATES.has(status)) {
        return {
          task_id: latest.taskId,
          status: "success",
          result: structuredClone(latest.payload["result_payload"]) ?? null,
        };
      }
      if (FAILURE_STATES.has(status)) {
        return {
          task_id: latest.taskId,
          status,
          error: text(latest.payload["error_message"]) ?? `Subtask ${status}`,
        };
      }
      await sleep(this.pollIntervalMs, signal);
    }
  }

  private async stop(created: readonly CreatedTask[]): Promise<void> {
    await Promise.allSettled(created.map((item) => this.cancel(item)));
  }

  private async cancel(created: CreatedTask): Promise<void> {
    if (created.cancelRequested) {
      return;
    }
    created.cancelRequested = true;
    try {
      const response = await this.tasks.cancel(
        created.task.taskId,
        randomUUID().replace(/-/g, ""),
        { expectedVersion: created.task.version || undefined },
      );
      const version = isRecord(response) ? response["version"] : undefined;
      if (typeof version === "number" && Number.isInteger(version)) {
        created.task = new SubtaskTask(created.task.taskId, version, created.task.payload);
      }
    } catch (error) {
      // The platform remains authoritative; a failed cancellation is not reported as successful.
      this.logger.debug(`Subtask platform cancellation failed for ${created.task.taskId}`, {
        error: errorText(error),
      });
    }
    if (this.canceller) {
      try {
        await this.canceller(created.task);
      } catch (error) {
        this.logger.debug(`Subtask local cancellation failed for ${created.task.taskId}`, {
          error: errorText(error),
        });
      }
    }
  }
}

function taskList(response: unknown): Record<string, unknown>[] {
  let value: unknown = response;
  if (isRecord(value)) {
    // The backend page is under "data"; "items"/"tasks" remain as legacy fallbacks.
    value = "data" in value ? value["data"] : (value["items"] ?? value["tasks"] ?? []);
  }
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function failure(index: number, status: string, error: string, task?: SubtaskTask): JsonObject {
  return { index, task_id: task?.taskId ?? null, status, error };
}

function waitFlag(item: Record<string, unknown>, root: Record<string, unknown>): boolean {
  const value =
    "wait_for_completion" in item ? item["wait_for_completion"] : root["wait_for_completion"];
  return typeof value === "boolean" ? value : true;
}

function subtaskTimeout(
  item: Record<string, unknown>,
  root: Record<string, unknown>,
  maximumMs: number,
): number {
  const value =
    item["timeout_seconds"] ?? root["timeout_seconds"] ?? Math.min(300, maximumMs / 1000);
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new RangeError("timeout_seconds must be positive");
  }
  if (value * 1000 > maximumMs) {
    throw new RangeError("Subtask timeout exceeds configured maximum");
  }
  return value * 1000;
}

function errorText(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error));
}

function raceAbort<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) {
    return work;
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new ParentAborted(signal.reason));
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
    if (signal.aborted) {
      onAbort();
    }
  });
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new ParentAborted(signal.reason));
    };
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}
