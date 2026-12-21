import { createHash, randomUUID } from "node:crypto";
import {
  ApiError,
  ConfigurationError,
  ProtocolError,
  SessionConflictError,
  StreamConnectionError,
  ToolExecutionError,
  redact,
} from "./errors.js";
import {
  PermissionPolicy,
  type PermissionHook,
  type PermissionPolicy as PermissionPolicyValue,
  type SessionHook,
  type StreamHook,
  type ToolExecutionHook,
} from "./hooks.js";
import { ToolCall } from "./models/tool.js";
import { applyEnvironmentHint, CLIENT_KINDS, type ClientKind } from "./environment-hint.js";
import { mergeClientInstructions } from "./instructions.js";
import { registerBuiltinPlugins } from "./plugins/builtin.js";
import { SkillManager } from "./skills/manager.js";
import { SkillQuery, SkillSelection, validateSkillPackagePayloads } from "./skills/models.js";
import type { SkillSupplier } from "./skills/supplier.js";
import { SkillTools } from "./skills/tools.js";
import { PluginManager, type ToolExecutionContext, type ToolHandler } from "./plugins/manager.js";
import { BrowserSettings, type BrowserSettingsInput } from "./browser/settings.js";
import { type BrowserRuntime, registerBrowserTools } from "./browser/runtime.js";
import { RequestUserActionPlugin, type UserInteractionHandler } from "./plugins/interaction.js";
import { MediaUnderstandingPlugin } from "./plugins/media.js";
import { CodeModePlugin } from "./plugins/code-mode.js";
import {
  appendCodeModeInstructions,
  buildCodeModeInstructions,
  CodeModeToolClient,
  codeModeAvailableTools,
  codeModeToolDefinitions,
  filterCodeModeDirectTools,
  resolveCodeModeEnabled,
  runCodeToolDefinition,
  RUN_CODE_TOOL_NAME,
  stringList,
  type CodeModeServerTool,
} from "./tools/code-mode.js";
import { PermissionGate } from "./security/gate.js";
import type { FileDelivery } from "./plugins/delivery.js";
import type { PlatformMcpConnector } from "./worker/platform-mcp.js";
import { PermissionSettings, type PermissionSettingsInit } from "./security/permission.js";
import { RestClient, type UnauthorizedHandler } from "./transport/rest.js";
import { ExecutionController } from "./transport/execution.js";
import { StreamProtocolResolver } from "./transport/protocol.js";
import {
  ConfigClient,
  FileClient,
  FlowMetadataClient,
  MemoryClient,
  ModelsClient,
  SessionClient,
  SessionGroupClient,
  SkillClient,
} from "./transport/capabilities.js";
import {
  AgentAppClient,
  AgentPluginClient,
  ClientDirectoryClient,
  CollaborationTaskClient,
  IntentionClient,
  McpServerClient,
  NotificationClient,
  PlatformProbeClient,
  QuotaCreditClient,
  ScheduleClient,
} from "./transport/platform.js";
import { SseStreamClient } from "./transport/sse.js";
import { SuspendedToolCallClient } from "./transport/suspended.js";
import { ToolCallRecordClient } from "./transport/records.js";
import { WebSocketStreamClient } from "./transport/websocket.js";
import {
  AgentSession,
  SessionManager,
  type CreateSessionOptions,
  type SessionStream,
} from "./session.js";
import { StreamIdleWatchdog } from "./watchdog.js";
import { ToolDispatcher } from "./tools/dispatch.js";
import { CheckpointToolResultsAdapter } from "./tools/checkpoint.js";
import {
  FileReportOutbox,
  InMemoryReportOutbox,
  OutboxStatus,
  OutboxType,
} from "./tools/outbox.js";
import { reconcileOutboxDeadLetters } from "./tools/reconciler.js";
import { ReportStatus, ToolResultReporter } from "./tools/reporter.js";
import {
  CLIENT_TYPES,
  RecoveryPolicy,
  type ClientType,
  type RecoveryPolicy as RecoveryPolicyValue,
  type StreamProtocol as StreamProtocolValue,
} from "./models/constants.js";
import { type ChatRequest } from "./models/chat-request.js";
import { StreamProtocol } from "./models/constants.js";
import { FlowMetadata } from "./models/flow-metadata.js";
import type { StreamEvent } from "./models/stream-event.js";
import { mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { endSpan, type Telemetry, type TelemetryAttributes } from "./instrumentation.js";
import { NOOP_LOGGER, type Logger } from "./logger.js";
import { ServiceConfig } from "./models/service-config.js";
import {
  resolveRequestDefaults,
  type RequestDefaults,
  type RequestDefaultsInput,
} from "./models/request-defaults.js";

export interface AgentOptions {
  readonly baseUrl: string;
  readonly flowId?: string;
  readonly apiKey?: string;
  readonly accessToken?: () => string | Promise<string>;
  readonly credentialHeaders?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly connectTimeoutMs?: number;
  readonly eventQueueSize?: number;
  readonly maxSessions?: number;
  readonly maxSessionConcurrency?: number;
  readonly streamProtocol?: StreamProtocolValue;
  readonly recoveryPolicy?: RecoveryPolicyValue;
  readonly recoveryMaxAttempts?: number;
  readonly recoveryMinBackoffMs?: number;
  readonly recoveryMaxBackoffMs?: number;
  readonly autoRestartOnExecutionLoss?: boolean;
  readonly resumeEstablishTimeoutMs?: number;
  readonly streamIdleTimeoutMs?: number;
  readonly toolExecutionTimeoutMs?: number;
  readonly permissionPolicy?: PermissionPolicyValue;
  readonly permissionTimeoutMs?: number;
  readonly clientId?: string;
  readonly deviceId?: string;
  readonly clientType?: ClientType;
  /** Collaboration client kind reported in the environment hint; a worker passes its resolved type. */
  readonly clientKind?: ClientKind;
  readonly requestDefaults?: RequestDefaultsInput;
  /** Customizes every new-start request; attach/resume never invoke it. */
  readonly flowAdapter?: (request: ChatRequest) => ChatRequest | undefined;
  readonly streamHooks?: readonly StreamHook[];
  readonly toolHooks?: readonly ToolExecutionHook[];
  readonly permissionHooks?: readonly PermissionHook[];
  /** Replaces the default permission gate; the policy then applies only to the tool catalog. */
  readonly permissionHook?: PermissionHook;
  /** Additional rules for the default gate; its policy defaults to `permissionPolicy`. */
  readonly permissionSettings?: PermissionSettings | PermissionSettingsInit;
  /** Root directory for the builtin Shell, File and Search tools; defaults to the working directory. */
  readonly workspace?: string;
  /** Registers the builtin Shell, File and Search plugins. */
  readonly enableBuiltinTools?: boolean;
  /** Registers the document, image, audio and video understanding tools; defaults to `enableBuiltinTools`. */
  readonly enableMediaTools?: boolean;
  /** Enables `ask_user` and `stdinPrompt` by answering structured questions to the user. */
  readonly userInteractionHandler?: UserInteractionHandler;
  /** Registers `request_user_action`, which suspends the run until the user acts; off by default. */
  readonly enableRequestUserAction?: boolean;
  /**
   * Enables code mode for agent requests: the model then orchestrates the tools through
   * `run_code` scripts instead of calling them directly. Defaults to `false`; a session
   * overrides it with `codeModeOverride`.
   */
  readonly codeModeEnabled?: boolean;
  /**
   * Registers the `taiyiflow-in-chrome__` Chromium tools; absent or `disabled` registers none.
   * The tools need the optional peer dependency `playwright-core` when first used.
   */
  readonly browser?: BrowserSettingsInput;
  /** Supplies client skill packages for every new-start request when given with `skillManager`. */
  readonly skillSupplier?: SkillSupplier;
  /** Skill names whose full body is supplied even when the request does not name them. */
  readonly defaultSkillNames?: readonly string[];
  /** Lets the builtin skill tools create, upload and delete skills. */
  readonly skillManager?: SkillManager;
  /** Shell commands the builtin Shell plugin may run in addition to its own defaults. */
  readonly allowedShellCommands?: readonly string[];
  readonly shellCommandTimeoutMs?: number;
  readonly sessionHooks?: readonly SessionHook[];
  /** Directory holding the persistent report outbox; results then survive a restart. */
  readonly stateDirectory?: string;
  /** Replaces the default report outbox; mutually exclusive with `stateDirectory`. */
  readonly outbox?: InMemoryReportOutbox;
  readonly onUnauthorized?: UnauthorizedHandler;
  readonly logger?: Logger;
  /** Receives spans and metrics; `taiyiflow-sdk/otel` adapts this to OpenTelemetry. */
  readonly telemetry?: Telemetry;
}

export const AGENT_DEFAULTS = {
  timeoutMs: 30_000,
  connectTimeoutMs: 10_000,
  eventQueueSize: 256,
  maxSessions: 100,
  streamProtocol: StreamProtocol.AUTO,
  recoveryPolicy: RecoveryPolicy.MANUAL,
  recoveryMaxAttempts: 2,
  recoveryMinBackoffMs: 500,
  recoveryMaxBackoffMs: 5_000,
  autoRestartOnExecutionLoss: true,
  resumeEstablishTimeoutMs: 60_000,
  streamIdleTimeoutMs: 1_200_000,
  permissionPolicy: PermissionPolicy.CONFIRM,
  permissionTimeoutMs: 300_000,
  clientType: "device",
  enableBuiltinTools: true,
  shellCommandTimeoutMs: 30_000,
} as const satisfies Partial<AgentOptions>;

export type ResolvedAgentOptions = Omit<
  AgentOptions,
  keyof typeof AGENT_DEFAULTS | "baseUrl" | "flowId" | "requestDefaults" | "browser"
> & {
  readonly baseUrl: string;
  readonly flowId: string | undefined;
  readonly requestDefaults: RequestDefaults;
  readonly browser: BrowserSettings | undefined;
  /** Absolute workspace root, with `~` expanded. */
  readonly workspace: string;
} & {
  readonly [K in keyof typeof AGENT_DEFAULTS]: NonNullable<AgentOptions[K]>;
} & {
  readonly logger: Logger;
};

/** Validates the configuration and fills defaults; throws `ConfigurationError` on the first problem. */
export function resolveAgentOptions(options: AgentOptions): ResolvedAgentOptions {
  const baseUrl = options.baseUrl?.trim().replace(/\/+$/, "");
  if (!baseUrl) {
    throw new ConfigurationError("baseUrl must not be blank");
  }
  let protocol: string;
  try {
    protocol = new URL(baseUrl).protocol;
  } catch {
    throw new ConfigurationError("baseUrl must be an absolute http(s) URL");
  }
  if (protocol !== "http:" && protocol !== "https:") {
    throw new ConfigurationError("baseUrl must be an absolute http(s) URL");
  }
  const flowId = options.flowId?.trim() || undefined;
  if (options.flowId !== undefined && !flowId) {
    throw new ConfigurationError("flowId must not be blank");
  }
  const clientType = options.clientType ?? AGENT_DEFAULTS.clientType;
  if (!(CLIENT_TYPES as readonly string[]).includes(clientType)) {
    throw new ConfigurationError("Unsupported clientType");
  }
  const clientKind = options.clientKind;
  if (clientKind !== undefined && !(CLIENT_KINDS as readonly string[]).includes(clientKind)) {
    throw new ConfigurationError("Unsupported clientKind");
  }
  const maxSessions = options.maxSessions ?? AGENT_DEFAULTS.maxSessions;
  if (maxSessions <= 0) {
    throw new ConfigurationError("maxSessions must be positive");
  }
  if (options.maxSessionConcurrency !== undefined && options.maxSessionConcurrency < 0) {
    throw new ConfigurationError("maxSessionConcurrency must be >= 0");
  }
  const eventQueueSize = options.eventQueueSize ?? AGENT_DEFAULTS.eventQueueSize;
  if (eventQueueSize <= 0) {
    throw new ConfigurationError("eventQueueSize must be positive");
  }
  const recoveryMaxAttempts = options.recoveryMaxAttempts ?? AGENT_DEFAULTS.recoveryMaxAttempts;
  if (recoveryMaxAttempts <= 0) {
    throw new ConfigurationError("recoveryMaxAttempts must be positive");
  }
  const recoveryMinBackoffMs = options.recoveryMinBackoffMs ?? AGENT_DEFAULTS.recoveryMinBackoffMs;
  const recoveryMaxBackoffMs = options.recoveryMaxBackoffMs ?? AGENT_DEFAULTS.recoveryMaxBackoffMs;
  if (recoveryMinBackoffMs < 0 || recoveryMaxBackoffMs < recoveryMinBackoffMs) {
    throw new ConfigurationError("Recovery backoff bounds are invalid");
  }
  const streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? AGENT_DEFAULTS.streamIdleTimeoutMs;
  if (streamIdleTimeoutMs < 0) {
    throw new ConfigurationError("streamIdleTimeoutMs must be non-negative (0 disables)");
  }
  const resumeEstablishTimeoutMs =
    options.resumeEstablishTimeoutMs ?? AGENT_DEFAULTS.resumeEstablishTimeoutMs;
  if (resumeEstablishTimeoutMs < 0) {
    throw new ConfigurationError("resumeEstablishTimeoutMs must be non-negative (0 disables)");
  }
  if (options.toolExecutionTimeoutMs !== undefined && options.toolExecutionTimeoutMs <= 0) {
    throw new ConfigurationError("toolExecutionTimeoutMs must be positive");
  }
  const shellCommandTimeoutMs =
    options.shellCommandTimeoutMs ?? AGENT_DEFAULTS.shellCommandTimeoutMs;
  if (shellCommandTimeoutMs <= 0) {
    throw new ConfigurationError("shellCommandTimeoutMs must be positive");
  }
  if (options.stateDirectory !== undefined && !options.stateDirectory.trim()) {
    throw new ConfigurationError("stateDirectory must not be blank");
  }
  if (options.stateDirectory !== undefined && options.outbox !== undefined) {
    throw new ConfigurationError("stateDirectory and outbox are mutually exclusive");
  }
  const configuredWorkspace = options.workspace?.trim() || ".";
  const workspaceRoot =
    configuredWorkspace === "~"
      ? homedir()
      : configuredWorkspace.startsWith(`~${path.sep}`)
        ? path.join(homedir(), configuredWorkspace.slice(2))
        : configuredWorkspace;

  return {
    ...options,
    baseUrl,
    flowId,
    timeoutMs: options.timeoutMs ?? AGENT_DEFAULTS.timeoutMs,
    connectTimeoutMs: options.connectTimeoutMs ?? AGENT_DEFAULTS.connectTimeoutMs,
    eventQueueSize,
    maxSessions,
    streamProtocol: options.streamProtocol ?? AGENT_DEFAULTS.streamProtocol,
    recoveryPolicy: options.recoveryPolicy ?? AGENT_DEFAULTS.recoveryPolicy,
    recoveryMaxAttempts,
    recoveryMinBackoffMs,
    recoveryMaxBackoffMs,
    autoRestartOnExecutionLoss:
      options.autoRestartOnExecutionLoss ?? AGENT_DEFAULTS.autoRestartOnExecutionLoss,
    resumeEstablishTimeoutMs,
    streamIdleTimeoutMs,
    permissionPolicy: options.permissionPolicy ?? AGENT_DEFAULTS.permissionPolicy,
    permissionTimeoutMs: options.permissionTimeoutMs ?? AGENT_DEFAULTS.permissionTimeoutMs,
    clientType,
    clientKind,
    enableBuiltinTools: options.enableBuiltinTools ?? AGENT_DEFAULTS.enableBuiltinTools,
    enableMediaTools:
      options.enableMediaTools ?? options.enableBuiltinTools ?? AGENT_DEFAULTS.enableBuiltinTools,
    codeModeEnabled: options.codeModeEnabled ?? false,
    shellCommandTimeoutMs,
    workspace: path.resolve(workspaceRoot),
    browser: options.browser ? BrowserSettings.of(options.browser) : undefined,
    requestDefaults: resolveRequestDefaults(options.requestDefaults),
    logger: options.logger ?? NOOP_LOGGER,
  };
}

/** Wraps one dialog connection so every (re)connect gets its own span. */
async function* traceConnection(
  telemetry: Telemetry | undefined,
  attributes: TelemetryAttributes,
  events: AsyncIterable<StreamEvent>,
): AsyncGenerator<StreamEvent, void, undefined> {
  const span = telemetry?.startSpan("ws.connect", attributes);
  try {
    yield* events;
    endSpan(span);
  } catch (error) {
    endSpan(span, { error });
    throw error;
  }
}

const SERVICE_CONFIG_NEGATIVE_CACHE_MS = 30_000;

export class TaiyiAgent {
  readonly options: ResolvedAgentOptions;
  readonly clientId: string;
  readonly deviceId: string;
  readonly rest: RestClient;
  readonly execution: ExecutionController;
  readonly protocol: StreamProtocolResolver;
  readonly sessions: SessionManager;
  private readonly accessToken: () => string | Promise<string>;
  readonly plugins: PluginManager;
  readonly tools: ToolDispatcher;
  /** Internal: the server routes code mode uses. */
  private readonly codeMode: CodeModeToolClient;
  /** Present only when browser tools were registered. */
  readonly browserRuntime: BrowserRuntime | undefined;
  readonly outbox: InMemoryReportOutbox;
  readonly toolReporter: ToolResultReporter;
  readonly toolCallRecords: ToolCallRecordClient;
  readonly suspendedTools: SuspendedToolCallClient;
  /** Internal: keeps the tool results of a paused run queued until the platform resumes it. */
  readonly checkpointAdapter: CheckpointToolResultsAdapter;
  readonly sessionGroups: SessionGroupClient;
  readonly models: ModelsClient;
  readonly skills: SkillClient;
  readonly memories: MemoryClient;
  readonly config: ConfigClient;
  readonly flowMetadataApi: FlowMetadataClient;
  readonly files: FileClient;
  readonly schedules: ScheduleClient;
  readonly collaborationTasks: CollaborationTaskClient;
  readonly mcpServers: McpServerClient;
  readonly intentions: IntentionClient;
  readonly clientDirectory: ClientDirectoryClient;
  readonly quotaCredits: QuotaCreditClient;
  readonly probes: PlatformProbeClient;
  readonly agentApps: AgentAppClient;
  readonly agentPlugins: AgentPluginClient;
  private readonly skillSupplier: SkillSupplier | undefined;
  private readonly defaultSkillNames: readonly string[];
  private readonly sessionApi: SessionClient;
  readonly workspace: string;
  readonly streamHooks: StreamHook[] = [];
  readonly sessionHooks: SessionHook[] = [];
  readonly toolHooks: ToolExecutionHook[] = [];
  readonly permissionHooks: PermissionHook[] = [];
  /** Worker-only: platform MCP tools bound per server name alongside the local group. */
  clientToolGroups: Readonly<Record<string, readonly unknown[]>> = {};
  /** Worker-only: task output delivery ledger (deliver_file); undefined outside the Worker. */
  fileDelivery: FileDelivery | undefined;
  /**
   * Extra text sent in clientInstructions with every request; the server places it in the system
   * prompt. A function is evaluated when each request is built, so it sees changes made since.
   */
  extraClientInstructions: string | (() => string) | undefined;
  /** Worker-only: sessions bound to the same source principal share one workspace. */
  private readonly sessionOwners = new Map<string, string>();
  /** Worker-only: connects the platform's via-client MCP servers for a flow. */
  platformMcp: PlatformMcpConnector | undefined;
  private readonly flowMetadata = new Map<string, FlowMetadata>();
  private resolvedFlowId: string | undefined;
  private serviceConfig: ServiceConfig | undefined;
  private serviceConfigFailure: { at: number; error: unknown } | undefined;
  private serviceConfigLoad: Promise<ServiceConfig> | undefined;
  private concurrencyCheck: Promise<void> = Promise.resolve();
  private readonly resumeDrains = new Set<Promise<void>>();
  private closed = false;

  constructor(options: AgentOptions) {
    this.options = resolveAgentOptions(options);
    const resolved = this.options;
    this.resolvedFlowId = resolved.flowId;
    this.clientId = resolved.clientId?.trim() || randomUUID();
    this.deviceId = resolved.deviceId?.trim() || this.clientId;
    this.streamHooks.push(...(resolved.streamHooks ?? []));
    this.sessionHooks.push(...(resolved.sessionHooks ?? []));
    this.toolHooks.push(...(resolved.toolHooks ?? []));
    this.permissionHooks.push(...(resolved.permissionHooks ?? []));
    this.accessToken = resolved.accessToken ?? (() => resolved.apiKey ?? "");
    this.rest = new RestClient(resolved.baseUrl, {
      accessToken: this.accessToken,
      timeoutMs: resolved.timeoutMs,
      credentialHeaders: resolved.credentialHeaders,
      onUnauthorized: resolved.onUnauthorized,
    });
    this.execution = new ExecutionController(this.rest, this.clientId, this.deviceId);
    this.protocol = new StreamProtocolResolver(this.rest, resolved.streamProtocol, resolved.logger);
    this.sessions = new SessionManager(this, resolved.maxSessions);
    this.plugins = new PluginManager(resolved.logger);
    this.workspace = resolved.workspace;
    if (resolved.enableBuiltinTools) {
      registerBuiltinPlugins(
        this.plugins,
        this.workspace,
        resolved.allowedShellCommands ?? [],
        {
          shellCommandTimeoutMs: resolved.shellCommandTimeoutMs,
          logger: resolved.logger,
          enableMedia: resolved.enableMediaTools,
          userInteractionHandler: resolved.userInteractionHandler,
          metadataProvider: async () => this.getFlowMetadata(await this.resolveFlowId()),
        },
        this.rest,
      );
    } else if (resolved.enableMediaTools) {
      MediaUnderstandingPlugin.register(this.plugins, this.rest, { logger: resolved.logger });
    }
    if (resolved.enableRequestUserAction) {
      RequestUserActionPlugin.register(this.plugins, () => this.supportSuspend());
    }
    this.skillSupplier = resolved.skillSupplier;
    this.defaultSkillNames = [...(resolved.defaultSkillNames ?? [])];
    if (this.skillSupplier && resolved.skillManager) {
      new SkillTools(this.skillSupplier, resolved.skillManager, this.defaultSkillNames).register(
        this.plugins,
      );
    }
    this.browserRuntime = registerBrowserTools(this.plugins, this.rest, resolved.browser);
    const settings = resolved.permissionSettings;
    this.tools = new ToolDispatcher(this.plugins, {
      permissionPolicy: resolved.permissionPolicy,
      permissionHook:
        resolved.permissionHook ??
        new PermissionGate(
          settings instanceof PermissionSettings
            ? settings
            : new PermissionSettings({ policy: resolved.permissionPolicy, ...settings }),
        ),
      permissionTimeoutMs: resolved.permissionTimeoutMs,
      telemetry: resolved.telemetry,
    });
    this.codeMode = new CodeModeToolClient(this.rest);
    CodeModePlugin.register(this.plugins, {
      client: this.codeMode,
      clientToolGroups: () => this.clientToolGroups,
      logger: resolved.logger,
    });
    this.outbox =
      resolved.outbox ??
      (resolved.stateDirectory
        ? new FileReportOutbox(resolved.stateDirectory, {}, { logger: resolved.logger })
        : new InMemoryReportOutbox({}, { logger: resolved.logger }));
    resolved.telemetry?.observeGauge("outbox_depth", () => this.outbox.listAll().length);
    this.toolReporter = new ToolResultReporter(this.rest, { outbox: this.outbox });
    this.toolCallRecords = new ToolCallRecordClient(this.rest);
    this.suspendedTools = new SuspendedToolCallClient(this.rest);
    this.checkpointAdapter = new CheckpointToolResultsAdapter(this.outbox);
    this.sessionApi = new SessionClient(this.rest);
    this.sessionGroups = new SessionGroupClient(this.rest);
    this.models = new ModelsClient(this.rest);
    this.skills = new SkillClient(this.rest);
    this.memories = new MemoryClient(this.rest);
    this.config = new ConfigClient(this.rest);
    this.flowMetadataApi = new FlowMetadataClient(this.rest);
    this.files = new FileClient(this.rest);
    this.schedules = new ScheduleClient(this.rest);
    this.collaborationTasks = new CollaborationTaskClient(this.rest);
    this.mcpServers = new McpServerClient(this.rest);
    this.intentions = new IntentionClient(this.rest);
    this.clientDirectory = new ClientDirectoryClient(this.rest);
    this.quotaCredits = new QuotaCreditClient(this.rest);
    this.probes = new PlatformProbeClient(this.rest);
    this.agentApps = new AgentAppClient(this.rest);
    this.agentPlugins = new AgentPluginClient(this.rest);
  }

  notifications(): NotificationClient {
    return new NotificationClient(this.rest);
  }

  /** Resolves dead-letter outbox entries against the platform's tool call records; never replays. */
  reconcileDeadLetters(init: { logger?: Logger } = {}): Promise<number> {
    return reconcileOutboxDeadLetters(this.outbox, this.toolCallRecords, this.suspendedTools, init);
  }

  /**
   * Resumes the persisted checkpoint submissions of this flow without executing any tool. A
   * session already registered for an entry keeps the entry for its own recovery.
   */
  async flushResumeReports(): Promise<void> {
    const flowId = await this.resolveFlowId();
    const entries = this.outbox.listAll();
    if (
      entries.some(
        (entry) =>
          entry.type === OutboxType.CHECKPOINT_TOOL_RESULTS &&
          entry.flowId === flowId &&
          entry.status === OutboxStatus.DEAD_LETTER,
      )
    ) {
      await this.reconcileDeadLetters();
    }
    for (const entry of this.outbox.listAll()) {
      if (entry.type !== OutboxType.CHECKPOINT_TOOL_RESULTS || entry.flowId !== flowId) {
        continue;
      }
      if (entry.status === OutboxStatus.DEAD_LETTER || !entry.isDue) {
        continue;
      }
      if (!entry.sessionId || this.sessions.get(entry.sessionId)) {
        continue;
      }
      const session = this.createSession({ sessionId: entry.sessionId });
      let stream: SessionStream | undefined;
      try {
        stream = await session.recoverReport(entry);
      } catch (error) {
        this.sessions.remove(session);
        this.logger.warn(
          `Unable to resume stored report ${entry.id} for session ${entry.sessionId}`,
          { error: redact(String(error)) },
        );
        continue;
      }
      if (!stream) {
        this.sessions.remove(session);
        continue;
      }
      // The producer runs unobserved; draining keeps its bounded queue from blocking.
      const drain: Promise<void> = drainStream(stream).then(() => {
        this.resumeDrains.delete(drain);
      });
      this.resumeDrains.add(drain);
    }
  }

  /** Internal: the raw session status, or `undefined` when the platform has no such session. */
  async sessionStatus(sessionId: string): Promise<Record<string, unknown> | undefined> {
    const flowId = await this.resolveFlowId();
    let response: unknown;
    try {
      response = await this.sessionApi.get(flowId, sessionId);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        return undefined;
      }
      throw error;
    }
    if (typeof response !== "object" || response === null || Array.isArray(response)) {
      throw new ProtocolError("Session status response must be an object");
    }
    return response as Record<string, unknown>;
  }

  /** Internal: names a platform session; failures propagate to the caller. */
  async renameSession(sessionId: string, sessionName: string): Promise<void> {
    await this.sessionApi.rename(await this.resolveFlowId(), sessionId, sessionName);
  }

  /** Internal: a session id assigned by the platform, used when a restart loses the old session. */
  newSessionId(): Promise<string> {
    return this.sessionApi.createSessionId();
  }

  get eventQueueSize(): number {
    return this.options.eventQueueSize;
  }

  get logger(): Logger {
    return this.options.logger;
  }

  get requestDefaults(): RequestDefaults {
    return this.options.requestDefaults;
  }

  /** Throws `ConfigurationError` once the agent is closed. */
  createSession(init: CreateSessionOptions = {}): AgentSession {
    if (this.closed) {
      throw new ConfigurationError("Agent has been closed");
    }
    return this.sessions.create(init);
  }

  onStream(hook: StreamHook): this {
    this.streamHooks.push(hook);
    return this;
  }

  onLifecycle(hook: SessionHook): this {
    this.sessionHooks.push(hook);
    return this;
  }

  onToolExecution(hook: ToolExecutionHook): this {
    this.toolHooks.push(hook);
    return this;
  }

  onPermission(hook: PermissionHook): this {
    this.permissionHooks.push(hook);
    return this;
  }

  /** Registers a client tool the platform may call back on this agent. */
  registerTool(
    name: string,
    handler: ToolHandler,
    init: Parameters<PluginManager["register"]>[2] = {},
  ): this {
    this.plugins.register(name, handler, init);
    return this;
  }

  /** Binds a session of `flowId` to an owner key; its workspace is then shared with the owner's other sessions. */
  bindSessionOwner(flowId: string, sessionId: string, owner: string): void {
    const value = owner.trim();
    if (sessionId.trim() && value) {
      this.sessionOwners.set(`${flowId}\0${sessionId}`, value);
    }
  }

  /** Per-session directory under the workspace root; the directory is created on demand. */
  workspaceFor(flowId: string, sessionId: string): string {
    const identity = this.sessionOwners.get(`${flowId}\0${sessionId}`) ?? sessionId;
    const digest = createHash("md5").update(`${flowId}\0${identity}`).digest();
    digest[6] = (digest[6]! & 0x0f) | 0x30;
    digest[8] = (digest[8]! & 0x3f) | 0x80;
    const hex = digest.toString("hex");
    const directory = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    const root = realpathSync(this.workspace);
    const workspace = path.join(root, directory);
    mkdirSync(workspace, { recursive: true });
    const resolved = realpathSync(workspace);
    if (resolved === root || !resolved.startsWith(root + path.sep)) {
      throw new ConfigurationError("Session workspace escapes the configured root");
    }
    return resolved;
  }

  /** Idempotent; interrupts every session and refuses further requests. */
  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    await this.sessions.interruptAll();
    await Promise.allSettled([...this.resumeDrains]);
    await this.plugins.close();
    this.rest.close();
  }

  /** The configured flow, or the platform default when `flowId` was omitted. */
  async resolveFlowId(): Promise<string> {
    if (this.resolvedFlowId === undefined) {
      this.resolvedFlowId = (await this.getServiceConfig()).defaultFlowId();
    }
    return this.resolvedFlowId;
  }

  /** Caches the platform configuration; a failed read is not retried for 30 seconds unless refreshed. */
  async getServiceConfig(init: { readonly refresh?: boolean } = {}): Promise<ServiceConfig> {
    if (this.serviceConfig && !init.refresh) {
      return this.serviceConfig;
    }
    const failure = this.serviceConfigFailure;
    if (!init.refresh && failure && Date.now() - failure.at < SERVICE_CONFIG_NEGATIVE_CACHE_MS) {
      throw failure.error;
    }
    this.serviceConfigLoad ??= this.loadServiceConfig().finally(() => {
      this.serviceConfigLoad = undefined;
    });
    return this.serviceConfigLoad;
  }

  /** Internal: enforces the concurrent-execution quota when a session starts a run. */
  checkExecutionConcurrency(starting: AgentSession): boolean {
    const limit = this.concurrencyLimit();
    const executing = this.sessions.executingCount(starting);
    if (executing > 0) {
      this.logger.warn(
        `${executing} other session(s) are executing concurrently; parallel runs may interfere`,
      );
    }
    if (limit >= 0 && executing >= limit) {
      throw new SessionConflictError(`Maximum concurrent executing sessions reached: ${limit}`);
    }
    // True when the limit is still unknown and needs an asynchronous re-check.
    return this.options.maxSessionConcurrency === undefined && this.serviceConfig === undefined;
  }

  /** Internal: re-checks the quota once the platform limit has been read. */
  recheckExecutionConcurrency(starting: AgentSession): Promise<void> {
    this.concurrencyCheck = this.concurrencyCheck.then(() =>
      this.recheckConcurrencyLocked(starting),
    );
    return this.concurrencyCheck;
  }

  /** Internal: opens the dialog stream; AUTO falls back from WebSocket to SSE on a failed connection. */
  async openStream(request: ChatRequest, signal: AbortSignal): Promise<AsyncIterable<StreamEvent>> {
    const flowId = await this.resolveFlowId();
    const session = request.sessionId ? this.sessions.get(request.sessionId) : undefined;
    const websocket = (): AsyncIterable<StreamEvent> =>
      traceConnection(
        this.options.telemetry,
        { flow_id: flowId },
        new WebSocketStreamClient(this.options.baseUrl, this.accessToken, flowId, {
          credentialHeaders: this.options.credentialHeaders,
          connectTimeoutMs: this.options.connectTimeoutMs,
        }).stream(request, { signal }),
      );
    const sse = (): AsyncIterable<StreamEvent> =>
      new SseStreamClient(this.rest, flowId).stream(request, {
        signal,
        onSessionId: (value) => this.resolveSessionIdentity(session, value),
      });
    const protocol = await this.protocol.resolve();
    if (protocol === StreamProtocol.SSE) {
      return sse();
    }
    if (!this.protocol.automatic) {
      return websocket();
    }
    return (async function* () {
      try {
        yield* websocket();
      } catch (error) {
        if (!(error instanceof StreamConnectionError)) {
          throw error;
        }
        yield* sse();
      }
    })();
  }

  /** Internal: one idle watchdog per stream. */
  newStreamWatchdog(): StreamIdleWatchdog {
    const derived = StreamIdleWatchdog.deriveToolTimeoutMs(this.plugins.maxToolExecutionTimeMs());
    const explicit = this.options.toolExecutionTimeoutMs;
    return new StreamIdleWatchdog(
      this.options.streamIdleTimeoutMs,
      explicit !== undefined && explicit > derived ? explicit : derived,
    );
  }

  /** Whether the platform can resume a suspended run; an unreadable configuration reads as false. */
  async supportSuspend(): Promise<boolean> {
    try {
      return (await this.getServiceConfig()).supportSuspend;
    } catch {
      return false;
    }
  }

  /** Internal: caches the feature view of one flow. */
  async getFlowMetadata(flowId: string): Promise<FlowMetadata> {
    const cached = this.flowMetadata.get(flowId);
    if (cached) {
      return cached;
    }
    const metadata = await this.flowMetadataApi.get(flowId);
    this.flowMetadata.set(flowId, metadata);
    return metadata;
  }

  /**
   * Internal: binds the client tool supply to a new-start request, or replays the run's
   * snapshot for attach/resume. Client tools reach the model only through
   * `client_mcp_servers.local`; `available_tools` then lists their `c_local_` names.
   */
  async prepareToolSupply(session: AgentSession, request: ChatRequest): Promise<void> {
    const flowId = await this.resolveFlowId();
    const context = session.runContext;
    if (request.executionMode === "attach" || request.executionMode === "resume") {
      request.availableTools = structuredClone(context.availableTools);
      request.clientMcpServers = structuredClone(context.clientMcpServers);
      request.clientSkillPackages = structuredClone(context.clientSkillPackages);
      request.requestedSkillNames = [...context.requestedSkillNames];
      context.lastRequest = structuredClone(request);
      return;
    }
    if (request.agentAutoLoopEnabled === true && request.agentAutoLoopMaxRounds === undefined) {
      // Server rounds only fill an unset value; a failed /config read must not block chat.
      let rounds: number | undefined;
      try {
        rounds = (await this.getServiceConfig()).agentAutoLoopMaxRounds;
      } catch (error) {
        if (!signalAborted(error)) {
          rounds = undefined;
        } else {
          throw error;
        }
      }
      if (rounds !== undefined) {
        request.agentAutoLoopMaxRounds = rounds;
      }
    }
    const metadata = this.plugins.definitions.some(
      (definition) => definition.name !== RUN_CODE_TOOL_NAME,
    )
      ? await this.getFlowMetadata(flowId)
      : undefined;
    const allowedTools = requestToolNames(request);
    let supply =
      request.availableTools === undefined
        ? this.plugins.automaticTools(
            metadata,
            request.requestType,
            allowedTools,
            this.options.permissionPolicy,
          )
        : this.plugins.explicitTools(
            request.availableTools,
            metadata,
            request.requestType,
            allowedTools,
            this.options.permissionPolicy,
          );
    // `run_code` is registered permanently so a session can switch code mode on; it only
    // reaches the model while code mode is on for this request.
    const codeMode =
      request.requestType === "agent" &&
      resolveCodeModeEnabled(this.options.codeModeEnabled ?? false, session.codeModeOverride);
    supply = codeMode
      ? supply.some((item) => toolNameOf(item) === RUN_CODE_TOOL_NAME)
        ? supply
        : [...supply, runCodeToolDefinition()]
      : supply.filter((item) => toolNameOf(item) !== RUN_CODE_TOOL_NAME);
    context.availableTools = structuredClone(supply);
    request.availableTools = supply;
    const groups = Object.entries(this.clientToolGroups).filter(([, group]) => group.length > 0);
    if (request.clientMcpServers === undefined && (supply.length > 0 || groups.length > 0)) {
      const localNames = this.plugins.toolNames;
      const definitions = supply.filter(
        (item): item is { readonly name: string } => toolNameOf(item, localNames) !== undefined,
      );
      const servers: Record<string, unknown> = Object.fromEntries(
        groups.map(([name, group]) => [name, structuredClone(group)]),
      );
      if (definitions.length > 0) {
        servers["local"] = structuredClone(definitions);
        const defined = new Set(definitions.map((item) => item.name));
        request.availableTools = [
          ...definitions.map((item) =>
            item.name.startsWith("c_") ? item.name : `c_local_${item.name}`,
          ),
          ...supply.filter((item) => !defined.has(toolNameOf(item, localNames) ?? "")),
        ];
      }
      if (Object.keys(servers).length > 0) {
        request.clientMcpServers = servers;
      }
    }
    if (codeMode) {
      await this.applyCodeMode(session, request, flowId);
    }
    context.clientMcpServers = structuredClone(request.clientMcpServers);
    if (this.skillSupplier && request.clientSkillPackages === undefined) {
      const snapshot = await this.skillSupplier.supply(
        new SkillQuery({
          flowId,
          sessionId: session.sessionId,
          requestMode: request.requestType,
          availableTools: requestToolNames(request),
        }),
        new SkillSelection({
          requestedNames: request.requestedSkillNames ?? [],
          defaultNames: this.defaultSkillNames,
        }),
      );
      request.clientSkillPackages = snapshot.asWire();
      request.requestedSkillNames = [...snapshot.requestedSkillNames];
      context.skillDiagnostics = [...snapshot.diagnostics];
    }
    if (request.clientSkillPackages !== undefined) {
      if (!Array.isArray(request.clientSkillPackages)) {
        throw new RangeError("client_skill_packages must be an array");
      }
      validateSkillPackagePayloads(request.clientSkillPackages);
    }
    context.clientSkillPackages = structuredClone(
      Array.isArray(request.clientSkillPackages) ? request.clientSkillPackages : [],
    );
    context.requestedSkillNames = [...(request.requestedSkillNames ?? [])];
    await applyEnvironmentHint(
      request,
      this.workspaceFor(flowId, session.sessionId),
      this.options.clientKind,
    );
    const extra =
      typeof this.extraClientInstructions === "function"
        ? this.extraClientInstructions()
        : this.extraClientInstructions;
    if (extra !== undefined) {
      request.clientInstructions = mergeClientInstructions(request.clientInstructions, extra);
    }
    context.lastRequest = structuredClone(request);
  }

  /**
   * Internal: code mode keeps only the direct tools in `client_mcp_servers`, lists every
   * script-callable tool in `available_tools` and adds the script catalog to the instructions.
   * A failed server tool discovery leaves the catalog without server tools.
   */
  private async applyCodeMode(
    session: AgentSession,
    request: ChatRequest,
    flowId: string,
  ): Promise<void> {
    const servers: Record<string, unknown> = isRecordObject(request.clientMcpServers)
      ? { ...request.clientMcpServers }
      : {};
    const local = codeModeToolDefinitions(servers["local"]);
    const localNames = this.plugins.toolNames;
    const fullServers: Record<string, unknown> = {
      ...servers,
      local: local.some((definition) => definition["name"] === RUN_CODE_TOOL_NAME)
        ? local
        : [...local, runCodeToolDefinition()],
    };
    const scriptNames = new Set(codeModeAvailableTools(fullServers));
    const others = (request.availableTools ?? []).filter((item) => {
      const name = toolNameOf(item);
      return (
        name === undefined || (!scriptNames.has(name) && toolNameOf(item, localNames) === undefined)
      );
    });
    request.availableTools = [...scriptNames, ...others];
    request.clientMcpServers = filterCodeModeDirectTools(fullServers);
    let serverTools: CodeModeServerTool[] = [];
    try {
      serverTools = await this.codeMode.list({
        flowId,
        sessionId: session.sessionId,
        clientType: this.options.clientType,
        clientTools: [...scriptNames],
        knowledgeScopes: stringList(request.knowledgeScopes),
        knowledgeDocs: stringList(request.knowledgeDocs),
      });
    } catch (error) {
      if (signalAborted(error)) {
        throw error;
      }
      this.logger.warn(`Unable to discover code mode server tools: ${redact(String(error))}`);
    }
    request.clientInstructions = appendCodeModeInstructions(
      request.clientInstructions,
      buildCodeModeInstructions(serverTools, fullServers, request.parentId !== undefined),
    );
  }

  /** Internal: executes one tool event and reports its result over REST. */
  async dispatchToolEvent(
    session: AgentSession,
    event: StreamEvent,
    flowId: string,
  ): Promise<void> {
    if (!session.noteToolCall(event)) {
      return;
    }
    const context = session.runContext;
    const generation = context.recoveryGeneration;
    const signal = session.toolAbortSignal;
    try {
      let call: ToolCall;
      try {
        call = ToolCall.fromEvent(event, {
          defaultFlowId: flowId,
          defaultSessionId: session.sessionId,
        });
      } catch (error) {
        throw new ProtocolError("Invalid client tool event", { cause: error });
      }
      call.runId ||= context.runId;
      const lastRequest = context.lastRequest;
      const dispatchOptions = {
        toolHooks: [...this.toolHooks, ...session.toolHooks],
        permissionHooks: [...this.permissionHooks, ...session.permissionHooks],
        signal,
      };
      const baseContext: ToolExecutionContext = {
        sessionId: session.sessionId,
        runId: call.runId,
        taskId: call.id,
        requestMode: context.requestType,
        flowId,
        messageId: call.messageId,
        chatRequest: lastRequest,
        allowedTools: requestToolNames(lastRequest),
        workspace: this.workspaceFor(flowId, session.sessionId),
        cancellationRequested: () => session.toolCancellationRequested,
        signal,
        capabilities: {
          requestedSkillNames: [...context.requestedSkillNames],
          skillDiagnostics: [...context.skillDiagnostics],
          reasoning: lastRequest?.reasoning,
          model: lastRequest?.model,
        },
      };
      // The confirmation granted to a `run_code` script covers the tool calls it makes.
      const dispatchContext: ToolExecutionContext =
        call.name === RUN_CODE_TOOL_NAME
          ? {
              ...baseContext,
              dispatchScriptCall: (scriptCall) =>
                this.tools.dispatch(baseContext, scriptCall, {
                  ...dispatchOptions,
                  preApproved: true,
                }),
            }
          : baseContext;
      const result = await this.tools.dispatch(dispatchContext, call, dispatchOptions);
      // The server marks unfinished calls cancelled at its pause/cancel checkpoint.
      if (
        context.recoveryGeneration !== generation ||
        session.toolCancellationRequested ||
        !session.acceptsToolResult
      ) {
        this.logger.debug(`Discarding late tool result for call ${call.id}`, {
          sessionId: session.sessionId,
        });
        return;
      }
      const payload = ToolResultReporter.buildPayload(call, result);
      session.notePendingResult(call.id, payload);
      const outcome = await this.toolReporter.reportPayload(payload);
      if (outcome.status !== ReportStatus.PENDING) {
        session.settlePendingResult(call.id);
      }
      if (outcome.status !== ReportStatus.REPORTED) {
        if (!outcome.persisted) {
          session.markRecoveryUnsafe();
        }
        await session.notifyStreamError(
          new ToolExecutionError(`Failed to report tool result for call ${call.id}`),
        );
      }
    } finally {
      session.endToolCall();
    }
  }

  private concurrencyLimit(): number {
    const configured = this.options.maxSessionConcurrency;
    if (configured !== undefined) {
      return configured;
    }
    return this.serviceConfig ? this.serviceConfig.clientMaxSessionConcurrency : -1;
  }

  private async recheckConcurrencyLocked(starting: AgentSession): Promise<void> {
    let limit = this.options.maxSessionConcurrency;
    if (limit === undefined) {
      const others = this.sessions.executingCount(starting, true);
      if (others === 0 && this.serviceConfig === undefined) {
        starting.admit();
        return;
      }
      try {
        limit = (await this.getServiceConfig()).clientMaxSessionConcurrency;
      } catch (error) {
        if (signalAborted(error)) {
          throw error;
        }
        limit = -1;
      }
    }
    starting.admit();
    if (limit >= 0 && this.sessions.executingCount(starting, true) >= limit) {
      throw new SessionConflictError(`Maximum concurrent executing sessions reached: ${limit}`);
    }
  }

  private resolveSessionIdentity(session: AgentSession | undefined, resolvedId: string): void {
    if (!session || !resolvedId || session.sessionId === resolvedId) {
      return;
    }
    this.sessions.updateId(session.sessionId, resolvedId, session);
  }

  private async loadServiceConfig(): Promise<ServiceConfig> {
    try {
      const config = new ServiceConfig(await this.rest.get("/api/v1/config"));
      this.serviceConfig = config;
      this.serviceConfigFailure = undefined;
      return config;
    } catch (error) {
      this.serviceConfigFailure = { at: Date.now(), error };
      this.logger.warn(`Unable to load /api/v1/config: ${redact(String(error))}`);
      throw error;
    }
  }
}

async function drainStream(stream: SessionStream): Promise<void> {
  try {
    for await (const _event of stream) {
      void _event;
    }
  } catch (error) {
    void error;
  }
}

function signalAborted(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

/** The tool name of an `available_tools` item, restricted to `localNames` when given. */
function toolNameOf(item: unknown, localNames?: ReadonlySet<string>): string | undefined {
  let name: unknown;
  if (typeof item === "string") {
    name = item;
  } else if (typeof item === "object" && item !== null && !Array.isArray(item)) {
    name = (item as Record<string, unknown>)["name"];
  }
  if (typeof name !== "string" || !name.trim()) {
    return undefined;
  }
  return localNames && !localNames.has(name) ? undefined : name;
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requestToolNames(request: ChatRequest | undefined): ReadonlySet<string> | undefined {
  if (!request?.availableTools) {
    return undefined;
  }
  return new Set(
    request.availableTools.flatMap((item) => {
      const name = toolNameOf(item);
      return name === undefined ? [] : [name];
    }),
  );
}
