import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";

import { TaiyiAgent, type AgentOptions } from "../agent.js";
import {
  CollaborationPlugin,
  type CollaborationClientType,
  type Payload,
} from "../collaboration/client.js";
import { TaskDispatch, type ResumeRequest } from "../collaboration/models.js";
import {
  AuthenticationError,
  ConfigurationError,
  LicenseExpiredError,
  RequestTimeoutError,
  TransportError,
  redact,
} from "../errors.js";
import type { BrowserSettings } from "../browser/settings.js";
import type { Telemetry } from "../instrumentation.js";
import { NOOP_LOGGER, type Logger } from "../logger.js";
import { RecoveryPolicy } from "../models/constants.js";
import type { RequestDefaultsInput } from "../models/request-defaults.js";
import type { NoticeCreate, NotificationPolicy, TodoCreate } from "../models/principal.js";
import {
  ClientDirectoryClient,
  CollaborationTaskClient,
  PrincipalClient,
  QuotaCreditClient,
} from "../transport/platform.js";
import { ConfigClient, FileClient, MemoryClient, SkillClient } from "../transport/capabilities.js";
import type { UploadedFile } from "../transport/capabilities.js";
import { RestClient } from "../transport/rest.js";
import { ToolCallRecordClient } from "../transport/records.js";
import { SuspendedToolCallClient } from "../transport/suspended.js";
import { FileReportOutbox, type InMemoryReportOutbox, type OutboxLimits } from "../tools/outbox.js";
import { ReportStatus, ToolResultReporter } from "../tools/reporter.js";
import { reconcileOutboxDeadLetters } from "../tools/reconciler.js";
import type { JsonObject, JsonValue } from "../transport/json.js";
import { PermissionPolicy } from "../hooks.js";
import { PermissionGate } from "../security/gate.js";
import { DELIVER_PROMPT_HINT, FileDelivery } from "../plugins/delivery.js";
import { PlatformMcpConnector } from "./platform-mcp.js";
import { SkillManager } from "../skills/manager.js";
import {
  BundledSkillProvider,
  FileSystemSkillProvider,
  PlatformSkillProvider,
} from "../skills/providers.js";
import { SkillRegistry, SkillSupplier } from "../skills/supplier.js";
import { SkillSupplyPolicy } from "../skills/models.js";
import type { SkillProvider } from "../skills/providers.js";
import { SkillSource } from "../skills/constants.js";
import { PermissionSettings, type PermissionSettingsInit } from "../security/permission.js";
import {
  WorkerApprovalHook,
  type ApprovalAudit,
  type DecisionEvaluator,
  DesktopApprovalForwarder,
} from "./approvals.js";
import { WorkerAuth } from "./auth.js";
import { WorkerEvent, WorkerEventKind } from "./events.js";
import {
  Ability,
  WorkerIdentity,
  WorkerRole,
  type WorkerIdentityValidator,
  type WorkerRegistrar,
} from "./identity.js";
import { TaskResultReconciler, TodoDispatchRegistry } from "./reconc.js";
import { AgentSessionTaskHandler, sessionWorkspaceOwner } from "./session-tasks.js";
import { SessionOwnerStore } from "./session-owner-store.js";
import {
  SUBTASK_TASK_KIND,
  SubtaskOrchestrator,
  type SubtaskMcpResolver,
  type SubtaskTask,
} from "./subtasks.js";
import {
  PlatformTaskReporter,
  TaskExecutor,
  type ScheduleStatusReport,
  TaskExecutionState,
  type TaskReporter,
  type WorkerTaskHandler,
} from "./tasks.js";

export const WorkerState = {
  ONLINE: "online",
  BUSY: "busy",
  PAUSED: "paused",
  OFFLINE: "offline",
} as const;
export type WorkerState = (typeof WorkerState)[keyof typeof WorkerState];

type MaybePromise<T> = T | Promise<T>;

export interface WorkerHook {
  onReady?(worker: DigitalWorker): MaybePromise<void>;
  onEvent?(event: WorkerEvent): MaybePromise<void>;
  onTaskStart?(task: TaskDispatch): MaybePromise<void>;
  onTaskFinish?(task: TaskDispatch, state: TaskExecutionState): MaybePromise<void>;
  onTaskWaiting?(taskId: string, waitingCallIds: readonly string[]): MaybePromise<void>;
  onNotification?(delivery: Payload): MaybePromise<void>;
  onError?(stage: string, error: unknown): MaybePromise<void>;
  onStop?(): MaybePromise<void>;
}

export interface DigitalWorkerInit {
  readonly baseUrl: string;
  readonly auth: WorkerAuth;
  readonly workspace: string;
  readonly identity?: WorkerIdentity;
  readonly displayName?: string;
  readonly role?: WorkerRole;
  readonly abilities?: readonly Ability[];
  readonly workerRegistrar?: WorkerRegistrar;
  readonly identityValidator: WorkerIdentityValidator;
  readonly clientId?: string;
  readonly deviceId?: string;
  readonly deviceName?: string;
  readonly stateDir?: string;
  readonly outboxLimits?: Partial<OutboxLimits>;
  readonly concurrency?: number;
  readonly recoveryPolicy?: (typeof RecoveryPolicy)[keyof typeof RecoveryPolicy];
  readonly permissionPolicy?: PermissionPolicy;
  readonly permissionSettings?: PermissionSettingsInit;
  readonly approvalChannel?: "platform" | "local";
  readonly approvalHandler?: DecisionEvaluator;
  readonly approvalAudit?: ApprovalAudit;
  readonly taskHandler?: WorkerTaskHandler;
  readonly taskReporter?: TaskReporter;
  readonly workerHooks?: readonly WorkerHook[];
  readonly connectTimeoutMs?: number;
  readonly drainTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  readonly streamIdleTimeoutMs?: number;
  readonly toolExecutionTimeoutMs?: number;
  readonly credentialHeaders?: Readonly<Record<string, string>>;
  readonly collaboration?: CollaborationPlugin;
  readonly enableBuiltinTools?: boolean;
  readonly allowedShellCommands?: readonly string[];
  readonly shellCommandTimeoutMs?: number;
  readonly enableMediaTools?: boolean;
  readonly enableRequestUserAction?: boolean;
  readonly requestDefaults?: RequestDefaultsInput;
  readonly defaultFlowId?: string;
  /** Registers the `taiyiflow-in-chrome__` tools in every worker agent when enabled. */
  readonly browserSettings?: BrowserSettings;
  /** Receives spans and metrics; `taiyiflow-sdk/otel` adapts this to OpenTelemetry. */
  readonly telemetry?: Telemetry;
  readonly subtaskMcpResolver?: SubtaskMcpResolver;
  readonly subtaskMaxTasks?: number;
  readonly subtaskMaxParallelism?: number;
  readonly subtaskTimeoutMs?: number;
  readonly skills?: WorkerSkillsOptions;
  /** Connects the platform's via-client MCP servers in every worker agent when enabled. */
  readonly mcp?: WorkerMcpOptions;
  readonly authBaseUrl?: string;
  readonly loginPathPatterns?: readonly string[];
  readonly collaborationClientType?: CollaborationClientType;
  readonly principalId?: string;
  readonly fetch?: typeof fetch;
  readonly logger?: Logger;
}

const DEFAULT_CONCURRENCY = 3;
const DEFAULT_QUEUE_CAPACITY = 128;
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_DRAIN_TIMEOUT_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 1_200_000;
const DEFAULT_SHELL_COMMAND_TIMEOUT_MS = 30_000;
const CLOSE_GRACE_MS = 5_000;
const RECENT_NOTIFICATIONS = 50;
const DEVICE_NAME_LIMIT = 64;
const DEFAULT_DEVICE_NAME = "node-worker";
const INSTANCE_ID_FILE = "instance-id";
const READY_TIMEOUT_MESSAGE = "Collaboration connection was not ready before timeout";
const AGENT_SESSION_TASK_KINDS = new Set(["remote_task", "dialogue_subtask", "todo"]);
const DEFAULT_SUBTASK_MAX_TASKS = 16;
const DEFAULT_SUBTASK_MAX_PARALLELISM = 4;
const DEFAULT_SUBTASK_TIMEOUT_MS = 3_600_000;

/** Client skill sources for worker sessions; directories are read, never written, while supplying. */
export interface WorkerMcpOptions {
  readonly requestTimeoutMs?: number;
}

export interface WorkerSkillsOptions {
  readonly workspaceDir?: string;
  readonly userDir?: string;
  readonly compatDir?: string;
  readonly bundledResources?: readonly string[];
  readonly platformEnabled?: boolean;
  readonly toleratePlatformFailure?: boolean;
  readonly defaultNames?: readonly string[];
}

function settleWithin(target: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    target.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      () => {
        clearTimeout(timer);
        resolve();
      },
    );
  });
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

interface Runner {
  readonly controller: AbortController;
  done: Promise<void>;
}

/** Bounded task admission with an explicit pause that survives a reconnect. */
export class WorkerRuntime {
  private readonly concurrency: number;
  private readonly capacity: number;
  private readonly logger: Logger;
  private readonly runners = new Set<Runner>();
  private readonly waiters: (() => void)[] = [];
  private slots: number;
  private running = 0;
  private accepting = false;
  private paused = false;
  private terminated = false;
  private stateValue: WorkerState = WorkerState.OFFLINE;
  private offline: Promise<void> = Promise.resolve();
  private goOffline: (() => void) | undefined;

  constructor(init: { concurrency?: number; queueCapacity?: number; logger?: Logger } = {}) {
    this.concurrency = init.concurrency ?? DEFAULT_CONCURRENCY;
    const queueCapacity = init.queueCapacity ?? DEFAULT_QUEUE_CAPACITY;
    this.capacity = this.concurrency + queueCapacity;
    this.slots = this.concurrency;
    if (!Number.isInteger(this.concurrency) || this.concurrency < 1) {
      throw new RangeError("concurrency must be a positive integer");
    }
    if (!Number.isInteger(queueCapacity) || queueCapacity < 0) {
      throw new RangeError("queue_capacity must be a non-negative integer");
    }
    this.logger = init.logger ?? NOOP_LOGGER;
  }

  get state(): WorkerState {
    return this.stateValue;
  }

  get isPaused(): boolean {
    return this.paused;
  }

  /** Accepted operations, including those still waiting for a slot. */
  get activeTasks(): number {
    return this.runners.size;
  }

  /** Returns undefined when paused, offline or full; the caller then rejects the task. */
  submit(operation: (signal: AbortSignal) => Promise<void>): Runner | undefined {
    if (!this.accepting || this.runners.size >= this.capacity) {
      return undefined;
    }
    const runner: Runner = { controller: new AbortController(), done: Promise.resolve() };
    this.runners.add(runner);
    runner.done = this.run(runner, operation);
    this.refreshState();
    return runner;
  }

  pause(): void {
    if (this.terminated) {
      return;
    }
    this.accepting = false;
    this.paused = true;
    this.refreshState();
  }

  resume(): void {
    if (this.terminated) {
      return;
    }
    this.paused = false;
    this.online();
  }

  online(): void {
    if (this.terminated || this.paused) {
      return;
    }
    if (!this.accepting) {
      this.offline = new Promise<void>((resolve) => {
        this.goOffline = resolve;
      });
    }
    this.accepting = true;
    this.refreshState();
  }

  /** Resolves when the worker goes offline for good. */
  wait(): Promise<void> {
    return this.offline;
  }

  /** Pauses admission and waits up to `timeoutMs` for accepted work to finish. */
  async drain(timeoutMs: number): Promise<boolean> {
    this.pause();
    return this.idle(timeoutMs);
  }

  async close(): Promise<void> {
    this.pause();
    this.terminated = true;
    for (const runner of this.runners) {
      runner.controller.abort();
    }
    if (!(await this.idle(CLOSE_GRACE_MS))) {
      this.logger.warn("Worker tasks did not stop in time after abort", {
        count: this.runners.size,
      });
    }
    this.refreshState();
    this.goOffline?.();
  }

  private async idle(timeoutMs: number): Promise<boolean> {
    if (this.runners.size === 0) {
      return true;
    }
    await settleWithin(Promise.all([...this.runners].map((runner) => runner.done)), timeoutMs);
    return this.runners.size === 0;
  }

  private async run(
    runner: Runner,
    operation: (signal: AbortSignal) => Promise<void>,
  ): Promise<void> {
    try {
      // A finished task hands its slot to the next waiter, so the limit is never exceeded.
      if (this.slots === 0) {
        await new Promise<void>((resolve) => this.waiters.push(resolve));
      } else {
        this.slots -= 1;
      }
      this.running += 1;
      if (!runner.controller.signal.aborted) {
        await operation(runner.controller.signal);
      }
    } catch (error) {
      if (!runner.controller.signal.aborted) {
        this.logger.warn("Worker task failed", { error: redact(error) });
      }
    } finally {
      this.running -= 1;
      this.runners.delete(runner);
      const next = this.waiters.shift();
      if (next === undefined) {
        this.slots += 1;
      } else {
        next();
      }
      this.refreshState();
    }
  }

  private refreshState(): void {
    if (this.terminated) {
      this.stateValue = WorkerState.OFFLINE;
    } else if (this.paused) {
      this.stateValue = WorkerState.PAUSED;
    } else if (!this.accepting || this.runners.size === 0) {
      this.stateValue = WorkerState.ONLINE;
    } else {
      this.stateValue = WorkerState.BUSY;
    }
  }
}

/** The default routing predicate: tasks the agent session handler can execute. */
export function isAgentSessionTask(task: TaskDispatch): boolean {
  return AGENT_SESSION_TASK_KINDS.has(task.taskKind) || task.taskType === "schedule";
}

/** The hostname cut to 64 characters, else a fixed platform-neutral name. */
export function defaultDeviceName(): string {
  try {
    const host = hostname();
    return host.trim() ? host.slice(0, DEVICE_NAME_LIMIT) : DEFAULT_DEVICE_NAME;
  } catch {
    return DEFAULT_DEVICE_NAME;
  }
}

/**
 * Resident digital worker: passive collaboration connection, task admission, reporting,
 * approval audit, recovery reconciliation and observation hooks.
 */
export class DigitalWorker {
  readonly baseUrl: string;
  readonly workspace: string;
  readonly role: WorkerRole;
  readonly abilities: readonly Ability[];
  readonly concurrency: number;
  readonly principals: PrincipalClient;
  readonly memories: MemoryClient;
  readonly files: FileClient;
  readonly clientDirectory: ClientDirectoryClient;
  readonly quotaCredits: QuotaCreditClient;
  private readonly displayName: string;
  private readonly auth: WorkerAuth;
  private readonly workerRegistrar: WorkerRegistrar | undefined;
  private readonly identityValidator: WorkerIdentityValidator;
  private readonly hooks: readonly WorkerHook[];
  private readonly logger: Logger;
  private readonly rest: RestClient;
  private readonly reporter: TaskReporter;
  private readonly executor: TaskExecutor;
  private readonly runtime: WorkerRuntime;
  private readonly sessionHandler: AgentSessionTaskHandler;
  private readonly todoRegistry = new TodoDispatchRegistry();
  private readonly reconciler: TaskResultReconciler;
  private readonly outbox: InMemoryReportOutbox | undefined;
  private readonly customHandler: WorkerTaskHandler | undefined;
  private collaboration: CollaborationPlugin | undefined;
  private readonly credentialHeaders: Readonly<Record<string, string>>;
  private readonly connectTimeoutMs: number;
  private readonly drainTimeoutMs: number;
  private readonly authBaseUrl: string;
  private readonly collaborationClientType: string;
  private readonly configuredPrincipalId: string;
  private readonly agentOptions: Omit<AgentOptions, "baseUrl" | "flowId">;
  private readonly background = new Set<Promise<void>>();
  private resolvedIdentity: WorkerIdentity | undefined;
  private clientId: string | undefined;
  private deviceId: string | undefined;
  private deviceName: string | undefined;
  private instanceId: string | undefined;
  private observedAuthGeneration: number;
  private subtaskQuota: number | undefined;
  private readonly subtaskLimits: {
    readonly maxTasks: number;
    readonly maxParallelism: number;
    readonly timeoutMs: number;
  };
  private readonly skills: WorkerSkillsOptions | undefined;
  private readonly mcp: WorkerMcpOptions | undefined;
  private started = false;
  private closed = false;
  private ready:
    { promise: Promise<void>; resolve: () => void; reject: (error: unknown) => void } | undefined;

  constructor(init: DigitalWorkerInit) {
    if (init.identity === undefined && !init.workerRegistrar) {
      throw new ConfigurationError("identity or worker_registrar is required");
    }
    const displayName = init.displayName ?? init.identity?.displayName ?? "";
    if (init.identity === undefined && !displayName.trim()) {
      throw new ConfigurationError("display_name is required for worker registration");
    }
    if (init.deviceName !== undefined && !init.deviceName.trim()) {
      throw new ConfigurationError("device_name must not be blank when provided");
    }
    if (init.streamIdleTimeoutMs !== undefined && init.streamIdleTimeoutMs < 0) {
      throw new ConfigurationError("stream_idle_timeout_ms must be non-negative");
    }
    if (init.toolExecutionTimeoutMs !== undefined && init.toolExecutionTimeoutMs <= 0) {
      throw new ConfigurationError("tool_execution_timeout_ms must be positive");
    }
    if (init.shellCommandTimeoutMs !== undefined && init.shellCommandTimeoutMs <= 0) {
      throw new ConfigurationError("shell_command_timeout_ms must be positive");
    }

    this.baseUrl = init.baseUrl.replace(/\/+$/, "");
    this.workspace = init.workspace;
    this.role = init.role ?? WorkerRole.COLLABORATION_WORKER;
    this.abilities = init.abilities ?? [];
    this.concurrency = init.concurrency ?? DEFAULT_CONCURRENCY;
    this.displayName = displayName;
    this.auth = init.auth;
    this.workerRegistrar = init.workerRegistrar;
    this.identityValidator = init.identityValidator;
    this.resolvedIdentity = init.identity;
    this.hooks = init.workerHooks ?? [];
    this.logger = init.logger ?? NOOP_LOGGER;
    this.observedAuthGeneration = init.auth.generation;
    this.clientId = init.clientId;
    this.deviceId = init.deviceId;
    this.deviceName = init.deviceName;
    this.connectTimeoutMs = init.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.drainTimeoutMs = init.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
    this.authBaseUrl = init.authBaseUrl?.trim() ?? "";
    this.collaborationClientType = init.collaborationClientType ?? "";
    this.configuredPrincipalId = init.principalId?.trim() ?? "";
    this.skills = init.skills;
    this.mcp = init.mcp;
    this.subtaskLimits = {
      maxTasks: init.subtaskMaxTasks ?? DEFAULT_SUBTASK_MAX_TASKS,
      maxParallelism: init.subtaskMaxParallelism ?? DEFAULT_SUBTASK_MAX_PARALLELISM,
      timeoutMs: init.subtaskTimeoutMs ?? DEFAULT_SUBTASK_TIMEOUT_MS,
    };
    this.collaboration = init.collaboration;
    this.customHandler = init.taskHandler;
    this.outbox = init.stateDir
      ? new FileReportOutbox(init.stateDir, init.outboxLimits, { logger: this.logger })
      : undefined;
    // The tyac- principal credential rides its own header on every worker-owned REST, chat and
    // collaboration request; an explicit caller header with the same name wins.
    this.credentialHeaders = {
      ...init.auth.principalCredentialHeaders(),
      ...(init.credentialHeaders ?? {}),
    };
    const accessToken = (): string => {
      this.observedAuthGeneration = this.auth.generation;
      return this.auth.accessToken();
    };
    const onUnauthorized = this.auth.supportsRefresh
      ? async () => {
          await this.auth.refreshAfterUnauthorized(this.observedAuthGeneration);
        }
      : undefined;
    this.rest = new RestClient(this.baseUrl, {
      accessToken,
      timeoutMs: init.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      credentialHeaders: this.credentialHeaders,
      onUnauthorized,
      loginPathPatterns: init.loginPathPatterns,
      fetch: init.fetch,
    });
    this.principals = new PrincipalClient(this.rest);
    this.memories = new MemoryClient(this.rest);
    this.files = new FileClient(this.rest);
    this.clientDirectory = new ClientDirectoryClient(this.rest);
    this.quotaCredits = new QuotaCreditClient(this.rest);
    // The default reporter shares the worker's REST client, so its calls refresh an expired token once.
    this.reporter = init.taskReporter ?? new PlatformTaskReporter(this.rest);
    if (this.reporter instanceof PlatformTaskReporter) {
      // Cancelled confirmations and schedule reports travel over the collaboration WS. The
      // senders raise while the socket is down, so the report enters the pending path.
      this.reporter.setCancelledStatusSender((taskId, cancelRequestId, expectedVersion) =>
        this.sendCancelledStatus(taskId, cancelRequestId, expectedVersion),
      );
      this.reporter.setScheduleStatusSender((report) => this.sendScheduleStatus(report));
    }
    const approvalHook = new WorkerApprovalHook(
      init.permissionSettings
        ? new PermissionGate(
            init.permissionSettings instanceof PermissionSettings
              ? init.permissionSettings
              : new PermissionSettings(init.permissionSettings),
          )
        : (init.permissionPolicy ?? PermissionPolicy.CONFIRM),
      init.approvalChannel ?? "platform",
      {
        approvalHandler: init.approvalHandler,
        approvalAudit: init.approvalAudit,
        approvalForwarder: new DesktopApprovalForwarder(async () => {
          try {
            return (await new ConfigClient(this.rest).getServiceConfig()).supportSuspend;
          } catch (error) {
            this.logger.warn("Unable to load /api/v1/config", { error: redact(error) });
            return false;
          }
        }, new SuspendedToolCallClient(this.rest)),
      },
    );
    this.agentOptions = {
      accessToken,
      credentialHeaders: this.credentialHeaders,
      onUnauthorized,
      timeoutMs: init.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      streamIdleTimeoutMs: init.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS,
      toolExecutionTimeoutMs: init.toolExecutionTimeoutMs,
      recoveryPolicy: init.recoveryPolicy ?? RecoveryPolicy.AUTO,
      requestDefaults: init.requestDefaults,
      permissionHook: approvalHook,
      workspace: init.workspace,
      outbox: this.outbox,
      enableBuiltinTools: init.enableBuiltinTools,
      allowedShellCommands: init.allowedShellCommands,
      shellCommandTimeoutMs: init.shellCommandTimeoutMs ?? DEFAULT_SHELL_COMMAND_TIMEOUT_MS,
      enableMediaTools: init.enableMediaTools,
      enableRequestUserAction: init.enableRequestUserAction,
      browser: init.browserSettings,
      stateDirectory: init.stateDir,
      logger: this.logger,
      telemetry: init.telemetry,
    };
    this.executor = new TaskExecutor(
      {
        execute: (task, progress, signal) => this.execute(task, progress, signal),
      },
      this.reporter,
      { logger: this.logger, telemetry: init.telemetry },
    );
    this.sessionHandler = new AgentSessionTaskHandler((flowId) => this.createAgent(flowId), {
      onControl: async (task, control, registered) => {
        if (registered) {
          await this.executor.registerControl(task, control);
        } else {
          this.executor.unregisterControl(task, control);
        }
      },
      onTaskWaiting: (taskId, waitingCallIds) =>
        this.notifyHook("onTaskWaiting", taskId, waitingCallIds),
      onAdoptedSuccess: (task, result) => this.adoptedOutcome(task, result),
      onAdoptedFailure: (task, error) => this.adoptedOutcome(task, undefined, error),
      defaultFlowId: init.defaultFlowId,
      boundFlowId: init.defaultFlowId,
      sessionPrincipalId: () => this.sessionPrincipalId(),
      sameOwnerProbe: (task) => this.sameOwnerProbe(task),
      mcpResolver: init.subtaskMcpResolver,
      sessionOwner: sessionWorkspaceOwner,
      sessionOwnerStore: init.stateDir
        ? new SessionOwnerStore(init.stateDir, this.logger)
        : undefined,
      logger: this.logger,
    });
    this.reconciler = new TaskResultReconciler(
      async (taskId) => {
        const record: unknown = await new CollaborationTaskClient(this.rest).get(taskId);
        return (isRecord(record) ? record : {}) as JsonValue;
      },
      (taskId) => this.executor.stateOfTaskId(taskId),
      async (taskId, platformStatus, localState) => {
        await this.notifyError(
          "task-result-reconcile",
          new Error(
            `Platform terminal status ${platformStatus} differs from local ${localState} for task ${taskId} (read-only, no action)`,
          ),
        );
      },
      { dispatchRegistry: this.todoRegistry, logger: this.logger },
    );
    this.runtime = new WorkerRuntime({ concurrency: this.concurrency, logger: this.logger });
  }

  get state(): WorkerState {
    return this.runtime.state;
  }

  /** The main workspace root AGENTS.md, read for every request so an edit applies without a restart. */
  private workspaceInstructions(): string {
    let instructions: string;
    try {
      instructions = readFileSync(path.join(this.workspace, "AGENTS.md"), "utf8").trim();
    } catch {
      return DELIVER_PROMPT_HINT;
    }
    return instructions ? `${instructions}\n\n${DELIVER_PROMPT_HINT}` : DELIVER_PROMPT_HINT;
  }

  private createAgent(flowId: string): TaiyiAgent {
    const skills = this.skillsOptions();
    const agent = new TaiyiAgent({
      ...this.agentOptions,
      clientKind: this.resolveCollaborationClientType(),
      baseUrl: this.baseUrl,
      // An empty id is the handler's "resolve the platform default lazily" request.
      flowId: flowId || undefined,
      ...skills,
    });
    // Task output files (dispatch deliverables): the ledger observes file-writing tool
    // results and the deliver_file tool uploads on demand.
    const delivery = new FileDelivery(
      async (taskFlowId, sessionId, file) => this.uploadArtifact(taskFlowId, sessionId, file),
      this.logger,
    );
    delivery.register(agent.plugins);
    agent.onToolExecution(delivery);
    agent.fileDelivery = delivery;
    agent.extraClientInstructions = () => this.workspaceInstructions();
    if (this.mcp) {
      agent.platformMcp = new PlatformMcpConnector(agent.mcpServers, {
        workspace: this.workspace,
        requestTimeoutMs: this.mcp.requestTimeoutMs,
        logger: this.logger,
      });
    }
    if (this.subtaskQuota === 0) {
      this.logger.info("run_subtask supply disabled by server quota (max_parallelism_subtask=0)");
      return agent;
    }
    new SubtaskOrchestrator(
      agent.rest,
      agent.plugins,
      async (task: SubtaskTask) => this.executeSubtask(task),
      {
        ...this.subtaskLimits,
        maxParallelism:
          this.subtaskQuota === undefined
            ? this.subtaskLimits.maxParallelism
            : Math.min(this.subtaskLimits.maxParallelism, this.subtaskQuota),
        canceller: (task) => this.cancelSubtask(task),
        localClientId: this.clientId,
        localDeviceId: this.deviceId,
        logger: this.logger,
      },
    );
    return agent;
  }

  private skillsOptions(): Pick<
    AgentOptions,
    "skillSupplier" | "defaultSkillNames" | "skillManager"
  > {
    const skills = this.skills;
    if (!skills) {
      return {};
    }
    const workspaceSkills = skills.workspaceDir ?? path.join(this.workspace, ".snz1dp", "skills");
    const providers: SkillProvider[] = [
      new FileSystemSkillProvider(workspaceSkills, SkillSource.WORKSPACE),
    ];
    if (skills.userDir) {
      providers.push(new FileSystemSkillProvider(skills.userDir, SkillSource.USER));
    }
    if (skills.compatDir) {
      providers.push(new FileSystemSkillProvider(skills.compatDir, SkillSource.COMPAT));
    }
    if (skills.bundledResources?.length) {
      providers.push(new BundledSkillProvider(skills.bundledResources));
    }
    const client = new SkillClient(this.rest);
    if (skills.platformEnabled) {
      providers.push(new PlatformSkillProvider(client));
    }
    return {
      skillSupplier: new SkillSupplier(
        new SkillRegistry(providers),
        new SkillSupplyPolicy({
          platformEnabled: skills.platformEnabled,
          toleratePlatformFailure: skills.toleratePlatformFailure,
        }),
      ),
      defaultSkillNames: skills.defaultNames,
      skillManager: new SkillManager(workspaceSkills, skills.userDir, client),
    };
  }

  private async executeSubtask(task: SubtaskTask): Promise<JsonObject> {
    const taskType = task.payload["task_type"];
    const dispatch = TaskDispatch.fromPayload(
      { ...task.payload, task_kind: task.payload["task_kind"] ?? SUBTASK_TASK_KIND },
      typeof taskType === "string" ? taskType : "task.dialogue_subtask.v1",
    );
    const outcome = await this.executor.run(dispatch);
    const result: JsonObject = { task_id: outcome.task_id, status: outcome.status };
    if (outcome.result !== undefined) {
      result["result"] = outcome.result;
    }
    if (outcome.error !== undefined) {
      result["error"] = outcome.error;
    }
    return result;
  }

  private async cancelSubtask(task: SubtaskTask): Promise<void> {
    await this.executor.cancel({
      taskId: task.taskId,
      version: task.version,
      cancelRequestId: randomUUID().replace(/-/g, ""),
    });
  }

  get activeTaskCount(): number {
    return this.runtime.activeTasks;
  }

  get isConnected(): boolean {
    return this.collaboration?.isConnected ?? false;
  }

  /** Principal confirmed by the platform in connection.ready; undefined before. */
  get principalId(): string | undefined {
    return this.collaboration?.principalId;
  }

  /** Unset until registration completes during start(). */
  get identity(): WorkerIdentity | undefined {
    return this.resolvedIdentity;
  }

  get resolvedClientId(): string | undefined {
    return this.clientId;
  }

  get resolvedDeviceId(): string | undefined {
    return this.deviceId;
  }

  get resolvedInstanceId(): string | undefined {
    return this.instanceId;
  }

  /** `max_parallelism_subtask` from `/api/v1/config`; undefined until loaded or when unavailable. */
  get subtaskServerParallelism(): number | undefined {
    return this.subtaskQuota;
  }

  async execute(
    task: TaskDispatch,
    progress: (progress: JsonValue) => Promise<void>,
    signal: AbortSignal,
  ): Promise<JsonValue> {
    if (this.customHandler) {
      return this.customHandler.execute(task, progress, signal);
    }
    if (isAgentSessionTask(task)) {
      return (await this.sessionHandler.execute(task, progress, signal)) as JsonValue;
    }
    throw new ConfigurationError(`No worker task handler is configured for ${task.taskKind}`);
  }

  async start(): Promise<void> {
    if (this.closed || this.started) {
      throw new ConfigurationError("Digital worker can only be started once");
    }
    this.started = true;
    try {
      // A human account must not self-report assistant/agentbot: refuse before any I/O.
      const clientType = this.resolveCollaborationClientType();
      await this.auth.authenticate(this.baseUrl, this.authBaseUrl || undefined);
      if (this.resolvedIdentity === undefined) {
        this.resolvedIdentity = (
          await this.workerRegistrar?.register({
            displayName: this.displayName,
            role: this.role,
            abilities: this.abilities,
          })
        )?.identity;
        if (this.resolvedIdentity === undefined) {
          throw new ConfigurationError("Worker registrar returned no identity");
        }
      }
      await this.identityValidator.validate(this.resolvedIdentity, this.role, this.abilities);
      if (this.role === WorkerRole.PRIMARY_CLI) {
        this.instanceId = loadOrCreateInstanceId(this.workspace);
      }
      this.clientId = this.clientId || randomUUID();
      this.deviceId = this.deviceId || this.auth.deviceId;
      if (this.reporter instanceof PlatformTaskReporter) {
        this.reporter.setCancelledFeedbackIdentity(this.clientId, this.deviceId ?? "");
      }
      await this.loadSubtaskQuota();
      let resolveReady!: () => void;
      let rejectReady!: (error: unknown) => void;
      const readyPromise = new Promise<void>((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
      });
      this.ready = { promise: readyPromise, resolve: resolveReady, reject: rejectReady };
      const collaboration = (this.collaboration ??= new CollaborationPlugin(this.baseUrl, {
        accessToken: this.agentOptions.accessToken,
        role: this.role,
        clientId: this.clientId,
        deviceId: this.deviceId ?? "",
        instanceId: this.instanceId ?? "",
        deviceName: this.resolveDeviceName(),
        credentialHeaders: this.credentialHeaders,
        connectTimeoutMs: this.connectTimeoutMs,
        clientType,
        onUnauthorized: this.auth.supportsRefresh
          ? async () => {
              await this.auth.refreshAfterUnauthorized(this.observedAuthGeneration);
            }
          : undefined,
        logger: this.logger,
      }));
      collaboration
        .onTaskDispatch((task) => this.dispatch(task))
        .onTaskSnapshot((snapshot) => {
          this.taskSnapshot(snapshot);
        })
        .onTaskCancel(async (cancel) => {
          await this.executor.cancel({
            taskId: cancel.taskId,
            version: cancel.version,
            cancelRequestId: cancel.cancelRequestId,
          });
        })
        .onScheduleCancel(async (cancel) => {
          await this.executor.scheduleCancel({
            runRecordId: cancel.runRecordId,
            cancelRequestId: cancel.cancelRequestId,
          });
        })
        .onResumeRequested((request) => this.resumeAgentLoop(request))
        .onConnectionReady(() => this.connectionReady())
        .onConnectionLost(() => this.emitEvent(WorkerEventKind.CONNECTION, "disconnected"))
        .onConnectionError((error) =>
          this.emitEvent(WorkerEventKind.CONNECTION, "refused", {
            error: errorName(error),
            message: redact(error),
          }),
        )
        .onKicked((reason) => this.kicked(reason))
        .onNotification((delivery) => this.onNotification(delivery));
      await collaboration.start();
      const connected = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), this.connectTimeoutMs);
        readyPromise.then(
          () => {
            clearTimeout(timer);
            resolve(true);
          },
          () => {
            clearTimeout(timer);
            resolve(false);
          },
        );
      });
      if (!connected) {
        const summary = collaboration.lastConnectionError;
        throw new RequestTimeoutError(
          summary === undefined
            ? READY_TIMEOUT_MESSAGE
            : `${READY_TIMEOUT_MESSAGE} (last connection error: ${summary}; check worker credentials)`,
        );
      }
      await this.notifyHook("onReady", this);
    } catch (error) {
      await this.notifyError("start", error);
      await this.close();
      throw error;
    }
  }

  async pause(): Promise<void> {
    this.runtime.pause();
    await this.executor.pauseAll();
  }

  async resume(): Promise<void> {
    await this.executor.resumeAll();
    this.runtime.resume();
  }

  async drain(timeoutMs: number): Promise<boolean> {
    return this.runtime.drain(timeoutMs);
  }

  async wait(): Promise<void> {
    await this.runtime.wait();
  }

  /** Operational snapshot for local health probes; carries no credentials. */
  healthStatus(): JsonObject {
    const status = this.closed ? "stopping" : this.isConnected ? "ok" : "degraded";
    return {
      status,
      state: this.state,
      connected: this.isConnected,
      active_tasks: this.activeTaskCount,
      outbox_pending: this.outbox?.listAll().length ?? 0,
      last_heartbeat_at: this.collaboration?.lastHeartbeatAt ?? null,
    };
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    // Admission stops first: a task offered while the detach is still running is refused.
    this.runtime.pause();
    this.ready?.reject(new ConfigurationError("Digital worker is closed"));
    this.ready = undefined;
    try {
      // Local-only detach: stopping this instance must not cancel platform tasks, and frozen
      // runs never finish on their own. They stay RUNNING server-side and are re-adopted.
      await this.executor.detachAll();
      if (!(await this.runtime.drain(this.drainTimeoutMs))) {
        await this.notifyError("drain", new RequestTimeoutError("Worker drain timed out"));
      }
      await this.collaboration?.close();
    } finally {
      await Promise.allSettled([...this.background]);
      await this.runtime.close();
      await this.sessionHandler.close();
      const closer = (this.reporter as { close?: () => MaybePromise<void> }).close;
      if (closer !== undefined) {
        await closer.call(this.reporter);
      }
      this.rest.close();
      await this.auth.close();
      await this.notifyHook("onStop");
    }
  }

  taskState(task: TaskDispatch): TaskExecutionState | undefined {
    return this.executor.stateOf(task);
  }

  /** Dispatches a todo to another principal; the platform executes it. */
  async dispatchTodo(request: TodoCreate): Promise<unknown> {
    this.requireAccountCredential();
    const task = await this.principals.createTodo(request);
    const taskId = isRecord(task) ? task["id"] : undefined;
    if (typeof taskId === "string") {
      this.todoRegistry.register(taskId);
    }
    return task;
  }

  /** Last observed platform terminal status of a todo dispatched here. */
  dispatchedTodoStatus(taskId: string): string | undefined {
    return this.todoRegistry.status(taskId);
  }

  /** Sends a notice to another principal; a notice has no task lifecycle. */
  async sendNotice(request: NoticeCreate): Promise<unknown> {
    this.requireAccountCredential();
    return this.principals.createNotice(request);
  }

  async notificationPolicy(principalId: string): Promise<unknown> {
    this.requireAccountCredential();
    return this.principals.getNotificationPolicy(principalId);
  }

  async updateNotificationPolicy(
    principalId: string,
    policy: NotificationPolicy,
  ): Promise<unknown> {
    this.requireAccountCredential();
    return this.principals.updateNotificationPolicy(principalId, policy);
  }

  async uploadArtifact(flowId: string, sessionId: string, file: string): Promise<UploadedFile> {
    return this.files.upload(flowId, sessionId, file);
  }

  private requireAccountCredential(): void {
    if (this.auth.principalCredential !== undefined) {
      throw new ConfigurationError(
        "Principal-credential (tyac-) auth cannot call /agents/client/principals/*: the path is outside the backend principal-credential REST whitelist. Use an account credential (api_key/jwt/persistent_token) for todo dispatch, notice sending and notification-policy.",
      );
    }
  }

  private async dispatch(task: TaskDispatch): Promise<boolean> {
    if (task.taskType === "primary") {
      return this.runtime.submit((signal) => this.runPrimary(task, signal)) !== undefined;
    }
    const reservation = this.executor.prepare(task);
    if (!reservation.accepted) {
      return false;
    }
    if (!this.runtime.submit(() => this.runReserved(task, reservation))) {
      this.executor.reject(reservation);
      return false;
    }
    return true;
  }

  private async runPrimary(task: TaskDispatch, signal: AbortSignal): Promise<void> {
    await this.notifyHook("onTaskStart", task);
    await this.emitTaskEvent("started", task);
    let state: TaskExecutionState = TaskExecutionState.SUCCESS;
    try {
      await this.execute(task, async () => undefined, signal);
    } catch (error) {
      state = TaskExecutionState.FAILED;
      await this.notifyError("task", error);
    }
    await this.notifyHook("onTaskFinish", task, state);
    await this.emitTaskEvent("finished", task, state);
  }

  private async runReserved(
    task: TaskDispatch,
    reservation: Parameters<TaskExecutor["execute"]>[0],
  ): Promise<void> {
    await this.notifyHook("onTaskStart", task);
    await this.emitTaskEvent("started", task);
    let state: TaskExecutionState = TaskExecutionState.FAILED;
    try {
      state = await this.executor.execute(reservation);
    } catch (error) {
      await this.notifyError("task", error);
    }
    await this.notifyHook("onTaskFinish", task, state);
    await this.emitTaskEvent("finished", task, state);
  }

  private async emitTaskEvent(
    action: string,
    task: TaskDispatch,
    state?: TaskExecutionState,
  ): Promise<void> {
    const detail: Record<string, unknown> = { task_id: task.taskId, task_kind: task.taskKind };
    if (state !== undefined) {
      detail["state"] = state;
    }
    await this.emitEvent(WorkerEventKind.TASK, action, detail);
  }

  private async sendCancelledStatus(
    taskId: string,
    cancelRequestId: string,
    expectedVersion: number | undefined,
  ): Promise<void> {
    const payload: Payload = cancelRequestId ? { cancel_request_id: cancelRequestId } : {};
    await this.requireCollaboration("cancelled confirmation").sendTaskStatus(
      taskId,
      "cancelled",
      expectedVersion,
      payload,
    );
  }

  private async sendScheduleStatus(report: ScheduleStatusReport): Promise<void> {
    const collaboration = this.requireCollaboration(`schedule report ${report.status}`);
    let sent: boolean;
    if (report.status === "success") {
      sent = await collaboration.sendScheduleResult(
        report.scheduleId,
        report.runRecordId,
        report.result,
      );
    } else if (report.status === "failed") {
      sent = await collaboration.sendScheduleError(
        report.scheduleId,
        report.runRecordId,
        report.error || "Task execution failed",
      );
    } else if (["running", "timeout", "cancelled"].includes(report.status)) {
      sent = await collaboration.sendScheduleStatus(
        report.scheduleId,
        report.runRecordId,
        report.status,
        { durationMs: report.durationMs, cancelRequestId: report.cancelRequestId },
      );
    } else {
      throw new ConfigurationError(`Unsupported schedule report status ${report.status}`);
    }
    if (!sent) {
      throw new TransportError(
        `Collaboration WS unavailable; schedule report ${report.status} pending`,
      );
    }
  }

  private requireCollaboration(pending: string): CollaborationPlugin {
    if (this.collaboration === undefined) {
      throw new TransportError(`Collaboration plugin not started; ${pending} pending`);
    }
    return this.collaboration;
  }

  private async resumeAgentLoop(request: ResumeRequest): Promise<void> {
    const collaboration = this.collaboration;
    if (collaboration === undefined) {
      return;
    }
    const ack = (result: string): Promise<void> =>
      collaboration
        .sendResumeNotificationAck(
          request.notificationId,
          request.checkpointId,
          request.checkpointVersion,
          result,
        )
        .then(() => undefined);
    if (this.runtime.state === WorkerState.PAUSED || this.runtime.state === WorkerState.OFFLINE) {
      await ack("ignored_stopped");
      return;
    }
    // Failures propagate to the plugin so its dedup claim is released for the platform's redelivery.
    await this.sessionHandler.resumeAgentLoop(request, ack);
  }

  private async adoptedOutcome(
    task: TaskDispatch,
    result?: JsonObject,
    error?: string,
  ): Promise<void> {
    // An adopted task reports through the same executor path; it is never re-executed.
    await this.executor.completeAdopted(task, result ?? null, error);
    const state = this.executor.stateOf(task);
    if (state !== undefined) {
      await this.notifyHook("onTaskFinish", task, state);
      await this.emitTaskEvent("finished", task, state);
    }
  }

  private taskSnapshot(snapshot: Payload): void {
    this.executor.reconcile(snapshot);
    // A platform-RUNNING agent-session task may be frozen with suspensions from before a
    // restart. Probe read-only and adopt the session; nothing is replayed.
    if (snapshot["status"] !== "running") {
      return;
    }
    const task = TaskDispatch.fromPayload(snapshot, "task");
    if (!isAgentSessionTask(task)) {
      return;
    }
    this.track(this.sessionHandler.adoptWaitingTask(task));
  }

  private track(operation: Promise<void>): void {
    const pending = operation.then(
      () => undefined,
      () => undefined,
    );
    this.background.add(pending);
    void pending.then(() => this.background.delete(pending));
  }

  private resolveDeviceName(): string {
    return this.deviceName || defaultDeviceName();
  }

  private async connectionReady(): Promise<void> {
    try {
      if (this.outbox) {
        const outcomes = await new ToolResultReporter(this.rest, { outbox: this.outbox }).flush();
        const reconciled = await reconcileOutboxDeadLetters(
          this.outbox,
          new ToolCallRecordClient(this.rest),
          new SuspendedToolCallClient(this.rest),
          { logger: this.logger },
        );
        await this.emitEvent(WorkerEventKind.OUTBOX, "flushed", {
          reported: outcomes.filter((outcome) => outcome.status === ReportStatus.REPORTED).length,
          pending: outcomes.filter((outcome) => outcome.status === ReportStatus.PENDING).length,
          dead_letter: outcomes.filter((outcome) => outcome.status === ReportStatus.DEAD_LETTER)
            .length,
          reconciled,
        });
      } else {
        await this.sessionHandler.flushToolReports();
      }
      await this.executor.flushUnknownReports();
      await this.sessionHandler.flushResumeReports(this.outbox);
    } catch (error) {
      await this.notifyError("report-outbox", error);
      await this.emitEvent(WorkerEventKind.OUTBOX, "flush_failed", {
        error: errorName(error),
        message: redact(error),
      });
    }
    await this.sessionHandler.recoverDisconnectedSessions();
    if (!this.closed) {
      this.runtime.online();
    }
    await this.emitEvent(WorkerEventKind.CONNECTION, "connected");
    this.ready?.resolve();
    // Deliveries missed while offline arrive through the recent-notification request.
    try {
      await this.collaboration?.fetchRecentNotifications(RECENT_NOTIFICATIONS);
    } catch (error) {
      this.logger.warn("Failed to request recent notifications after ready", {
        error: redact(error),
      });
    }
  }

  private async kicked(reason: string): Promise<void> {
    await this.emitEvent(WorkerEventKind.CONNECTION, "kicked", { reason: redact(reason) });
    if (this.auth.principalCredential !== undefined && reason.includes("凭证")) {
      // The credential is static: an operator must replace the secret and restart.
      await this.notifyError(
        "credential",
        new AuthenticationError(
          "Principal credential is no longer valid; replace the credential secret and restart the worker",
        ),
      );
    }
    await this.runtime.close();
  }

  private async onNotification(delivery: Payload): Promise<void> {
    for (const hook of this.hooks) {
      try {
        await hook.onNotification?.(delivery);
      } catch (error) {
        this.logger.warn("WorkerHook.onNotification failed", { error: redact(error) });
        await this.notifyError("notification", error, hook);
      }
    }
    if (delivery["intent"] !== "task_result") {
      return;
    }
    // The lookup is a REST call, so it stays off the collaboration read loop.
    this.track(this.reconciler.onDelivery(delivery));
  }

  private resolveCollaborationClientType(): CollaborationClientType {
    const hasPrincipalCredential = this.auth.principalCredential !== undefined;
    const humanAccount = this.auth.humanAccount && !hasPrincipalCredential;
    const defaultType: CollaborationClientType = hasPrincipalCredential
      ? "assistant"
      : humanAccount
        ? "text"
        : "agentbot";
    const configured = this.collaborationClientType;
    if (!configured) {
      return defaultType;
    }
    if (humanAccount && (configured === "assistant" || configured === "agentbot")) {
      throw new ConfigurationError(
        `persistent_token auth is a human account and cannot self-report ${configured}; use a tyac- principal credential for assistant/agentbot principals`,
      );
    }
    return configured as CollaborationClientType;
  }

  private sessionPrincipalId(): string | undefined {
    if (this.configuredPrincipalId) {
      return this.configuredPrincipalId;
    }
    if (this.auth.principalCredential === undefined && this.auth.humanAccount) {
      return undefined;
    }
    return this.principalId;
  }

  /** Read-only proof that a todo's source principal belongs to this account; any failure answers undefined. */
  private async sameOwnerProbe(task: TaskDispatch): Promise<boolean | undefined> {
    const actor = task.sourcePrincipalId.trim();
    try {
      const client = new CollaborationTaskClient(this.rest);
      const record = await client.get(task.taskId);
      if (!isRecord(record)) {
        return undefined;
      }
      const owner = record["owner_user_id"];
      if (
        typeof owner !== "string" ||
        !owner.trim() ||
        record["source_principal_id"] !== actor ||
        record["source_principal_type"] !== "agent"
      ) {
        return undefined;
      }
      const tasks = await client.list({ filters: { limit: 100 } });
      const items = isRecord(tasks) ? tasks["data"] : undefined;
      for (const other of Array.isArray(items) ? items : []) {
        if (
          isRecord(other) &&
          other["principal_id"] === actor &&
          other["owner_user_id"] === owner
        ) {
          return true;
        }
      }
    } catch (error) {
      this.logger.debug(
        `Same-owner probe failed for task ${task.taskId}; actor_principal_id not forwarded`,
        { error: redact(error) },
      );
    }
    return undefined;
  }

  private async loadSubtaskQuota(): Promise<void> {
    let config: Awaited<ReturnType<ConfigClient["getServiceConfig"]>>;
    try {
      config = await new ConfigClient(this.rest).getServiceConfig();
    } catch (error) {
      this.logger.warn("Failed to load /config quotas; keeping local subtask limits", {
        error: redact(error),
      });
      return;
    }
    this.subtaskQuota = config.maxParallelismSubtask;
    if (config.license?.expired) {
      // Pre-warning only: /config.license is display-grade and startup is not blocked.
      await this.notifyError(
        "license",
        new LicenseExpiredError(
          "平台授权已到期或尚未生效（/config.license.expired），对话与任务执行将被拒绝，请联系厂商核对授权",
        ),
      );
    }
  }

  private async notifyHook(
    method: "onReady" | "onTaskStart" | "onTaskFinish" | "onTaskWaiting" | "onStop",
    ...args: unknown[]
  ): Promise<void> {
    for (const hook of this.hooks) {
      try {
        await (hook[method] as ((...values: unknown[]) => MaybePromise<void>) | undefined)?.(
          ...args,
        );
      } catch (error) {
        await this.notifyError("hook", error);
      }
    }
  }

  private async notifyError(stage: string, error: unknown, exclude?: WorkerHook): Promise<void> {
    for (const hook of this.hooks) {
      if (hook === exclude) {
        continue;
      }
      try {
        await hook.onError?.(stage, error);
      } catch {
        this.logger.warn("Worker error hook failed", { stage });
      }
    }
    await this.emitEvent(WorkerEventKind.ERROR, stage, {
      error: errorName(error),
      message: redact(error),
    });
  }

  private async emitEvent(
    kind: (typeof WorkerEventKind)[keyof typeof WorkerEventKind],
    action: string,
    detail: Record<string, unknown> = {},
  ): Promise<void> {
    if (this.hooks.length === 0) {
      return;
    }
    const event = new WorkerEvent({ kind, action, detail });
    for (const hook of this.hooks) {
      try {
        await hook.onEvent?.(event);
      } catch {
        this.logger.warn("Worker event hook failed", { action });
      }
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function loadOrCreateInstanceId(workspace: string): string {
  mkdirSync(workspace, { recursive: true });
  const file = path.join(workspace, INSTANCE_ID_FILE);
  try {
    const value = readFileSync(file, "utf8").trim();
    if (value) {
      return value;
    }
  } catch (error) {
    if (!isMissing(error)) {
      throw error;
    }
  }
  const value = randomUUID();
  const temporary = path.join(workspace, `.${INSTANCE_ID_FILE}.${randomUUID().slice(0, 8)}.tmp`);
  writeFileSync(temporary, `${value}\n`, "utf8");
  renameSync(temporary, file);
  return value;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}
