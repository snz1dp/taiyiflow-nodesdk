import { createHash, randomUUID } from "node:crypto";
import {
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
import { registerBuiltinPlugins } from "./plugins/builtin.js";
import { PluginManager, type ToolHandler } from "./plugins/manager.js";
import { PermissionGate } from "./security/gate.js";
import { PermissionSettings, type PermissionSettingsInit } from "./security/permission.js";
import { RestClient, pathSegment, type UnauthorizedHandler } from "./transport/rest.js";
import { ExecutionController } from "./transport/execution.js";
import { StreamProtocolResolver } from "./transport/protocol.js";
import { SseStreamClient } from "./transport/sse.js";
import { WebSocketStreamClient } from "./transport/websocket.js";
import { AgentSession, SessionManager, type CreateSessionOptions } from "./session.js";
import { StreamIdleWatchdog } from "./watchdog.js";
import { ToolDispatcher } from "./tools/dispatch.js";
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
  /** Shell commands the builtin Shell plugin may run in addition to its own defaults. */
  readonly allowedShellCommands?: readonly string[];
  readonly shellCommandTimeoutMs?: number;
  readonly sessionHooks?: readonly SessionHook[];
  readonly onUnauthorized?: UnauthorizedHandler;
  readonly logger?: Logger;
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
  keyof typeof AGENT_DEFAULTS | "baseUrl" | "flowId" | "requestDefaults"
> & {
  readonly baseUrl: string;
  readonly flowId: string | undefined;
  readonly requestDefaults: RequestDefaults;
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
    enableBuiltinTools: options.enableBuiltinTools ?? AGENT_DEFAULTS.enableBuiltinTools,
    shellCommandTimeoutMs,
    workspace: path.resolve(workspaceRoot),
    requestDefaults: resolveRequestDefaults(options.requestDefaults),
    logger: options.logger ?? NOOP_LOGGER,
  };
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
  readonly toolReporter: ToolResultReporter;
  readonly workspace: string;
  readonly streamHooks: StreamHook[] = [];
  readonly sessionHooks: SessionHook[] = [];
  readonly toolHooks: ToolExecutionHook[] = [];
  readonly permissionHooks: PermissionHook[] = [];
  private readonly flowMetadata = new Map<string, FlowMetadata>();
  private resolvedFlowId: string | undefined;
  private serviceConfig: ServiceConfig | undefined;
  private serviceConfigFailure: { at: number; error: unknown } | undefined;
  private serviceConfigLoad: Promise<ServiceConfig> | undefined;
  private concurrencyCheck: Promise<void> = Promise.resolve();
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
      registerBuiltinPlugins(this.plugins, this.workspace, resolved.allowedShellCommands ?? [], {
        shellCommandTimeoutMs: resolved.shellCommandTimeoutMs,
        logger: resolved.logger,
      });
    }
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
    });
    this.toolReporter = new ToolResultReporter(this.rest);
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

  /** Per-session directory under the workspace root; the directory is created on demand. */
  workspaceFor(flowId: string, sessionId: string): string {
    const digest = createHash("md5").update(`${flowId}\0${sessionId}`).digest();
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
      new WebSocketStreamClient(this.options.baseUrl, this.accessToken, flowId, {
        credentialHeaders: this.options.credentialHeaders,
        connectTimeoutMs: this.options.connectTimeoutMs,
      }).stream(request, { signal });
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

  /** Internal: caches the feature view of one flow. */
  async getFlowMetadata(flowId: string): Promise<FlowMetadata> {
    const cached = this.flowMetadata.get(flowId);
    if (cached) {
      return cached;
    }
    const metadata = FlowMetadata.fromWire(
      await this.rest.get(`/api/v1/run/${pathSegment(flowId)}/metadata`),
    );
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
    const metadata =
      this.plugins.definitions.length > 0 ? await this.getFlowMetadata(flowId) : undefined;
    const allowedTools = requestToolNames(request);
    const supply =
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
    context.availableTools = structuredClone(supply);
    request.availableTools = supply;
    if (request.clientMcpServers === undefined && supply.length > 0) {
      const localNames = this.plugins.toolNames;
      const definitions = supply.filter(
        (item): item is { readonly name: string } => toolNameOf(item, localNames) !== undefined,
      );
      if (definitions.length > 0) {
        request.clientMcpServers = { local: structuredClone(definitions) };
        const defined = new Set(definitions.map((item) => item.name));
        request.availableTools = [
          ...definitions.map((item) =>
            item.name.startsWith("c_") ? item.name : `c_local_${item.name}`,
          ),
          ...supply.filter((item) => !defined.has(toolNameOf(item, localNames) ?? "")),
        ];
      }
    }
    context.clientMcpServers = structuredClone(request.clientMcpServers);
    context.lastRequest = structuredClone(request);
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
      const result = await this.tools.dispatch(
        {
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
          capabilities: {
            requestedSkillNames: [...context.requestedSkillNames],
            skillDiagnostics: [...context.skillDiagnostics],
            reasoning: lastRequest?.reasoning,
            model: lastRequest?.model,
          },
        },
        call,
        {
          toolHooks: [...this.toolHooks, ...session.toolHooks],
          permissionHooks: [...this.permissionHooks, ...session.permissionHooks],
          signal,
        },
      );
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
      const outcome = await this.toolReporter.reportOutcome(call, result);
      if (outcome.status !== ReportStatus.REPORTED) {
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
