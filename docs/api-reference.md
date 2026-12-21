# API 参考

> 本文件由 `npm run docs:api` 从 `dist` 中的类型声明生成，请勿手工修改；`npm run docs:check` 校验它与代码一致。
> 这里列出每个导出符号的用途和成员签名，完整类型以编辑器提示和 `dist/*.d.ts` 为准。

## 入口

- 包根 `taiyiflow-sdk`：`TaiyiAgent`、会话、传输、工具、插件、技能、MCP、协同与数字员工。
- 子路径 `taiyiflow-sdk/otel`：可选的 OpenTelemetry 适配器，需要自行安装 `@opentelemetry/api`。
- 子路径 `taiyiflow-sdk/browser`：可选浏览器能力的类型与运行时，需要自行安装 `playwright-core`。

模块路径为 `src/` 下的源文件，符号在模块内按导出顺序排列。用法与示例见[文档站](index.md)的各篇指南，按主题查找符号见 [API 索引](api.md)。

## 模块索引

- [包根 `taiyiflow-sdk`](#包根-taiyiflow-sdk)
  - [`src/errors.ts`](#srcerrorsts)
  - [`src/hooks.ts`](#srchooksts)
  - [`src/agent.ts`](#srcagentts)
  - [`src/environment-hint.ts`](#srcenvironment-hintts)
  - [`src/session.ts`](#srcsessionts)
  - [`src/models/constants.ts`](#srcmodelsconstantsts)
  - [`src/models/chat-request.ts`](#srcmodelschat-requestts)
  - [`src/models/request-defaults.ts`](#srcmodelsrequest-defaultsts)
  - [`src/models/run.ts`](#srcmodelsrunts)
  - [`src/models/stream-event.ts`](#srcmodelsstream-eventts)
  - [`src/models/tool.ts`](#srcmodelstoolts)
  - [`src/models/service-config.ts`](#srcmodelsservice-configts)
  - [`src/models/flow-metadata.ts`](#srcmodelsflow-metadatats)
  - [`src/plugins/manager.ts`](#srcpluginsmanagerts)
  - [`src/plugins/workspace.ts`](#srcpluginsworkspacets)
  - [`src/plugins/builtin.ts`](#srcpluginsbuiltints)
  - [`src/plugins/schedule.ts`](#srcpluginsschedulets)
  - [`src/plugins/files.ts`](#srcpluginsfilests)
  - [`src/plugins/search.ts`](#srcpluginssearchts)
  - [`src/plugins/shell.ts`](#srcpluginsshellts)
  - [`src/plugins/media.ts`](#srcpluginsmediats)
  - [`src/plugins/interaction.ts`](#srcpluginsinteractionts)
  - [`src/security/permission.ts`](#srcsecuritypermissionts)
  - [`src/security/gate.ts`](#srcsecuritygatets)
  - [`src/tools/approval.ts`](#srctoolsapprovalts)
  - [`src/tools/dispatch.ts`](#srctoolsdispatchts)
  - [`src/tools/code-mode.ts`](#srctoolscode-modets)
  - [`src/plugins/code-mode.ts`](#srcpluginscode-modets)
  - [`src/tools/reporter.ts`](#srctoolsreporterts)
  - [`src/transport/rest.ts`](#srctransportrestts)
  - [`src/transport/sse.ts`](#srctransportssets)
  - [`src/transport/websocket.ts`](#srctransportwebsocketts)
  - [`src/logger.ts`](#srcloggerts)
  - [`src/instrumentation.ts`](#srcinstrumentationts)
  - [`src/transport/execution.ts`](#srctransportexecutionts)
  - [`src/transport/capabilities.ts`](#srctransportcapabilitiests)
  - [`src/transport/platform.ts`](#srctransportplatformts)
  - [`src/transport/flow-run.ts`](#srctransportflow-runts)
  - [`src/transport/service-endpoints.ts`](#srctransportservice-endpointsts)
  - [`src/models/delivery.ts`](#srcmodelsdeliveryts)
  - [`src/models/principal.ts`](#srcmodelsprincipalts)
  - [`src/transport/records.ts`](#srctransportrecordsts)
  - [`src/transport/suspended.ts`](#srctransportsuspendedts)
  - [`src/tools/checkpoint.ts`](#srctoolscheckpointts)
  - [`src/tools/reconciler.ts`](#srctoolsreconcilerts)
  - [`src/tools/outbox.ts`](#srctoolsoutboxts)
  - [`src/transport/protocol.ts`](#srctransportprotocolts)
  - [`src/watchdog.ts`](#srcwatchdogts)
  - [`src/skills/models.ts`](#srcskillsmodelsts)
  - [`src/skills/constants.ts`](#srcskillsconstantsts)
  - [`src/skills/parser.ts`](#srcskillsparserts)
  - [`src/skills/providers.ts`](#srcskillsprovidersts)
  - [`src/skills/supplier.ts`](#srcskillssupplierts)
  - [`src/skills/manager.ts`](#srcskillsmanagerts)
  - [`src/skills/tools.ts`](#srcskillstoolsts)
  - [`src/skills/archives.ts`](#srcskillsarchivests)
  - [`src/mcp/base.ts`](#srcmcpbasets)
  - [`src/mcp/http.ts`](#srcmcphttpts)
  - [`src/mcp/stdio.ts`](#srcmcpstdiots)
  - [`src/collaboration/client.ts`](#srccollaborationclientts)
  - [`src/collaboration/models.ts`](#srccollaborationmodelsts)
  - [`src/collaboration/schedule.ts`](#srccollaborationschedulets)
  - [`src/worker/tasks.ts`](#srcworkertasksts)
  - [`src/worker/session-tasks.ts`](#srcworkersession-tasksts)
  - [`src/worker/approvals.ts`](#srcworkerapprovalsts)
  - [`src/worker/auth.ts`](#srcworkerauthts)
  - [`src/worker/credentials.ts`](#srcworkercredentialsts)
  - [`src/worker/events.ts`](#srcworkereventsts)
  - [`src/worker/health.ts`](#srcworkerhealthts)
  - [`src/worker/identity.ts`](#srcworkeridentityts)
  - [`src/worker/reconc.ts`](#srcworkerreconcts)
  - [`src/worker/config.ts`](#srcworkerconfigts)
  - [`src/worker/cli.ts`](#srcworkerclits)
  - [`src/worker/worker.ts`](#srcworkerworkerts)
  - [`src/worker/subtasks.ts`](#srcworkersubtasksts)
  - [`src/worker/session-owner-store.ts`](#srcworkersession-owner-storets)
- [子路径 `taiyiflow-sdk/otel`](#子路径-taiyiflow-sdkotel)
  - [`src/otel/index.ts`](#srcotelindexts)
  - [`src/instrumentation.ts`](#srcinstrumentationts)
- [子路径 `taiyiflow-sdk/browser`](#子路径-taiyiflow-sdkbrowser)
  - [`src/browser/settings.ts`](#srcbrowsersettingsts)
  - [`src/browser/network.ts`](#srcbrowsernetworkts)
  - [`src/browser/login-gate.ts`](#srcbrowserlogin-gatets)
  - [`src/browser/runtime.ts`](#srcbrowserruntimets)
- [子路径 `taiyiflow-sdk/worker`](#子路径-taiyiflow-sdkworker)
  - [`src/worker/identity.ts`](#srcworkeridentityts)

## 包根 `taiyiflow-sdk`

### `src/errors.ts`

#### `ConfigurationError`

类。

无说明。

`class ConfigurationError extends TaiyiFlowError { }`

#### `LICENSE_EXPIRED_DETAIL`

值。

无说明。

```ts
LICENSE_EXPIRED_DETAIL = "\u4EA7\u54C1\u670D\u52A1\u6388\u6743\u5DF2\u5230\u671F\uFF0C\u8BF7\u8054\u7CFB\u5382\u5546\u8D2D\u4E70\u6388\u6743"
```

#### `LICENSE_NOT_STARTED_DETAIL`

值。

无说明。

```ts
LICENSE_NOT_STARTED_DETAIL = "\u4EA7\u54C1\u670D\u52A1\u6388\u6743\u5C1A\u672A\u751F\u6548\uFF0C\u8BF7\u6838\u5BF9\u6388\u6743\u5F00\u59CB\u65F6\u95F4"
```

#### `TaiyiFlowError`

类。`class TaiyiFlowError extends Error`

无说明。

- `constructor(message?: string, options?: ErrorOptions)`

#### `TransportError`

类。

无说明。

`class TransportError extends TaiyiFlowError { }`

#### `StreamConnectionError`

类。

无说明。

`class StreamConnectionError extends TransportError { }`

#### `RequestTimeoutError`

类。

无说明。

`class RequestTimeoutError extends TransportError { }`

#### `StreamIdleTimeoutError`

类。

无说明。

`class StreamIdleTimeoutError extends TransportError { }`

#### `ProtocolError`

类。

无说明。

`class ProtocolError extends TaiyiFlowError { }`

#### `AuthenticationError`

类。

无说明。

`class AuthenticationError extends TransportError { }`

#### `StreamClosedError`

类。`class StreamClosedError extends TransportError`

无说明。

- `code: number | undefined`
- `constructor(message?: string, code?: number | undefined, options?: ErrorOptions)`

#### `LicenseError`

类。`class LicenseError extends TransportError`

无说明。

- `code: string`
- `detail: unknown`
- `constructor(message: string | undefined, code: string, detail?: unknown)`

#### `LicenseExpiredError`

类。`class LicenseExpiredError extends LicenseError`

无说明。

- `constructor(message?: string, detail?: unknown)`

#### `LicenseTerminalLimitError`

类。`class LicenseTerminalLimitError extends LicenseError`

无说明。

- `constructor(message?: string, detail?: unknown)`

#### `ApiError`

类。`class ApiError extends TransportError`

无说明。

- `status: number`
- `detail: unknown`
- `method: string | undefined`
- `path: string | undefined`
- `errorCode: string | undefined`
- `constructor(status: number, detail?: unknown, init?: ApiErrorInit)`
- `get detailCode(): string | undefined`

#### `ApiErrorInit`

接口。`interface ApiErrorInit`

无说明。

- `method?: string`
- `path?: string`
- `headers?: Headers | Readonly<Record<string, string>>`

#### `SessionClosedError`

类。

无说明。

`class SessionClosedError extends TaiyiFlowError { }`

#### `SessionConflictError`

类。

无说明。

`class SessionConflictError extends TaiyiFlowError { }`

#### `SkillError`

类。

A skill operation failed for a reason other than invalid input (a `RangeError`).

`class SkillError extends TaiyiFlowError { }`

#### `ToolExecutionError`

类。

无说明。

`class ToolExecutionError extends TaiyiFlowError { }`

#### `ApprovalTimeoutError`

类。

无说明。

`class ApprovalTimeoutError extends ToolExecutionError { }`

#### `RecoveryError`

类。

无说明。

`class RecoveryError extends TaiyiFlowError { }`

#### `OutboxError`

类。

无说明。

`class OutboxError extends RecoveryError { }`

#### `ReportConflictError`

类。

无说明。

`class ReportConflictError extends RecoveryError { }`

#### `FlowRunError`

类。

无说明。

`class FlowRunError extends TransportError { }`

#### `SubmissionUnknownError`

类。

The platform may or may not have accepted the submission; never resubmit blindly.

`class SubmissionUnknownError extends FlowRunError { }`

#### `FlowRunTimeoutError`

类。`class FlowRunTimeoutError extends FlowRunError`

无说明。

- `taskId: string`
- `cancellationRequested: boolean`
- `constructor(taskId: string, cancellationRequested: boolean)`

#### `isLicenseDetail`

函数。

无说明。

`function isLicenseDetail(detail: unknown): boolean;`

#### `licenseErrorFromCloseReason`

函数。

无说明。

`function licenseErrorFromCloseReason(reason: string | null | undefined): LicenseExpiredError | undefined;`

#### `redact`

函数。

无说明。

`function redact(value: unknown): string;`

### `src/hooks.ts`

#### `PermissionDecision`

值。

无说明。

`PermissionDecision: { readonly ALLOW: "allow"; readonly DENY: "deny"; readonly ASK: "ask"; }`

#### `PermissionPolicy`

值。

无说明。

`PermissionPolicy: { readonly AUTO: "auto"; readonly CONFIRM: "confirm"; readonly READONLY: "readonly"; }`

#### `PermissionHook`

接口。`interface PermissionHook`

无说明。

- `onPermission(sessionId: string, toolCall: ToolCall): MaybePromise<PermissionDecision | PermissionResult>`
- `evaluate?(sessionId: string, toolCall: ToolCall): MaybePromise<PermissionResult>` — When present the dispatcher prefers it so the deny reason reaches the model.

#### `PermissionResult`

接口。`interface PermissionResult`

无说明。

- `decision: PermissionDecision`
- `reason?: string`

#### `SessionHook`

接口。`interface SessionHook`

Observes the session lifecycle; the SDK logs and swallows errors thrown by these callbacks.

- `onStart?(sessionId: string): MaybePromise<void>`
- `onFinish?(sessionId: string): MaybePromise<void>`
- `onInterrupt?(sessionId: string, reason: string): MaybePromise<void>`
- `onClose?(sessionId: string): MaybePromise<void>`

#### `StreamHook`

接口。`interface StreamHook`

Observes one session's stream; the SDK logs and swallows errors thrown by these callbacks.

- `onChunk?(sessionId: string, chunk: string): MaybePromise<void>`
- `onEvent?(sessionId: string, event: StreamEvent): MaybePromise<void>`
- `onError?(sessionId: string, error: unknown): MaybePromise<void>`
- `onClose?(sessionId: string, reason: string | null): MaybePromise<void>`

#### `ToolExecutionHook`

接口。`interface ToolExecutionHook`

Extends tool execution; errors thrown by these callbacks fail the tool call.

- `before?(sessionId: string, toolCall: ToolCall): MaybePromise<ToolCall | undefined>` — May replace or refuse the call; returning `undefined` refuses it.
- `after?(sessionId: string, toolCall: ToolCall, result: ToolResult): MaybePromise<ToolResult | undefined>` — May replace the result; returning `undefined` keeps it.
- `takeover?(sessionId: string, toolCall: ToolCall): MaybePromise<ToolResult | undefined>` — Takes the call over only when a result is returned.

#### `READONLY_TOOLS`

值。

Read-only whitelist for the READONLY policy; desktop-only tool names are intentionally excluded.

`READONLY_TOOLS: ReadonlySet<string>`

#### `MUTATING_TOOLS`

值。

无说明。

`MUTATING_TOOLS: ReadonlySet<string>`

#### `decidePermission`

函数。

无说明。

`function decidePermission(policy: PermissionPolicy, toolName: string): PermissionDecision;`

#### `isMutatingTool`

函数。

无说明。

`function isMutatingTool(toolName: string): boolean;`

#### `isReadOnlyTool`

函数。

Whitelist classification (fail-closed): unknown names such as MCP or custom tools are not read-only.

`function isReadOnlyTool(toolName: string): boolean;`

#### `permissionPolicyFromKey`

函数。

无说明。

`function permissionPolicyFromKey(key: string | undefined): PermissionPolicy | undefined;`

### `src/agent.ts`

#### `AGENT_DEFAULTS`

值。

无说明。

```ts
AGENT_DEFAULTS: { readonly timeoutMs: 30000; readonly connectTimeoutMs: 10000; readonly eventQueueSize: 256; readonly maxSessions: 100; readonly streamProtocol: "auto"; readonly recoveryPolicy: "manual"; readonly recoveryMaxAttempts: 2; readonly recoveryMinBackoffMs: 500; readonly recoveryMaxBackoffMs: 5000; readonly autoRestartOnExecutionLoss: true; readon…
```

#### `AgentOptions`

接口。`interface AgentOptions`

无说明。

- `baseUrl: string`
- `flowId?: string`
- `apiKey?: string`
- `accessToken?: () => string | Promise<string>`
- `credentialHeaders?: Readonly<Record<string, string>>`
- `timeoutMs?: number`
- `connectTimeoutMs?: number`
- `eventQueueSize?: number`
- `maxSessions?: number`
- `maxSessionConcurrency?: number`
- `streamProtocol?: StreamProtocolValue`
- `recoveryPolicy?: RecoveryPolicyValue`
- `recoveryMaxAttempts?: number`
- `recoveryMinBackoffMs?: number`
- `recoveryMaxBackoffMs?: number`
- `autoRestartOnExecutionLoss?: boolean`
- `resumeEstablishTimeoutMs?: number`
- `streamIdleTimeoutMs?: number`
- `toolExecutionTimeoutMs?: number`
- `permissionPolicy?: PermissionPolicyValue`
- `permissionTimeoutMs?: number`
- `clientId?: string`
- `deviceId?: string`
- `clientType?: ClientType`
- `clientKind?: ClientKind` — Collaboration client kind reported in the environment hint; a worker passes its resolved type.
- `requestDefaults?: RequestDefaultsInput`
- `flowAdapter?: (request: ChatRequest) => ChatRequest | undefined` — Customizes every new-start request; attach/resume never invoke it.
- `streamHooks?: readonly StreamHook[]`
- `toolHooks?: readonly ToolExecutionHook[]`
- `permissionHooks?: readonly PermissionHook[]`
- `permissionHook?: PermissionHook` — Replaces the default permission gate; the policy then applies only to the tool catalog.
- `permissionSettings?: PermissionSettings | PermissionSettingsInit` — Additional rules for the default gate; its policy defaults to `permissionPolicy`.
- `workspace?: string` — Root directory for the builtin Shell, File and Search tools; defaults to the working directory.
- `enableBuiltinTools?: boolean` — Registers the builtin Shell, File and Search plugins.
- `enableMediaTools?: boolean` — Registers the document, image, audio and video understanding tools; defaults to `enableBuiltinTools`.
- `userInteractionHandler?: UserInteractionHandler` — Enables `ask_user` and `stdinPrompt` by answering structured questions to the user.
- `enableRequestUserAction?: boolean` — Registers `request_user_action`, which suspends the run until the user acts; off by default.
- `codeModeEnabled?: boolean` — Enables code mode for agent requests: the model then orchestrates the tools through `run_code` scripts instead of calling them directly. Defaults to `false`; a session overrides it with `codeModeOverride`.
- `browser?: BrowserSettingsInput` — Registers the `taiyiflow-in-chrome__` Chromium tools; absent or `disabled` registers none. The tools need the optional peer dependency `playwright-core` when first used.
- `skillSupplier?: SkillSupplier` — Supplies client skill packages for every new-start request when given with `skillManager`.
- `defaultSkillNames?: readonly string[]` — Skill names whose full body is supplied even when the request does not name them.
- `skillManager?: SkillManager` — Lets the builtin skill tools create, upload and delete skills.
- `allowedShellCommands?: readonly string[]` — Shell commands the builtin Shell plugin may run in addition to its own defaults.
- `shellCommandTimeoutMs?: number`
- `sessionHooks?: readonly SessionHook[]`
- `stateDirectory?: string` — Directory holding the persistent report outbox; results then survive a restart.
- `outbox?: InMemoryReportOutbox` — Replaces the default report outbox; mutually exclusive with `stateDirectory`.
- `onUnauthorized?: UnauthorizedHandler`
- `logger?: Logger`
- `telemetry?: Telemetry` — Receives spans and metrics; `taiyiflow-sdk/otel` adapts this to OpenTelemetry.

#### `ResolvedAgentOptions`

类型。

无说明。

```ts
type ResolvedAgentOptions = Omit<AgentOptions, keyof typeof AGENT_DEFAULTS | "baseUrl" | "flowId" | "requestDefaults" | "browser"> & { readonly baseUrl: string; readonly flowId: string | undefined; readonly requestDefaults: RequestDefaults; readonly browser: BrowserSettings | undefined; /** Absolute workspace root, with `~` expanded. */ readonly workspace: …
```

#### `resolveAgentOptions`

函数。

Validates the configuration and fills defaults; throws `ConfigurationError` on the first problem.

`function resolveAgentOptions(options: AgentOptions): ResolvedAgentOptions;`

#### `TaiyiAgent`

类。`class TaiyiAgent`

无说明。

- `options: ResolvedAgentOptions`
- `clientId: string`
- `deviceId: string`
- `rest: RestClient`
- `execution: ExecutionController`
- `protocol: StreamProtocolResolver`
- `sessions: SessionManager`
- `plugins: PluginManager`
- `tools: ToolDispatcher`
- `browserRuntime: BrowserRuntime | undefined` — Present only when browser tools were registered.
- `outbox: InMemoryReportOutbox`
- `toolReporter: ToolResultReporter`
- `toolCallRecords: ToolCallRecordClient`
- `suspendedTools: SuspendedToolCallClient`
- `checkpointAdapter: CheckpointToolResultsAdapter` — Internal: keeps the tool results of a paused run queued until the platform resumes it.
- `sessionGroups: SessionGroupClient`
- `models: ModelsClient`
- `skills: SkillClient`
- `memories: MemoryClient`
- `config: ConfigClient`
- `flowMetadataApi: FlowMetadataClient`
- `files: FileClient`
- `schedules: ScheduleClient`
- `collaborationTasks: CollaborationTaskClient`
- `mcpServers: McpServerClient`
- `intentions: IntentionClient`
- `clientDirectory: ClientDirectoryClient`
- `quotaCredits: QuotaCreditClient`
- `probes: PlatformProbeClient`
- `agentApps: AgentAppClient`
- `agentPlugins: AgentPluginClient`
- `workspace: string`
- `streamHooks: StreamHook[]`
- `sessionHooks: SessionHook[]`
- `toolHooks: ToolExecutionHook[]`
- `permissionHooks: PermissionHook[]`
- `clientToolGroups: Readonly<Record<string, readonly unknown[]>>` — Worker-only: platform MCP tools bound per server name alongside the local group.
- `fileDelivery: FileDelivery | undefined` — Worker-only: task output delivery ledger (deliver_file); undefined outside the Worker.
- `extraClientInstructions: string | (() => string) | undefined` — Extra text sent in clientInstructions with every request; the server places it in the system prompt. A function is evaluated when each request is built, so it sees changes made since.
- `platformMcp: PlatformMcpConnector | undefined` — Worker-only: connects the platform's via-client MCP servers for a flow.
- `constructor(options: AgentOptions)`
- `notifications(): NotificationClient`
- `reconcileDeadLetters(init?: ` — Resolves dead-letter outbox entries against the platform's tool call records; never replays.
- `flushResumeReports(): Promise<void>` — Resumes the persisted checkpoint submissions of this flow without executing any tool. A session already registered for an entry keeps the entry for its own recovery.
- `sessionStatus(sessionId: string): Promise<Record<string, unknown> | undefined>` — Internal: the raw session status, or `undefined` when the platform has no such session.
- `renameSession(sessionId: string, sessionName: string): Promise<void>` — Internal: names a platform session; failures propagate to the caller.
- `newSessionId(): Promise<string>` — Internal: a session id assigned by the platform, used when a restart loses the old session.
- `get eventQueueSize(): number`
- `get logger(): Logger`
- `get requestDefaults(): RequestDefaults`
- `createSession(init?: CreateSessionOptions): AgentSession` — Throws `ConfigurationError` once the agent is closed.
- `onStream(hook: StreamHook): this`
- `onLifecycle(hook: SessionHook): this`
- `onToolExecution(hook: ToolExecutionHook): this`
- `onPermission(hook: PermissionHook): this`
- `registerTool(name: string, handler: ToolHandler, init?: Parameters<PluginManager["register"]>[2]): this` — Registers a client tool the platform may call back on this agent.
- `bindSessionOwner(flowId: string, sessionId: string, owner: string): void` — Binds a session of `flowId` to an owner key; its workspace is then shared with the owner's other sessions.
- `workspaceFor(flowId: string, sessionId: string): string` — Per-session directory under the workspace root; the directory is created on demand.
- `close(): Promise<void>` — Idempotent; interrupts every session and refuses further requests.
- `resolveFlowId(): Promise<string>` — The configured flow, or the platform default when `flowId` was omitted.
- `getServiceConfig(init?: ` — Caches the platform configuration; a failed read is not retried for 30 seconds unless refreshed.
- `checkExecutionConcurrency(starting: AgentSession): boolean` — Internal: enforces the concurrent-execution quota when a session starts a run.
- `recheckExecutionConcurrency(starting: AgentSession): Promise<void>` — Internal: re-checks the quota once the platform limit has been read.
- `openStream(request: ChatRequest, signal: AbortSignal): Promise<AsyncIterable<StreamEvent>>` — Internal: opens the dialog stream; AUTO falls back from WebSocket to SSE on a failed connection.
- `newStreamWatchdog(): StreamIdleWatchdog` — Internal: one idle watchdog per stream.
- `supportSuspend(): Promise<boolean>` — Whether the platform can resume a suspended run; an unreadable configuration reads as false.
- `getFlowMetadata(flowId: string): Promise<FlowMetadata>` — Internal: caches the feature view of one flow.
- `prepareToolSupply(session: AgentSession, request: ChatRequest): Promise<void>` — Internal: binds the client tool supply to a new-start request, or replays the run's snapshot for attach/resume. Client tools reach the model only through `client_mcp_servers.local`; `available_tools` then lists their `c_local_` names.
- `dispatchToolEvent(session: AgentSession, event: StreamEvent, flowId: string): Promise<void>` — Internal: executes one tool event and reports its result over REST.

### `src/environment-hint.ts`

#### `CLIENT_KINDS`

值。

协作端类型：Worker 按凭证形态传入（主体凭证 assistant、人类账号 text、其余 agentbot），其他调用方不传。

`CLIENT_KINDS: readonly ["assistant", "agentbot", "text"]`

#### `ClientKind`

类型。

无说明。

`type ClientKind = (typeof CLIENT_KINDS)[number];`

#### `ENVIRONMENT_TWEAK_KEY`

值。

客户端环境提示：随新发起的流请求放在 tweaks.taiyiflow_environment 里，让服务端模型知道 客户端的操作系统、架构与可用工具。格式与桌面端、CLI 一致。

`ENVIRONMENT_TWEAK_KEY = "taiyiflow_environment"`

#### `applyEnvironmentHint`

函数。

进程内只探测一次工具；调用方自带的同名键会被覆盖。

```ts
function applyEnvironmentHint(request: ChatRequest, workingDir: string, clientKind?: ClientKind | undefined): Promise<void>;
```

#### `buildEnvironmentHint`

函数。

无说明。

```ts
function buildEnvironmentHint(workingDir: string | undefined, toolsInline: string, clientKind?: ClientKind | undefined): string;
```

### `src/session.ts`

#### `AgentSession`

类。`class AgentSession`

无说明。

- `toolHooks: readonly ToolExecutionHook[]` — Internal: session-level hooks, applied after the agent-level ones.
- `permissionHooks: readonly PermissionHook[]`
- `constructor(agent: TaiyiAgent, sessionId: string, hooks?: SessionHooks)`
- `get codeModeOverride(): CodeModeOverride` — Overrides the agent-level `codeModeEnabled` for the agent requests of this session: `"on"`/`"off"` force the mode, `undefined` follows the agent default.
- `set codeModeOverride(value: CodeModeOverride)`
- `get sessionId(): string`
- `get state(): SessionStateValue`
- `get runContext(): RunContext`
- `get droppedHeartbeats(): number`
- `get toolExecutionObserved(): boolean` — Whether the current run received a tool event, executed or not.
- `approve(callId: string): boolean` — Approves a pending ASK decision; unknown or already decided calls return `false`.
- `deny(callId: string, reason?: string): boolean`
- `chat(message: string | ChatRequest, options?: ChatOptions): SessionStream` — Starts a run and returns its event stream; the run starts immediately, before iteration.
- `attach(): SessionStream` — Re-attaches to the active run; nothing is replayed and no new execution is created.
- `resume(checkpoint?: ResumableCheckpoint): Promise<SessionStream>` — Resumes the given checkpoint, or discovers one for this session. No new execution is created; a checkpoint waiting for external tool results cannot be resumed here.
- `recoverReport(entry: OutboxEntry): Promise<SessionStream | undefined>` — Resumes a stored checkpoint tool-results report without executing any tool. Resolves to `undefined` once the platform is found to already hold the results.
- `retry(): SessionStream` — Starts a new run continuing the previous input; never replays the old run.
- `repeat(): Promise<SessionStream>` — Starts a new run with the previous input; a paused or suspended run is cancelled first.
- `pause(): Promise<AgentLoopControlResult>` — Asks the platform to pause the run and stops in-flight tools once it confirms the pause.
- `cancel(): Promise<AgentLoopControlResult>` — Asks the platform to cancel the run, then stops it locally.
- `attachWaiting(runId: string): this` — Passively adopts a platform-confirmed waiting run after a restart. Requires a fresh session; no stream is opened and nothing is replayed, while `cancel()` still reaches the server.
- `wait(init?: ` — Resolves true once the current run settled, false when `timeoutMs` elapsed first. An aborted `signal` rejects with the runtime `AbortError`.
- `interrupt(): Promise<void>` — Cancels local resources only; the platform run is not told to stop.
- `close(): Promise<void>` — Idempotent.
- `produce(stream: SessionStream): Promise<void>` — Internal: drives one run and feeds the session queue; never rejects.
- `notePendingResult(callId: string, payload: Record<string, unknown>): void` — Internal: a tool result awaits its platform acknowledgement until its report settles.
- `settlePendingResult(callId: string): void` — Internal: the report reached a terminal state, so the result no longer needs a resume.
- `markRecoveryUnsafe(): void` — Internal: a tool result could not be persisted, so automatic recovery must not continue.
- `rebindSessionId(resolvedId: string): void` — Internal: the session manager re-keys the session when the platform assigns its own id.
- `get isConcurrencyPending(): boolean` — Internal: whether the session still awaits its asynchronous concurrency check.
- `admit(): void` — Internal: cleared once the asynchronous concurrency check has admitted the run.
- `noteToolCall(event: StreamEvent): boolean` — Internal: marks the tool call observed before any concurrent work can run.
- `endToolCall(): void` — Internal: leaves `tool_calling` once a dispatch settled.
- `get toolAbortSignal(): AbortSignal` — Internal: aborted when the run's tool dispatches must stop.
- `get toolCancellationRequested(): boolean` — Internal: the server voided unfinished calls (pause or cancellation checkpoint).
- `get acceptsToolResult(): boolean` — Internal: false once the run can no longer accept a tool result.
- `notifyStreamError(error: unknown): Promise<void>` — Internal: the agent reports a failed tool result here.

#### `SessionEventQueue`

类。`class SessionEventQueue`

Bounded per-stream buffer. Real events apply backpressure to the producer; heartbeats are dropped first.

- `capacity: number`
- `droppedHeartbeats: number`
- `constructor(capacity: number, logger: Logger)`
- `putEvent(event: StreamEvent): Promise<boolean>` — Resolves false when the stream was interrupted while waiting for room.
- `close(reason: string): Promise<boolean>`
- `fail(error: unknown): Promise<boolean>`
- `get(): Promise<QueueItem>`
- `interrupt(): void`
- `closeNowait(reason: string): void` — Appends the terminal marker after queued events so an interrupt never swallows unread ones.

#### `SessionManager`

类。`class SessionManager`

无说明。

- `maxSessions: number`
- `resumeLeases: ResumeLeaseRegistry` — In-process resume leases: one owner per session/checkpoint key.
- `constructor(agent: TaiyiAgent, maxSessions: number)`
- `create(init?: CreateSessionOptions): AgentSession`
- `register(session: AgentSession): void`
- `get(sessionId: string): AgentSession | undefined`
- `updateId(previousId: string, resolvedId: string, session: AgentSession): void`
- `remove(session: AgentSession): void`
- `executingCount(excluding?: AgentSession, admittedOnly?: boolean): number`
- `interruptAll(): Promise<void>`
- `get activeSessionCount(): number`

#### `SessionStream`

类。`class SessionStream implements AsyncIterable<StreamEvent>`

The single event stream of one run; iterating it consumes the session's bounded queue.

- `notifyStart: boolean`
- `constructor(session: AgentSession, queue: SessionEventQueue, notifyStart: boolean)`
- `[Symbol.asyncIterator](): AsyncGenerator<StreamEvent, void, undefined>`
- `wait(timeoutMs?: number): Promise<boolean>` — Resolves true once the run has settled, false when `timeoutMs` elapsed first.
- `close(): Promise<void>` — Interrupts the run locally; the event stream then ends.
- `start(): void` — The SDK owns the producer; it never rejects.

#### `ResumeLeaseRegistry`

类。`class ResumeLeaseRegistry`

One owner per checkpoint key, owner-matched release, and takeover of expired leases.

- `constructor(defaultTtlMs?: number)`
- `tryAcquire(key: string, owner: string, ttlMs?: number): boolean`
- `release(key: string, owner: string): void`

#### `ChatOptions`

接口。`interface ChatOptions`

无说明。

- `tweaks?: Readonly<Record<string, unknown>>`
- `files?: readonly string[]`
- `requestType?: "ask" | "agent" | "plan"`
- `signal?: AbortSignal` — Aborting interrupts the run locally: the event stream ends without throwing.

#### `CreateSessionOptions`

接口。`interface CreateSessionOptions extends SessionHooks`

无说明。

- `sessionId?: string` — Defaults to a random UUID.

#### `SessionHooks`

接口。`interface SessionHooks`

无说明。

- `streamHooks?: readonly StreamHook[]`
- `sessionHooks?: readonly SessionHook[]`
- `toolHooks?: readonly ToolExecutionHook[]`
- `permissionHooks?: readonly PermissionHook[]`
- `codeModeOverride?: CodeModeOverride` — Initial value of the session's `codeModeOverride`; the agent default when omitted.

#### `EXECUTING_STATES`

值。

无说明。

`EXECUTING_STATES: ReadonlySet<string>`

### `src/models/constants.ts`

#### `CLIENT_TYPES`

值。

无说明。

`CLIENT_TYPES: readonly ["web", "device", "cli", "desktop"]`

#### `ClientType`

类型。

无说明。

`type ClientType = (typeof CLIENT_TYPES)[number];`

#### `CloseCode`

值。

无说明。

```ts
CloseCode: { readonly NORMAL: 1000; readonly SERVICE_RESTART: 1012; readonly INVALID_PATH: 4000; readonly AUTH_FAILED: 4001; readonly INVALID_FIRST_FRAME: 4002; readonly PERMISSION_DENIED: 4003; readonly FLOW_UNAVAILABLE: 4004; readonly SESSION_CONFLICT: 4009; readonly SESSION_CONCURRENCY_EXCEEDED: 4029; }
```

#### `EventType`

值。

无说明。

```ts
EventType: { readonly MESSAGE: "message"; readonly HEARTBEAT: "heartbeat"; readonly ERROR: "error"; readonly CLOSE: "close"; readonly CUSTOM: "custom"; readonly BYTES: "bytes"; readonly TOOL_CALL: "tool_call"; readonly FILE_WRITTEN: "file_written"; readonly CLIENT_TOOL: "client_tool"; readonly MCP_TOOL: "mcp_tool"; readonly BUILT_IN: "built_in"; }
```

#### `EXECUTION_MODES`

值。

无说明。

`EXECUTION_MODES: readonly ["start", "attach", "resume"]`

#### `ExecutionMode`

类型。

无说明。

`type ExecutionMode = (typeof EXECUTION_MODES)[number];`

#### `REQUEST_TYPES`

值。

无说明。

`REQUEST_TYPES: readonly ["ask", "agent", "plan"]`

#### `RequestType`

类型。

无说明。

`type RequestType = (typeof REQUEST_TYPES)[number];`

#### `RecoveryPolicy`

值。

无说明。

`RecoveryPolicy: { readonly MANUAL: "manual"; readonly AUTO: "auto"; }`

#### `SessionState`

值。

无说明。

```ts
SessionState: { readonly IDLE: "idle"; readonly CONNECTING: "connecting"; readonly STREAMING: "streaming"; readonly TOOL_CALLING: "tool_calling"; readonly PAUSING: "pausing"; readonly PAUSED: "paused"; readonly RESUMING: "resuming"; readonly CANCELLED: "cancelled"; readonly DISCONNECTED: "disconnected"; readonly RESTARTING: "restarting"; readonly DONE: "don…
```

#### `StreamProtocol`

值。

无说明。

`StreamProtocol: { readonly AUTO: "auto"; readonly SSE: "sse"; readonly WEBSOCKET: "websocket"; }`

#### `describeClose`

函数。

无说明。

`function describeClose(code: number, reason?: string | null): string;`

#### `isErrorCloseCode`

函数。

无说明。

`function isErrorCloseCode(code: number): boolean;`

### `src/models/chat-request.ts`

#### `MAX_RELATION_SESSIONS`

值。

无说明。

`MAX_RELATION_SESSIONS = 5`

#### `REQUEST_OPTION_FIELDS`

值。

Request-option fields replayed by retry/repeat/restart; identity and run-correlation fields are excluded.

```ts
REQUEST_OPTION_FIELDS: readonly ["requestType", "inputType", "outputType", "model", "reasoning", "thinkingEffort", "internetSearch", "knowledgeScopes", "knowledgeDocs", "agentAutoLoopEnabled", "agentAutoLoopMaxRounds", "imageGenerationEnabled", "groupId", "relationSessions", "clientInstructions", "agentAppId", "agentAppOwnerId", "clientContextDir", "longTer…
```

#### `ChatRequest`

类型。

无说明。

`type ChatRequest = ReturnType<typeof chatRequestModel.fromWire>;`

#### `ChatRequestWire`

类型。

无说明。

`type ChatRequestWire = ReturnType<typeof chatRequestModel.toWire>;`

#### `copyRequestOptions`

函数。

无说明。

`function copyRequestOptions(target: ChatRequest, source: ChatRequest): void;`

#### `normalizeRelationSessions`

函数。

Strip blanks, dedupe in order, cap at 5, and collapse an empty result so the wire omits the field.

`function normalizeRelationSessions(value: readonly string[] | undefined): string[] | undefined;`

### `src/models/request-defaults.ts`

#### `ImageGeneration`

值。

无说明。

`ImageGeneration: { readonly AUTO: "auto"; readonly ON: "on"; readonly OFF: "off"; }`

#### `RequestDefaults`

接口。`interface RequestDefaults extends Omit<RequestDefaultsInput, "relationSessions">`

无说明。

- `inputType: string`
- `outputType: string`
- `autoLoopEnabled: boolean`
- `imageGeneration: ImageGeneration`
- `relationSessions: readonly string[]`

#### `RequestDefaultsInput`

接口。`interface RequestDefaultsInput`

无说明。

- `requestType?: RequestType`
- `inputType?: string`
- `outputType?: string`
- `model?: string`
- `reasoning?: boolean`
- `internetSearch?: boolean`
- `knowledgeScopes?: string[] | string`
- `knowledgeDocs?: string[] | string`
- `autoLoopEnabled?: boolean`
- `autoLoopMaxRounds?: number`
- `imageGeneration?: ImageGeneration`
- `groupId?: string`
- `relationSessions?: readonly string[]`
- `agentAppId?: string`
- `agentAppOwnerId?: string`
- `clientContextDir?: string`
- `longTermMemoryEnabled?: boolean`
- `crossSessionMemoryEnabled?: boolean`

#### `applyRequestDefaults`

函数。

无说明。

`function applyRequestDefaults(defaults: RequestDefaults, request: ChatRequest): void;`

#### `resolveRequestDefaults`

函数。

Agent-level defaults filled into every new start request when the caller leaves the field unset.

`function resolveRequestDefaults(input?: RequestDefaultsInput): RequestDefaults;`

### `src/models/run.ts`

#### `RunContext`

类。`class RunContext`

无说明。

- `runId: string | undefined`
- `checkpointId: string | undefined`
- `checkpointVersion: number | undefined`
- `afterEventId: string | undefined`
- `executionAttemptId: string | undefined`
- `lastInputValue: string | undefined`
- `lastTweaks: Record<string, unknown>`
- `lastInputFiles: string[]`
- `requestType: RequestType | undefined`
- `recoveryGeneration: number`
- `persisted: boolean`
- `lastRequest: ChatRequest | undefined`
- `optionsSnapshot: ChatRequest | undefined`
- `availableTools: unknown[] | undefined`
- `clientMcpServers: Record<string, unknown> | string | undefined` — Finalized client_mcp_servers snapshot replayed by attach/resume recovery and retry/repeat.
- `clientSkillPackages: Record<string, unknown>[]`
- `requestedSkillNames: string[]`
- `skillDiagnostics: string[]`
- `waitingCallIds: string[]` — Observation-only suspension tracking; never fed back into resume requests or recovery decisions.
- `uncertainCallIds: string[]`
- `snapshotRunStatus: string | undefined` — Authoritative run state from the attach run_snapshot.
- `snapshotCheckpointResumable: boolean`
- `snapshotConsumed: boolean`
- `networkFreezeSeen: boolean`
- `retryAfterHintSeconds: number | undefined`
- `constructor(init?: Readonly<Partial<RunContext>>)`
- `begin(request: ChatRequest): void`
- `nextRecoveryGeneration(): number`
- `updateControl(result: AgentLoopControlResult, expectedGeneration: number): boolean`
- `updateCheckpoint(checkpoint: ResumableCheckpoint, expectedGeneration: number): boolean`
- `adoptExecution(runId: string | undefined, executionAttemptId: string | undefined, expectedGeneration: number): boolean`
- `update(event: StreamEvent): void`
- `get hasOutstandingSuspensions(): boolean`
- `get isSnapshotResumable(): boolean` — True when the attach run_snapshot proved the run is frozen at a ready, auto-resumable checkpoint.
- `consumeNetworkFreeze(): void` — Consume the freeze fact: it drove one DISCONNECTED settlement; a later freeze re-arms it.
- `noteRetryAfterHint(seconds: number): void`
- `consumeSnapshot(): void` — Mark the attach snapshot consumed: a resume/restart has begun, so its terminal close is authoritative.
- `adoptWaitingRun(runId: string): boolean` — Adopt a platform-confirmed waiting freeze while no run identity is known locally.

#### `ResumableCheckpoint`

类型。

无说明。

`type ResumableCheckpoint = ReturnType<typeof resumableCheckpointModel.fromWire>;`

#### `AgentLoopControlResult`

类型。

无说明。

`type AgentLoopControlResult = ReturnType<typeof agentLoopControlResultModel.fromWire>;`

#### `hasUncertainSideEffects`

函数。

无说明。

`function hasUncertainSideEffects(checkpoint: ResumableCheckpoint): boolean;`

### `src/models/stream-event.ts`

#### `StreamEvent`

类。`class StreamEvent`

无说明。

- `event: string`
- `data: unknown`
- `extra: Readonly<Record<string, unknown>>`
- `constructor(init: StreamEventInit)`
- `static fromWire(value: unknown): StreamEvent`
- `toWire(): StreamEventWire`
- `isType(eventType: EventType): boolean`
- `get isMessage(): boolean`
- `get isHeartbeat(): boolean`
- `get isError(): boolean`
- `get isClose(): boolean`
- `get isTool(): boolean`
- `get messageText(): string | undefined`
- `get isSplitAssistantMessage(): boolean` — Backend segment-split signal: the previous AI message ends here and later chunks belong to a new one.
- `get errorMessage(): string | undefined`
- `get errorType(): string | undefined`
- `get messageName(): string | undefined` — Named control message (`data.name`), e.g. checkpoint/waiting events.
- `get isCheckpointCreated(): boolean`
- `get checkpointPauseReason(): string | undefined`
- `get isUserPauseCheckpoint(): boolean` — Checkpoint of a run that stays paused until the user explicitly resumes it.
- `get isToolSuspendCheckpoint(): boolean` — Checkpoint frozen while tool calls wait for external final results.
- `get checkpointStatus(): string | undefined`
- `get isNetworkFreezeRequested(): boolean` — Server-initiated network freeze (graceful shutdown); a user pause is never a freeze.
- `get isNetworkResumableCheckpoint(): boolean` — Checkpoint of a network-frozen run that stays auto-resumable; a missing flag stays conservative.
- `get retryAfterSeconds(): number | undefined` — `retry_after` seconds hint of a freeze/checkpoint event; only a lower bound for the client's own backoff.
- `get isAgentLoopWaiting(): boolean` — Resume reached a checkpoint whose tool results are not all in yet.
- `get toolCallStatus(): Readonly<Record<string, unknown>> | undefined` — `tool_call_status` message payload (`data.tool_call`).
- `get isRunSnapshot(): boolean` — The authoritative run state (run_status + latest checkpoint) delivered on attach.
- `get runStatus(): string | undefined`
- `get snapshotCheckpoint(): Readonly<Record<string, unknown>> | undefined`

#### `StreamEventInit`

接口。`interface StreamEventInit`

无说明。

- `event: string`
- `data?: unknown`
- `extra?: Readonly<Record<string, unknown>>`

#### `StreamEventWire`

类型。

无说明。

`type StreamEventWire = ReturnType<typeof streamEventModel.toWire>;`

### `src/models/tool.ts`

#### `ApprovalTally`

类型。

Multi-approver tally snapshot; absent on a call means any-mode.

`type ApprovalTally = ReturnType<typeof approvalTallyModel.fromWire>;`

#### `SuspendedToolResultItem`

类型。

One final-result backfill entry; `callId` and `correlationId` are mutually exclusive locators.

`type SuspendedToolResultItem = ReturnType<typeof suspendedToolResultItemModel.fromWire>;`

#### `SuspendedToolResultSubmitResult`

类型。

Response of `POST /run/sessions/{sid}/tool-results`.

`type SuspendedToolResultSubmitResult = ReturnType<typeof suspendedToolResultSubmitResultModel.fromWire>;`

#### `ToolCall`

类型。

无说明。

`type ToolCall = ReturnType<typeof toolCallModel.fromWire>;`

#### `ToolCallWire`

类型。

无说明。

`type ToolCallWire = ReturnType<typeof toolCallModel.toWire>;`

#### `ToolDecisionResult`

类型。

Response of `POST /run/tool-calls/{run}/{call}/decisions`.

`type ToolDecisionResult = ReturnType<typeof toolDecisionResultModel.fromWire>;`

#### `ToolResult`

类型。

无说明。

`type ToolResult = ReturnType<typeof toolResultModel.fromWire>;`

#### `ToolResultWire`

类型。

无说明。

`type ToolResultWire = ReturnType<typeof toolResultModel.toWire>;`

#### `ToolSuspendAck`

类型。

Server acknowledgement of a suspension report.

`type ToolSuspendAck = ReturnType<typeof toolSuspendAckModel.fromWire>;`

#### `ToolSuspendPayload`

类型。

Client tool suspension declaration. `resultToken` must never be logged or persisted.

`type ToolSuspendPayload = ReturnType<typeof toolSuspendPayloadModel.fromWire>;`

#### `WaitingToolCall`

类型。

Suspended tool call view; secrets are already stripped by the platform.

`type WaitingToolCall = ReturnType<typeof waitingToolCallModel.fromWire>;`

#### `isSuspend`

函数。

无说明。

`function isSuspend(toolResult: ToolResult): boolean;`

#### `toolCallArguments`

函数。

无说明。

`function toolCallArguments(toolCall: ToolCall): Readonly<Record<string, unknown>>;`

### `src/models/service-config.ts`

#### `ServiceConfig`

类。`class ServiceConfig`

无说明。

- `constructor(raw: unknown)`
- `get raw(): Record<string, unknown>`
- `get streamProtocol(): string | undefined`
- `defaultFlowId(): string`
- `documentFlowId(): string`
- `imageFlowId(): string`
- `audioFlowId(): string`
- `videoFlowId(): string`
- `get documentExtensions(): readonly string[]`
- `get maxFileSizeUpload(): number | undefined`
- `get maxFileSizeBytes(): number | undefined`
- `get onceMaxFileCount(): number | undefined`
- `get maxParallelismSubtask(): number | undefined` — Server subtask parallelism quota; undefined when absent, 0 disables run_subtask.
- `get clientMaxSessionConcurrency(): number` — 0 blocks new chats; negative values pass through (the guard treats them as unlimited).
- `get agentAutoLoopMaxRounds(): number | undefined`
- `get maxInputTokens(): number | undefined` — Server-authoritative input budget; accessor only, never sent back to the platform.
- `get ontology(): boolean`
- `get supportSuspend(): boolean` — `feature_flags.support_suspend`; anything but an explicit true reads as false.
- `get ssoLoginUrl(): string | undefined`
- `get license(): LicenseSummary | undefined`

#### `LicenseSummary`

接口。`interface LicenseSummary`

无说明。

- `startTime: Date | undefined`
- `endTime: Date | undefined`
- `userLimit: number`
- `userCount: number`
- `terminalLimit: number`
- `expired: boolean`
- `licensed: boolean`

### `src/models/flow-metadata.ts`

#### `FlowMetadata`

类。`class FlowMetadata`

无说明。

- `id: string | undefined`
- `ownerAppId: string | undefined`
- `name: string | undefined`
- `description: string | undefined`
- `enabled: boolean | undefined`
- `isChat: boolean | undefined`
- `maxInputTokens: number | undefined`
- `welcomeMessage: string | undefined`
- `favicon: string | undefined`
- `logo: string | undefined`
- `avatar: string | undefined`
- `aiName: string | undefined`
- `features: readonly string[]`
- `questions: readonly string[]`
- `knowledges: Readonly<Record<string, unknown>>[]`
- `subHead: string | undefined`
- `customFields: unknown`
- `shadowFlows: readonly unknown[]`
- `additionalProperties: Readonly<Record<string, unknown>>` — Response fields outside the known set, kept for forward compatibility.
- `static fromWire(value: unknown): FlowMetadata`
- `get raw(): Record<string, unknown>`
- `supports(feature: string): boolean`

### `src/plugins/manager.ts`

#### `PluginManager`

类。`class PluginManager`

无说明。

- `constructor(logger?: Logger)`
- `register(toolName: string, handler: ToolHandler, init?: `
- `maxToolExecutionTimeMs(): number | undefined`
- `getDefinition(toolName: string): ToolDefinition | undefined`
- `get definitions(): readonly ToolDefinition[]`
- `automaticTools(metadata: FlowFeatures | undefined, requestMode: string | undefined, allowedTools: ReadonlySet<string> | undefined, permissionPolicy: Permission…` — Tools offered to the model when the caller did not list them explicitly.
- `explicitTools(requested: readonly unknown[] | undefined, metadata: FlowFeatures | undefined, requestMode: string | undefined, allowedTools: ReadonlySet<string>…` — Keeps caller-listed tools, replacing bare local names with their definitions.
- `registerCloseable(plugin: CloseablePlugin): void`
- `registerSessionCleanup(cleanup: SessionCleanup): void`
- `registerSessionFinish(finish: SessionCleanup): void`
- `finishSession(sessionId: string): Promise<void>` — Notifies plugins that a session reached a terminal state; it may still be closed later.
- `closeSession(sessionId: string): Promise<void>`
- `unregister(toolName: string): void`
- `hasHandler(toolName: string): boolean`
- `get toolNames(): ReadonlySet<string>`
- `execute(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult>`
- `close(): Promise<void>`

#### `ToolDefinition`

类。`class ToolDefinition`

无说明。

- `name: string`
- `description: string`
- `inputSchema: Readonly<Record<string, unknown>>`
- `requiredFeature: string | undefined`
- `constructor(name: string, description: string, inputSchema: Readonly<Record<string, unknown>>, requiredFeature?: string, extras?: Readonly<Record<string, unkno…`
- `toJSON(): Record<string, unknown>`

#### `toolDefinition`

函数。

无说明。

```ts
function toolDefinition(name: string, description: string, properties: Readonly<Record<string, unknown>>, init?: { readonly required?: readonly string[]; readonly feature?: string; /** Additional wire fields of the definition, such as `waiting_for_response`. */ readonly extras?: Readonly<Record<string, unknown>>; }): ToolDefinition;
```

#### `CloseablePlugin`

接口。`interface CloseablePlugin`

无说明。

- `close(): Promise<void>`

#### `FlowFeatures`

接口。`interface FlowFeatures`

Flow capability view used to hide tools the platform does not support.

- `supports(feature: string): boolean`

#### `SessionCleanup`

类型。

无说明。

`type SessionCleanup = (sessionId: string) => MaybePromise<void>;`

#### `ToolExecutionContext`

接口。`interface ToolExecutionContext`

Identity and limits of one tool invocation; passed to every handler.

- `sessionId: string`
- `runId?: string`
- `taskId?: string`
- `requestMode?: string`
- `flowId?: string`
- `messageId?: string`
- `chatRequest?: ChatRequest`
- `allowedTools?: ReadonlySet<string>`
- `workspace?: string` — Absolute path of the workspace; handlers must confine file access to it.
- `cancellationRequested?: () => boolean`
- `signal?: AbortSignal` — Aborts when the run is cancelled or interrupted; long operations should stop and release.
- `capabilities?: Readonly<Record<string, unknown>>`
- `dispatchScriptCall?: (call: ToolCall) => Promise<ToolResult>` — Internal: present on a `run_code` call; runs one script tool call through the same dispatch chain with the confirmation already granted to the script.

#### `ToolHandler`

类型。

Returns a `ToolResult`, or any value which is reported as a successful result.

`type ToolHandler = (context: ToolExecutionContext, call: ToolCall) => MaybePromise<ToolResult | unknown>;`

### `src/plugins/workspace.ts`

#### `WorkspaceAudit`

类。`class WorkspaceAudit`

Bounded workspace metadata baseline for best-effort artifact discovery. The audit keeps metadata only: it is not a transaction log and offers no rollback. Hitting a scan limit or observing a concurrent mutation marks the result incomplete instead of presenting a partial scan as an empty change set.

- `constructor(root: string | undefined, limits?: AuditLimits)`
- `root: string`
- `captureBaseline(sessionId: string | undefined, runId: string | undefined): WorkspaceScan` — Get or lazily create the metadata baseline of a session/run bucket.
- `diffAndRefresh(sessionId: string | undefined, runId: string | undefined, baseline: WorkspaceScan, declaredPaths?: readonly string[]): AuditResult` — Diff the workspace against a baseline and refresh that bucket's baseline. Declared paths are excluded from scan-generated changes; fingerprints deduplicate overlapping scans in the same session/run without hiding later, different revisions.
- `clear(sessionId?: string, runId?: string): void` — Clear one bucket, or every in-memory baseline when both identifiers are undefined.
- `markSnapshot(sessionId: string | undefined, filePath: string | undefined): void` — Record that this session's agent wrote or declared a path. Scan-discovered edits are attributed to the session only when such a snapshot exists.
- `hasSnapshot(sessionId: string | undefined, filePath: string | undefined): boolean`
- `clearSession(sessionId: string | undefined): void` — Release every in-memory state of one finished session.

#### `IGNORED_DIRECTORIES`

值。

无说明。

`IGNORED_DIRECTORIES: ReadonlySet<string>`

#### `AuditLimits`

接口。`interface AuditLimits`

无说明。

- `maxDepth?: number`
- `maxEntries?: number`
- `maxScanMs?: number`
- `maxHashes?: number`
- `maxHashBytes?: number`

#### `AuditResult`

接口。`interface AuditResult`

Diff output; `complete: false` always comes with one or more degradation reasons.

- `complete: boolean`
- `degradationReasons: readonly string[]`
- `changes: readonly WorkspaceChange[]`
- `scannedEntries: number`

#### `FileMetadata`

接口。`interface FileMetadata`

无说明。

- `size: number`
- `mtime: number`

#### `WorkspaceChange`

接口。`interface WorkspaceChange`

无说明。

- `type: "create" | "edit" | "delete"`
- `path: string`
- `size: number | undefined`
- `mtime: number | undefined`
- `sha256: string | undefined`

#### `WorkspaceScan`

接口。`interface WorkspaceScan`

A complete or explicitly degraded scan; a degraded scan never exposes entries.

- `complete: boolean`
- `degradationReasons: readonly string[]`
- `entries: ReadonlyMap<string, FileMetadata>`
- `scannedEntries: number`

### `src/plugins/builtin.ts`

#### `registerBuiltinPlugins`

函数。

Registers the Shell, File and Search plugins; every tool stays inside `sandboxRoot`. The media understanding tools are added when a REST client is supplied.

```ts
function registerBuiltinPlugins(manager: PluginManager, sandboxRoot: string, allowedShellCommands?: readonly string[], init?: BuiltinPluginsInit, rest?: RestClient): void;
```

#### `BuiltinPluginsInit`

接口。`interface BuiltinPluginsInit`

无说明。

- `shellCommandTimeoutMs?: number`
- `logger?: Logger`
- `enableMedia?: boolean` — Enables the media understanding tools when `rest` is given.
- `userInteractionHandler?: UserInteractionHandler` — Enables `ask_user` and `stdinPrompt`; both stay unavailable without it.
- `metadataProvider?: () => Promise<FlowMetadata>` — Enables `session_context`, which returns the provider's Flow metadata.

### `src/plugins/schedule.ts`

#### `ScheduleRoute`

类。`class ScheduleRoute`

Trusted routing identity stamped onto schedule calls. Without it the platform dispatches schedule tasks to the user's desktop client by default.

- `clientType: string | undefined`
- `clientId: string | undefined`
- `deviceId: string | undefined`
- `principalId: string | undefined`
- `constructor(init?: `
- `static worker(clientId: string | undefined, deviceId: string | undefined): ScheduleRoute` — Route of a collaboration worker connection (client type maps to cli).
- `get isComplete(): boolean`
- `query(): Record<string, string>`

#### `ScheduleTools`

类。`class ScheduleTools`

无说明。

- `constructor(rest: RestClient, route?: ScheduleRoute | undefined)`
- `list(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult>`
- `create(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult>`
- `update(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult>`
- `delete(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult>`
- `toggle(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult>`
- `runs(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult>`
- `static register(plugins: PluginManager, rest: RestClient, route?: ScheduleRoute): ScheduleTools`

### `src/plugins/files.ts`

#### `FilePlugin`

类。`class FilePlugin`

`read_file`, `write_file`, `file_edit` and `list_files`, confined to a workspace root.

- `root: string`
- `maxFileBytes: number`
- `constructor(sandboxRoot: string, init?: FilePluginOptions)`
- `readFile(call: ToolCall, init?: FilePluginCallOptions): Promise<ToolResult>`
- `writeFile(call: ToolCall, init?: FilePluginCallOptions): Promise<ToolResult>`
- `editFile(call: ToolCall, init?: FilePluginCallOptions): Promise<ToolResult>`
- `listFiles(call: ToolCall, init?: FilePluginCallOptions): Promise<ToolResult>`
- `static register(manager: PluginManager, sandboxRoot: string, init?: FilePluginOptions): FilePlugin`

#### `FilePluginOptions`

接口。`interface FilePluginOptions`

无说明。

- `maxFileBytes?: number`
- `workspaceAudit?: WorkspaceAudit`

#### `FilePluginCallOptions`

接口。`interface FilePluginCallOptions`

无说明。

- `root?: string` — Workspace root for this call; defaults to the plugin's sandbox root.
- `sessionId?: string` — Session that owns a write, used to attribute later edits in the workspace audit.

### `src/plugins/search.ts`

#### `SearchPlugin`

类。`class SearchPlugin`

`search`/`grep`, `glob_files` and `search_files`, confined to a workspace root.

- `root: string`
- `maxResults: number`
- `maxFileBytes: number`
- `constructor(sandboxRoot: string, init?: SearchPluginOptions)`
- `search(call: ToolCall, init?: `
- `glob(call: ToolCall, init?: `
- `searchFiles(call: ToolCall, init?: `
- `static register(manager: PluginManager, sandboxRoot: string, init?: SearchPluginOptions): SearchPlugin`

#### `FILE_SEARCH_SKIP_DIRS`

值。

无说明。

`FILE_SEARCH_SKIP_DIRS: ReadonlySet<string>`

#### `SearchPluginOptions`

接口。`interface SearchPluginOptions`

无说明。

- `maxResults?: number`
- `maxFileBytes?: number`

### `src/plugins/shell.ts`

#### `ShellPlugin`

类。`class ShellPlugin`

无说明。

- `workingDirectory: string`
- `workspaceAudit: WorkspaceAudit`
- `allowedCommands: ReadonlySet<string>`
- `timeoutMs: number`
- `maxOutputChars: number`
- `processes: BackgroundProcessRegistry`
- `constructor(workingDirectory: string, allowedCommands: readonly string[], init?: ShellPluginInit)`
- `execute(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult>`
- `processList(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult>`
- `processOutput(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult>`
- `processStop(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult>`
- `processCleanup(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult>`
- `taskDelete(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult>`
- `close(): Promise<void>`
- `closeSession(sessionId: string): void`
- `static register(manager: PluginManager, root: string, allowedShellCommands?: readonly string[], init?: ShellPluginInit): ShellPlugin`

#### `ShellPluginInit`

接口。`interface ShellPluginInit`

无说明。

- `timeoutMs?: number`
- `maxOutputChars?: number`
- `processRegistry?: BackgroundProcessRegistry`
- `workspaceAudit?: WorkspaceAudit`
- `logger?: Logger`
- `userInteractionHandler?: UserInteractionHandler`

#### `DeclaredOperation`

接口。`interface DeclaredOperation`

无说明。

- `type: string`
- `path: string | undefined`
- `newPath: string | undefined`
- `artifact: boolean`
- `directory: boolean`

### `src/plugins/media.ts`

#### `MediaUnderstandingPlugin`

类。`class MediaUnderstandingPlugin`

Uploads local documents and media to the business flow and runs the platform's understanding flows. Every failure is a structured result naming the failed stage and the files that were already uploaded.

- `synchronousTimeoutMs: number`
- `imagePollOptions: FlowRunPollOptions`
- `audioVideoPollOptions: FlowRunPollOptions`
- `constructor(rest: RestClient, init?: MediaUnderstandingInit)`
- `document(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult>`
- `image(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult>`
- `audio(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult>`
- `video(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult>`
- `understandScreenshot(context: ToolExecutionContext, args: Arguments): Promise<string>` — Screenshot understanding for browser and desktop runtimes; returns plain text.
- `close(): Promise<void>`
- `static register(manager: PluginManager, rest: RestClient, init?: MediaUnderstandingInit): MediaUnderstandingPlugin`

#### `ImageUnderstandingService`

类。`class ImageUnderstandingService`

Screenshot understanding for callers that own a browser or desktop runtime.

- `media: MediaUnderstandingPlugin`
- `constructor(rest: RestClient)`
- `understandScreenshot(context: ToolExecutionContext, args: Arguments): Promise<string>`
- `close(): void`

#### `MediaUnderstandingInit`

接口。`interface MediaUnderstandingInit`

无说明。

- `synchronousTimeoutMs?: number`
- `imagePollOptions?: FlowRunPollOptions`
- `audioVideoPollOptions?: FlowRunPollOptions`
- `logger?: Logger`

### `src/plugins/interaction.ts`

#### `AskUserPlugin`

类。`class AskUserPlugin`

`ask_user` asks structured questions through the injected user-interaction handler.

- `constructor(handler: UserInteractionHandler)`
- `static register(manager: PluginManager, handler: UserInteractionHandler | undefined): void`
- `ask(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult>`

#### `RequestUserActionPlugin`

类。`class RequestUserActionPlugin`

`request_user_action` suspends the run until the user confirms on their assistant that they finished something only they can do. Without platform suspend support it fails instead of freezing a session the platform cannot resume.

- `constructor(supportSuspend: SupportSuspend)`
- `static register(manager: PluginManager, supportSuspend: SupportSuspend): void`
- `request(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult>`

#### `SessionContextPlugin`

类。`class SessionContextPlugin`

`session_context` exposes the trusted session identity and the current Flow metadata.

- `constructor(metadataProvider: () => Promise<FlowMetadata>)`
- `static register(manager: PluginManager, metadataProvider: () => Promise<FlowMetadata>): SessionContextPlugin`
- `read(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult>`

#### `REQUEST_USER_ACTION_ATTENTION_KIND`

值。

无说明。

`REQUEST_USER_ACTION_ATTENTION_KIND = "login"`

#### `REQUEST_USER_ACTION_DEFAULT_TIMEOUT_SECONDS`

值。

无说明。

`REQUEST_USER_ACTION_DEFAULT_TIMEOUT_SECONDS = 1800`

#### `REQUEST_USER_ACTION_MAX_TIMEOUT_SECONDS`

值。

无说明。

`REQUEST_USER_ACTION_MAX_TIMEOUT_SECONDS = 86400`

#### `REQUEST_USER_ACTION_MAX_TITLE_LENGTH`

值。

无说明。

`REQUEST_USER_ACTION_MAX_TITLE_LENGTH = 40`

#### `REQUEST_USER_ACTION_UNSUPPORTED_MESSAGE`

值。

无说明。

`REQUEST_USER_ACTION_UNSUPPORTED_MESSAGE: string`

#### `InteractionImage`

接口。`interface InteractionImage`

无说明。

- `mediaType: string`
- `base64Data: string`

#### `InteractionQuestion`

接口。`interface InteractionQuestion`

无说明。

- `id: string`
- `prompt: string`
- `options?: readonly string[]`
- `multiSelect?: boolean`

#### `SupportSuspend`

类型。

Whether the platform can resume a suspended run; an unresolved configuration reads as false.

`type SupportSuspend = () => Promise<boolean>;`

#### `UserInteractionHandler`

接口。`interface UserInteractionHandler`

Collects answers from the user; `signal` aborts when the run is cancelled or interrupted.

- `ask(request: UserInteractionRequest, signal: AbortSignal): Promise<UserInteractionResponse>`

#### `UserInteractionRequest`

接口。`interface UserInteractionRequest`

无说明。

- `flowId: string | undefined`
- `sessionId: string`
- `runId: string | undefined`
- `taskId: string | undefined`
- `questions: readonly InteractionQuestion[]`
- `images: readonly InteractionImage[]`
- `timeoutSeconds: number`

#### `UserInteractionResponse`

接口。`interface UserInteractionResponse`

无说明。

- `answers: Readonly<Record<string, readonly string[]>>` — Answer values per question id; an omitted question has no answers.
- `cancelled?: boolean`

### `src/security/permission.ts`

#### `PermissionSettings`

类。`class PermissionSettings`

Immutable gate settings; rule lists and category policies are copied on construction.

- `policy: PermissionPolicy`
- `rules: readonly PermissionRule[]`
- `writeConfirmation: WriteConfirmation`
- `browserPermissionMode: BrowserPermissionMode`
- `categoryPolicies: Readonly<Record<ToolCategory, PermissionPolicy>>`
- `constructor(init?: PermissionSettingsInit)`
- `categoryPolicy(category: ToolCategory): PermissionPolicy | undefined`

#### `PermissionRule`

类。`class PermissionRule`

One rule applied to a tool name and/or a shell command prefix.

- `action: PermissionRuleAction`
- `toolName: string`
- `commandPrefix: string`
- `static of(action: string | undefined, toolName?: string, commandPrefix?: string): PermissionRule | undefined` — Unknown actions fall back to ASK; selectors are lowercased; entries without a selector are dropped.

#### `PermissionRuleInput`

接口。`interface PermissionRuleInput`

无说明。

- `action: string | undefined`
- `tool_name?: string`
- `command_prefix?: string`

#### `PermissionSettingsInit`

接口。`interface PermissionSettingsInit`

无说明。

- `policy?: PermissionPolicy`
- `rules?: readonly (PermissionRule | undefined)[]`
- `writeConfirmation?: WriteConfirmation`
- `browserPermissionMode?: BrowserPermissionMode`
- `categoryPolicies?: Readonly<Record<string, PermissionPolicy | undefined>>`

### `src/security/gate.ts`

#### `PermissionGate`

类。`class PermissionGate implements PermissionHook`

Fine-grained permission decision engine. READONLY is fail-closed: tools outside the read-only whitelist are denied unless an explicit allow rule matches. The dangerous-command guard always applies under AUTO.

- `settings: PermissionSettings`
- `constructor(settings?: PermissionSettings)`
- `onPermission(_sessionId: string, toolCall: ToolCall): PermissionResult`
- `evaluate(_sessionId: string, toolCall: ToolCall): PermissionResult`
- `decide(toolCall: ToolCall): PermissionResult`

#### `extractCommand`

函数。

Extracts the shell command text (`command`, then `raw_command`); arrays are joined with spaces.

`function extractCommand(arguments_: unknown): string;`

#### `analyzeCommandArguments`

函数。

无说明。

`function analyzeCommandArguments(arguments_: unknown): AnalysisResult | undefined;`

### `src/tools/approval.ts`

#### `ApprovalBroker`

类。`class ApprovalBroker`

Holds ASK decisions until the user approves or denies them. Every pending call belongs to one session, so an interrupt denies only that session's approvals.

- `waitFor(sessionId: string, callId: string, timeoutMs: number, options?: ApprovalWaitOptions): Promise<Approval>` — Rejects with `ApprovalTimeoutError` when nobody decides within `timeoutMs` (0 waits forever).
- `hasPending(sessionId: string): boolean` — Whether an approval request of this session is registered.
- `approve(callId: string): boolean` — Unknown or already decided calls return `false`.
- `deny(callId: string, reason?: string): boolean`
- `denyAll(reason: string, sessionId?: string): number` — Denies the pending calls of one session, or of every session when omitted.

#### `Approval`

接口。`interface Approval`

无说明。

- `decision: PermissionDecision`
- `reason?: string`

#### `ApprovalWaitOptions`

接口。`interface ApprovalWaitOptions`

无说明。

- `signal?: AbortSignal`

### `src/tools/dispatch.ts`

#### `ToolDispatcher`

类。`class ToolDispatcher`

Fixed chain: capability and request-mode gate -> permission -> before -> takeover or plugin -> after. The result is always reported; the caller owns the REST report.

- `plugins: PluginManager`
- `approvals: ApprovalBroker`
- `constructor(plugins: PluginManager, init?: DispatcherInit)`
- `get permissionTimeoutMs(): number`
- `dispatch(context: ToolExecutionContext, call: ToolCall, options?: DispatchOptions): Promise<ToolResult>`

#### `capabilityAllows`

函数。

The platform dispatches client tools by bare local name; the snapshot may carry `c_local_`.

`function capabilityAllows(allowedTools: ReadonlySet<string>, toolName: string): boolean;`

#### `confirmationTimeoutMessage`

函数。

无说明。

`function confirmationTimeoutMessage(toolName: string, timeoutMs: number): string;`

#### `DispatchOptions`

接口。`interface DispatchOptions`

无说明。

- `toolHooks?: readonly ToolExecutionHook[]`
- `permissionHooks?: readonly PermissionHook[]`
- `signal?: AbortSignal`
- `preApproved?: boolean` — The confirmation was already granted to an enclosing call (a `run_code` script), so an `ask` decision resolves to `allow`; `deny` decisions still apply.

#### `DispatcherInit`

接口。`interface DispatcherInit`

无说明。

- `permissionPolicy?: PermissionPolicy`
- `permissionHook?: PermissionHook` — Decides before the per-call permission hooks; the default policy applies only without it.
- `permissionTimeoutMs?: number`
- `approvalBroker?: ApprovalBroker`
- `telemetry?: Telemetry`

### `src/tools/code-mode.ts`

#### `CodeModeError`

类。`class CodeModeError extends Error`

无说明。

- `constructor(message: string)`

#### `CodeModeToolClient`

类。`class CodeModeToolClient`

The three server routes code mode uses: tool discovery, server tool calls and sub-call reports.

- `constructor(rest: RestClient)`
- `list(request: CodeModeToolListRequest): Promise<CodeModeServerTool[]>`
- `call(request: CodeModeToolCallRequest, signal?: AbortSignal): Promise<unknown>`
- `reportSubCalls(report: CodeModeSubCallReport, signal?: AbortSignal): Promise<void>`

#### `resolveCodeModeEnabled`

函数。

Resolves a session override (`"on"`/`"off"`) against the agent-level default.

`function resolveCodeModeEnabled(defaultEnabled: boolean, override: CodeModeOverride): boolean;`

#### `RUN_CODE_TOOL_NAME`

值。

无说明。

`RUN_CODE_TOOL_NAME = "run_code"`

#### `CodeModeOverride`

类型。

无说明。

`type CodeModeOverride = "on" | "off" | undefined;`

#### `CodeModeServerTool`

接口。`interface CodeModeServerTool`

无说明。

- `name: string`
- `description?: string`
- `parameters?: unknown`

#### `CodeModeSubCall`

接口。`interface CodeModeSubCall`

无说明。

- `subCallId: string`
- `name: string`
- `arguments: Readonly<Record<string, unknown>>`
- `status: "success" | "error"`
- `error?: string`
- `durationMs: number`

#### `CodeModeSubCallReport`

接口。`interface CodeModeSubCallReport`

无说明。

- `flowId: string`
- `sessionId: string`
- `runId: string`
- `callId: string`
- `subCalls: readonly CodeModeSubCall[]`

#### `CodeModeToolCallRequest`

接口。`interface CodeModeToolCallRequest`

无说明。

- `flowId: string`
- `sessionId: string`
- `runId: string`
- `callId: string`
- `subCallId: string`
- `name: string`
- `arguments: Readonly<Record<string, unknown>>`

#### `CodeModeToolListRequest`

接口。`interface CodeModeToolListRequest`

无说明。

- `flowId: string`
- `sessionId: string`
- `clientType: string`
- `clientTools: readonly string[]`
- `knowledgeScopes: readonly string[]`
- `knowledgeDocs: readonly string[]`

### `src/plugins/code-mode.ts`

#### `CodeModePlugin`

类。`class CodeModePlugin`

Supplies `run_code`: a script orchestrates client and server tools through `call(name, args)`. The confirmation granted to the script covers its own tool calls; a script cannot call the dialogue control tools. Sub-calls are reported to the platform before the result returns.

- `execute: ToolHandler`
- `constructor(init: CodeModePluginInit)`
- `static register(manager: PluginManager, init: CodeModePluginInit): CodeModePlugin`
- `runCode(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult>`

#### `CodeModePluginInit`

接口。`interface CodeModePluginInit`

无说明。

- `client: CodeModeToolClient`
- `clientToolGroups: () => Readonly<Record<string, readonly unknown[]>>` — Other client tool groups bound per server name alongside the local group.
- `logger?: Logger`

### `src/tools/reporter.ts`

#### `ReportStatus`

值。

无说明。

`ReportStatus: { readonly REPORTED: "reported"; readonly PENDING: "pending"; readonly DEAD_LETTER: "dead_letter"; }`

#### `TOOL_RESULT_PATH`

值。

无说明。

`TOOL_RESULT_PATH = "/api/v1/agents/client/call/result"`

#### `ToolResultReporter`

类。`class ToolResultReporter`

Sends tool results to the platform. Only this REST endpoint carries results; the dialog WebSocket never does. Every result is queued in the outbox before delivery, so a failed or interrupted report survives and is replayed with the same payload; it is never re-executed.

- `outbox: InMemoryReportOutbox`
- `constructor(rest: RestClient, init?: ReporterInit)`
- `static buildPayload(call: ToolCall, result: ToolResult): Record<string, unknown>`
- `report(call: ToolCall, result: ToolResult): Promise<void>` — Throws `ToolExecutionError` when the platform has not accepted the result.
- `reportPersisted(call: ToolCall, result: ToolResult): Promise<ReportOutcome>`
- `reportPayload(payload: Record<string, unknown>): Promise<ReportOutcome>`
- `flush(options?: ` — Replays queued results whose backoff has elapsed.
- `flushNow(): Promise<ReportOutcome[]>`

#### `isTerminalRejection`

函数。

The platform voided the call (pause or cancellation): discard, never replay.

`function isTerminalRejection(error: unknown): boolean;`

#### `ReportOutcome`

接口。`interface ReportOutcome`

无说明。

- `status: ReportStatus`
- `entry?: OutboxEntry`
- `error?: unknown`
- `persisted: boolean`
- `suspendAck?: ToolSuspendAck`

#### `ReporterInit`

接口。`interface ReporterInit`

无说明。

- `outbox?: InMemoryReportOutbox`
- `maxRetries?: number`
- `initialRetryDelayMs?: number`

### `src/transport/rest.ts`

#### `DEFAULT_LOGIN_PATH_PATTERNS`

值。

无说明。

`DEFAULT_LOGIN_PATH_PATTERNS: readonly string[]`

#### `LOGIN_PAGE_DETAIL`

值。

无说明。

`LOGIN_PAGE_DETAIL: string`

#### `LOGIN_REDIRECT_DETAIL`

值。

无说明。

`LOGIN_REDIRECT_DETAIL: string`

#### `RestClient`

类。`class RestClient`

无说明。

- `baseUrl: string`
- `constructor(baseUrl: string, init?: RestClientInit)`
- `get(path: string, options?: RequestOptions): Promise<unknown>`
- `getAnonymous(path: string, options?: RequestOptions): Promise<unknown>`
- `getBytes(path: string, options?: RequestOptions): Promise<Uint8Array>`
- `post(path: string, body?: JsonBody, options?: RequestOptions): Promise<unknown>`
- `postForm(path: string, form: Readonly<Record<string, string>>, options?: RequestOptions): Promise<unknown>`
- `patch(path: string, body?: JsonBody, options?: RequestOptions): Promise<unknown>`
- `delete(path: string, options?: RequestOptions): Promise<unknown>`
- `postMultipart(path: string, upload: MultipartUpload, options?: RequestOptions): Promise<unknown>`
- `request(method: string, path: string, options?: RequestOptions & `
- `requestRaw(method: string, path: string, options?: RawRequestOptions & `
- `stream(method: string, path: string, options?: StreamRequestOptions): Promise<Response>` — The timeout covers the handshake only; the caller owns the returned body.
- `close(): void` — Idempotent; a closed client refuses further requests.

#### `RestClientInit`

接口。`interface RestClientInit`

无说明。

- `apiKey?: string`
- `accessToken?: TokenProvider`
- `timeoutMs?: number`
- `credentialHeaders?: Readonly<Record<string, string>>`
- `onUnauthorized?: UnauthorizedHandler`
- `loginPathPatterns?: readonly string[]`
- `fetch?: typeof fetch`

#### `RequestOptions`

接口。`interface RequestOptions`

无说明。

- `params?: QueryParams`
- `headers?: Readonly<Record<string, string>>`
- `signal?: AbortSignal`
- `timeoutMs?: number`

#### `RawRequestOptions`

接口。`interface RawRequestOptions extends RequestOptions`

无说明。

- `raiseForStatus?: boolean`

#### `StreamRequestOptions`

接口。`interface StreamRequestOptions extends RequestOptions`

无说明。

- `json?: JsonBody`

#### `MultipartUpload`

接口。`interface MultipartUpload`

无说明。

- `fields: Readonly<Record<string, string | Uint8Array>>`
- `fieldName: string`
- `filename: string`
- `content: Uint8Array | AsyncIterable<Uint8Array>`
- `contentType?: string`

#### `QueryParams`

类型。

无说明。

`type QueryParams = Readonly<Record<string, unknown>>;`

#### `TokenProvider`

类型。

无说明。

`type TokenProvider = () => MaybePromise<string>;`

#### `UnauthorizedHandler`

类型。

无说明。

`type UnauthorizedHandler = () => MaybePromise<void>;`

#### `appendQuery`

函数。

无说明。

`function appendQuery(path: string, params?: QueryParams): string;`

#### `apiErrorFromResponse`

函数。

The error a non-2xx raw response raises; for callers that opted out of raiseForStatus.

`function apiErrorFromResponse(method: string, path: string, response: Response): Promise<ApiError>;`

#### `isLoginRedirect`

函数。

无说明。

```ts
function isLoginRedirect(status: number, location: string | null, baseUrl?: string, loginPathPatterns?: readonly string[]): boolean;
```

#### `normalizeLoginPathPatterns`

函数。

无说明。

`function normalizeLoginPathPatterns(patterns?: readonly string[]): readonly string[];`

#### `pathSegment`

函数。

无说明。

`function pathSegment(value: string): string;`

### `src/transport/sse.ts`

#### `SseStreamClient`

类。`class SseStreamClient`

无说明。

- `constructor(rest: RestClient, flowId: string)`
- `stream(request: ChatRequest, options?: SseStreamOptions): AsyncGenerator<StreamEvent, void, undefined>`

#### `SseFrameParser`

类。`class SseFrameParser`

Splits a text/event-stream body into frames; accepts LF, CRLF and CR line endings.

- `push(text: string, eof?: boolean): SseFrame[]`

#### `parseSseEvent`

函数。

无说明。

`function parseSseEvent(eventType: string | null, data: string): StreamEvent;`

#### `SseFrame`

接口。`interface SseFrame`

无说明。

- `event: string | null`
- `data: string`

#### `SseStreamOptions`

接口。`interface SseStreamOptions extends RequestOptions`

无说明。

- `onSessionId?: (sessionId: string) => void`

### `src/transport/websocket.ts`

#### `WebSocketStreamClient`

类。`class WebSocketStreamClient`

无说明。

- `constructor(baseUrl: string, accessToken: TokenProvider, flowId: string, init?: WebSocketStreamInit)`
- `stream(request: ChatRequest, options?: WebSocketStreamOptions): AsyncGenerator<StreamEvent, void, undefined>`

#### `buildWebSocketUrl`

函数。

无说明。

`function buildWebSocketUrl(baseUrl: string, flowId: string): string;`

#### `parseWebSocketEvent`

函数。

无说明。

`function parseWebSocketEvent(message: string): StreamEvent;`

#### `WebSocketStreamInit`

接口。`interface WebSocketStreamInit`

无说明。

- `credentialHeaders?: Readonly<Record<string, string>>`
- `connectTimeoutMs?: number`

#### `WebSocketStreamOptions`

接口。`interface WebSocketStreamOptions`

无说明。

- `signal?: AbortSignal`

### `src/logger.ts`

#### `NOOP_LOGGER`

值。

无说明。

`NOOP_LOGGER: Logger`

#### `withLogContext`

函数。

Binds context fields (for example session_id and run_id) to every message of `logger`. Fields passed with a single call win over the bound ones.

`function withLogContext(logger: Logger, context: Readonly<Record<string, unknown>>): Logger;`

#### `Logger`

接口。`interface Logger`

无说明。

- `debug(message: string, context?: Readonly<Record<string, unknown>>): void`
- `info(message: string, context?: Readonly<Record<string, unknown>>): void`
- `warn(message: string, context?: Readonly<Record<string, unknown>>): void`
- `error(message: string, context?: Readonly<Record<string, unknown>>): void`

### `src/instrumentation.ts`

#### `Telemetry`

接口。`interface Telemetry`

无说明。

- `startSpan(name: string, attributes?: TelemetryAttributes): TelemetrySpan | undefined` — Starts an independent span; spans are never parents of each other.
- `recordDuration(name: "chat_duration" | "tool_duration", durationMs: number, attributes: TelemetryAttributes): void`
- `addCount(name: "ws_reconnect_count", amount: number, attributes: TelemetryAttributes): void`
- `observeGauge(name: "outbox_depth", read: () => number): void` — Registers a gauge that is read while the telemetry is active.

#### `TelemetryAttributes`

类型。

无说明。

`type TelemetryAttributes = Readonly<Record<string, TelemetryValue>>;`

#### `TelemetrySpan`

接口。`interface TelemetrySpan`

无说明。

- `setAttribute(key: string, value: TelemetryValue): void`
- `end(init?: ` — Ends the span; a user cancellation is not an error.

#### `TelemetryValue`

类型。

Telemetry seam. The core reports spans and metrics to a `Telemetry` and never imports a telemetry SDK; `taiyiflow-sdk/otel` adapts this interface to OpenTelemetry. Attributes carry identifiers and states only: never tokens, credential headers, message bodies or tool result payloads.

`type TelemetryValue = string | number | boolean;`

### `src/transport/execution.ts`

#### `ExecutionController`

类。`class ExecutionController`

无说明。

- `constructor(rest: RestClient, clientId: string, deviceId?: string)`
- `pause(sessionId: string, runId: string | undefined, options?: RequestOptions): Promise<AgentLoopControlResult>`
- `cancel(sessionId: string, runId: string | undefined, options?: RequestOptions): Promise<AgentLoopControlResult>`
- `listResumable(filters?: `

### `src/transport/capabilities.ts`

#### `ConfigClient`

类。`class ConfigClient`

无说明。

- `constructor(rest: RestClient)`
- `get(options?: RequestOptions): Promise<Record<string, unknown>>`
- `getServiceConfig(options?: RequestOptions): Promise<ServiceConfig>`

#### `FileClient`

类。`class FileClient`

Uploads and downloads conversation files; every file is validated before it is sent.

- `constructor(rest: RestClient)`
- `upload(flowId: string, sessionId: string, file: string, init?: FileUploadInit): Promise<UploadedFile>`
- `uploadMany(flowId: string, sessionId: string, files: readonly string[], init?: ` — Validates the whole batch first: one invalid file fails it before any upload starts.
- `download(flowId: string, sessionId: string, filePath: string, options?: RequestOptions): Promise<Uint8Array>`

#### `FlowMetadataClient`

类。`class FlowMetadataClient`

无说明。

- `constructor(rest: RestClient)`
- `get(flowIdOrName: string, options?: RequestOptions): Promise<FlowMetadata>`

#### `MemoryClient`

类。`class MemoryClient`

无说明。

- `constructor(rest: RestClient)`
- `list(init?: `
- `create(memory: JsonMapping, options?: RequestOptions): Promise<unknown>`
- `get(memoryId: string, options?: RequestOptions): Promise<unknown>`
- `forget(memoryId: string, options?: RequestOptions): Promise<unknown>`
- `restore(memoryId: string, options?: RequestOptions): Promise<unknown>`

#### `ModelsClient`

类。`class ModelsClient`

Models the platform exposes for a flow.

- `constructor(rest: RestClient)`
- `list(flowId: string, init?: `

#### `SessionClient`

类。`class SessionClient`

Session-level REST operations: identity, listing, messages and removal.

- `constructor(rest: RestClient)`
- `createSessionId(): Promise<string>`
- `list(flowId: string, init?: SessionListInit): Promise<unknown>`
- `get(flowId: string, sessionId: string, options?: RequestOptions): Promise<unknown>` — Raw session status; recovery reads `run_status`, `executing` and `executing_run_id` from it.
- `rename(flowId: string, sessionId: string, sessionName: string, options?: RequestOptions): Promise<unknown>`
- `delete(flowId: string, sessionId: string, options?: RequestOptions): Promise<void>`
- `deleteAll(flowId: string, sessionIds: readonly string[], options?: RequestOptions): Promise<void>`
- `messages(flowId: string, sessionId: string, init?: `
- `deleteMessages(flowId: string, sessionId: string, messageIds: readonly string[], options?: RequestOptions): Promise<void>`

#### `SessionGroupClient`

类。`class SessionGroupClient`

无说明。

- `constructor(rest: RestClient)`
- `list(flowId: string, init?: SessionGroupListInit): Promise<unknown>`
- `create(group: JsonMapping, options?: RequestOptions): Promise<unknown>`
- `get(groupId: string, options?: RequestOptions): Promise<unknown>`
- `update(groupId: string, group: JsonMapping, options?: RequestOptions): Promise<unknown>`
- `delete(groupId: string, options?: RequestOptions): Promise<void>`
- `moveSessions(sessionIds: readonly string[], groupId: string | undefined, options?: RequestOptions): Promise<unknown>`

#### `SkillClient`

类。`class SkillClient`

无说明。

- `constructor(rest: RestClient)`
- `list(init?: `
- `getContent(skillId: string, init?: `
- `upload(skill: JsonMapping, options?: RequestOptions): Promise<unknown>`
- `uploadArchive(init: ` — Uploads a skill package as a zip archive.
- `delete(skillId: string, options?: RequestOptions): Promise<void>`
- `reportInstallation(installation: JsonMapping, options?: RequestOptions): Promise<unknown>`
- `installations(init?: `
- `uninstall(recordId: string, options?: RequestOptions): Promise<unknown>`

#### `validateFiles`

函数。

无说明。

```ts
function validateFiles(files: readonly string[], limits?: UploadLimits, allowedExtensions?: readonly string[]): Promise<void>;
```

#### `UploadedFile`

接口。`interface UploadedFile`

无说明。

- `flowId: string`
- `filePath: string`

#### `FileUploadInit`

接口。`interface FileUploadInit extends RequestOptions`

无说明。

- `remotePath?: string`
- `limits?: UploadLimits`
- `allowedExtensions?: readonly string[]`

#### `SessionGroupListInit`

接口。`interface SessionGroupListInit extends RequestOptions`

无说明。

- `clientId?: string`
- `keyword?: string`
- `orderBy?: string`
- `offset?: number`
- `limit?: number`

#### `SessionListInit`

接口。`interface SessionListInit extends RequestOptions`

无说明。

- `offset?: number`
- `limit?: number`
- `filters?: Readonly<Record<string, unknown>>` — Extra query filters; unset values are dropped.

#### `UploadLimits`

类型。

The upload limits of a `ServiceConfig`, in MiB-free form.

`type UploadLimits = Pick<ServiceConfig, "maxFileSizeBytes" | "onceMaxFileCount">;`

### `src/transport/platform.ts`

#### `AgentAppClient`

类。`class AgentAppClient`

Read-only agent app catalog; installation lifecycle stays on the platform/desktop.

- `constructor(rest: RestClient)`
- `list(init?: AgentAppListInit): Promise<unknown>`
- `get(appId: string, options?: RequestOptions): Promise<JsonObject>`
- `download(appId: string, options?: RequestOptions): Promise<Uint8Array>` — Download artifacts may be zip/tgz/tar.gz.
- `icon(appId: string, options?: RequestOptions): Promise<Uint8Array>` — 404 for non-image icons.

#### `AgentPluginClient`

类。`class AgentPluginClient`

Read-only agent plugin catalog; install/uninstall/enable are desktop lifecycle operations.

- `constructor(rest: RestClient)`
- `list(init?: AgentPluginListInit): Promise<unknown>`
- `get(pluginId: string, options?: RequestOptions): Promise<JsonObject>`
- `download(pluginId: string, options?: RequestOptions): Promise<Uint8Array>`

#### `ClientDirectoryClient`

类。`class ClientDirectoryClient`

Initiator-side directory for remote subtask dispatch. Callers must filter out connections with `can_receive_task == false` before dispatching; the SDK does not filter them.

- `constructor(rest: RestClient)`
- `onlineDesktops(options?: RequestOptions): Promise<JsonObject>`
- `principals(options?: RequestOptions): Promise<JsonObject>`

#### `CollaborationTaskClient`

类。`class CollaborationTaskClient`

无说明。

- `constructor(rest: RestClient)`
- `create(payload: JsonMapping, options?: RequestOptions): Promise<unknown>`
- `get(taskId: string, options?: RequestOptions): Promise<unknown>`
- `list(init?: `
- `cancel(taskId: string, requestId: string, init?: CollaborationVersion & RequestOptions): Promise<unknown>`
- `feedback(taskId: string, event: string, fields: JsonObject, options?: RequestOptions): Promise<unknown>` — REST twin of the WS task.* events; `event` is ack/status/result/error. A conflict is 409.
- `acknowledged(taskId: string, init?: CollaborationVersion & RequestOptions): Promise<unknown>` — dispatched -> acknowledged; with a version the transition is validated strictly (409).
- `running(taskId: string, progress?: JsonValue, init?: CollaborationVersion & RequestOptions): Promise<unknown>`
- `progress(taskId: string, progress?: JsonValue, init?: CollaborationVersion & RequestOptions): Promise<unknown>` — In-flight progress update: `status_payload` only. The platform rejects running -> running (409); omitting status skips the transition check.
- `success(taskId: string, result?: JsonValue, init?: CollaborationVersion & RequestOptions): Promise<unknown>`
- `failure(taskId: string, error?: string, init?: CollaborationVersion & RequestOptions): Promise<unknown>`
- `cancelled(taskId: string, cancelRequestId: string, init?: CollaborationVersion & RequestOptions): Promise<unknown>` — The backend rejects this transition (422): its status enum has no cancelled. Kept for wire-contract parity only; the authoritative confirmation is the collaboration WS task.status.

#### `IntentionClient`

类。`class IntentionClient`

Run/message intention records, used as a fallback after stream close.

- `constructor(rest: RestClient)`
- `forRun(flowId: string, runId: string, options?: RequestOptions): Promise<JsonObject | undefined>`
- `forMessage(flowId: string, messageId: string, options?: RequestOptions): Promise<JsonObject | undefined>`

#### `McpServerClient`

类。`class McpServerClient`

无说明。

- `constructor(rest: RestClient)`
- `list(flowId: string, init?: `
- `create(server: JsonMapping, options?: RequestOptions): Promise<unknown>`
- `update(serverId: string, server: JsonMapping, options?: RequestOptions): Promise<unknown>`
- `delete(serverId: string, options?: RequestOptions): Promise<void>`
- `setEnabled(serverId: string, enabled: boolean, options?: RequestOptions): Promise<unknown>`

#### `NotificationClient`

类。`class NotificationClient`

Notification REST fallback for the unread pull after a restart.

- `constructor(rest: RestClient)`
- `recent(limit?: number, options?: RequestOptions): Promise<Delivery[]>`
- `markRead(notificationId: string, options?: RequestOptions): Promise<NotificationReadResult>` — Marks read by notification_id (not delivery_id); 404 when missing or expired.

#### `PlatformProbeClient`

类。`class PlatformProbeClient`

Liveness/readiness probes and server version. All endpoints require authentication: the gateway intercepts anonymous access to `/health` and `/api/health_check` with a 302/401 redirect (confirmed by integration testing 2026-12-14).

- `constructor(rest: RestClient)`
- `health(): Promise<JsonObject>`
- `healthCheck(): Promise<JsonObject>`
- `version(options?: RequestOptions): Promise<JsonObject>`

#### `PrincipalClient`

类。`class PrincipalClient`

Todo dispatch and notification policy. `/agents/client/principals/*` needs an account credential; error details pass through as `ApiError`.

- `constructor(rest: RestClient)`
- `createTodo(request: TodoCreate, options?: RequestOptions): Promise<unknown>` — 201 with the collaboration task; `id` is the todo task id.
- `createNotice(request: NoticeCreate, options?: RequestOptions): Promise<unknown>` — 201 with the notice (notification_id, sender_principal_id, deliveries).
- `getNotificationPolicy(principalId: string, options?: RequestOptions): Promise<unknown>`
- `updateNotificationPolicy(principalId: string, policy: NotificationPolicy, options?: RequestOptions): Promise<unknown>`

#### `QuotaCreditClient`

类。`class QuotaCreditClient`

Quota and credit preflight. HTTP 4003 is a WebSocket close code, not an HTTP status.

- `constructor(rest: RestClient)`
- `currentUsage(options?: RequestOptions): Promise<JsonObject>`
- `checkQuota(requiredCredits: number, options?: RequestOptions): Promise<JsonObject>`
- `balance(init?: `
- `checkCredits(init: `

#### `ScheduleClient`

类。`class ScheduleClient`

无说明。

- `constructor(rest: RestClient)`
- `list(init?: `
- `get(scheduleId: string, options?: RequestOptions): Promise<unknown>`
- `create(schedule: JsonMapping, options?: RequestOptions): Promise<unknown>`
- `update(scheduleId: string, schedule: JsonMapping, options?: RequestOptions): Promise<unknown>`
- `delete(scheduleId: string, options?: RequestOptions): Promise<void>`
- `enable(scheduleId: string, init?: `
- `disable(scheduleId: string, init?: `
- `runs(scheduleId: string, init?: `
- `report(runRecordId: string, report: JsonMapping, options?: RequestOptions): Promise<unknown>`

#### `AgentAppListInit`

接口。`interface AgentAppListInit extends RequestOptions`

无说明。

- `installedOnly?: boolean`
- `offset?: number`
- `limit?: number`

#### `AgentPluginListInit`

接口。`interface AgentPluginListInit extends RequestOptions`

无说明。

- `installedOnly?: boolean`
- `agentAppId?: string`
- `terminalType?: string`
- `offset?: number`
- `limit?: number`

#### `CollaborationVersion`

接口。`interface CollaborationVersion`

无说明。

- `expectedVersion?: number`

#### `NotificationReadResult`

接口。`interface NotificationReadResult`

无说明。

- `notificationId: string`
- `readAt: string | undefined`

### `src/transport/flow-run.ts`

#### `FlowRunClient`

类。`class FlowRunClient`

Non-streaming and asynchronous flow runs over REST; the agent loop stays on the platform.

- `constructor(rest: RestClient)`
- `run(flowId: string, request: ChatRequest, init?: `
- `submitAsync(flowId: string, request: ChatRequest, init?: ` — A transport failure, a non-2xx status or a malformed body leave the outcome unknown.
- `poll(taskId: string, init?: `
- `cancel(taskId: string, init?: `
- `awaitTask(taskId: string, init?: ` — Polls until the task reaches a terminal status. On timeout or caller cancellation the task is cancelled on the platform (best effort); the task itself is never resubmitted.
- `close(): void`

#### `FlowRunPollOptions`

接口。`interface FlowRunPollOptions`

无说明。

- `requestTimeoutMs?: number`
- `pollIntervalMs?: number`
- `overallTimeoutMs?: number`

#### `FlowRunResult`

接口。`interface FlowRunResult`

无说明。

- `httpStatus: number`
- `mediaType: string | undefined`
- `sessionId: string | undefined`
- `responseSessionHeader: string | undefined` — The `x-session-id` response header.
- `outputs: readonly string[]`
- `rawBody: string`
- `json: unknown`

#### `FlowRunTask`

接口。`interface FlowRunTask`

无说明。

- `taskId: string`
- `status: string`
- `flowId: string | undefined`
- `sessionId: string | undefined`
- `runId: string | undefined`
- `result: FlowRunResult | undefined`
- `error: unknown`
- `raw: Readonly<Record<string, unknown>>`
- `terminal: boolean` — success, failed or cancelled.

### `src/transport/service-endpoints.ts`

#### `resolveServiceBaseUrl`

函数。

Resolves the gateway's service-channel base URL. An explicit non-blank value always wins; otherwise a user base URL ending in `/taiyi/composer` is switched to `/taiyi/backend`, and any other base URL (e.g. a direct backend address) is reused unchanged.

`function resolveServiceBaseUrl(userBaseUrl: string, explicit?: string): string;`

### `src/models/delivery.ts`

#### `Delivery`

类。`class Delivery`

Notification delivery as built by the platform; the full record is kept in `raw`.

- `notificationId: string | undefined`
- `deliveryId: string | undefined`
- `senderPrincipalId: string | undefined`
- `targetPrincipalId: string | undefined`
- `intent: string | undefined`
- `channelHint: string | undefined`
- `correlationId: string | undefined`
- `dedupKey: string | undefined`
- `payload: JsonValue | undefined`
- `category: string | undefined`
- `level: string | undefined`
- `title: string | undefined`
- `content: JsonValue | undefined`
- `createdAt: string | undefined`
- `expiresAt: string | undefined`
- `metadata: JsonValue | undefined`
- `deliveryStatus: string | undefined`
- `attemptCount: number | undefined`
- `ackAt: string | undefined`
- `readAt: string | undefined`
- `ackKind: string | undefined`
- `playAt: string | undefined`
- `raw: Readonly<Record<string, unknown>>`
- `static fromWire(value: Readonly<Record<string, unknown>>): Delivery`
- `get acknowledged(): boolean`
- `get read(): boolean`

### `src/models/principal.ts`

#### `MAX_NOTICE_PER_HOUR`

值。

无说明。

`MAX_NOTICE_PER_HOUR = 60`

#### `MAX_NOTICE_TTL_SECONDS`

值。

无说明。

`MAX_NOTICE_TTL_SECONDS = 31536000`

#### `MAX_TODO_EXPIRES_IN_SECONDS`

值。

无说明。

`MAX_TODO_EXPIRES_IN_SECONDS = 86400`

#### `NOTICE_CHANNELS`

值。

无说明。

`NOTICE_CHANNELS: readonly string[]`

#### `NOTICE_INTENTS`

值。

无说明。

`NOTICE_INTENTS: readonly string[]`

#### `TODO_DELIVERY_POLICIES`

值。

无说明。

`TODO_DELIVERY_POLICIES: readonly string[]`

#### `NoticeCreate`

类。`class NoticeCreate`

Body of POST /agents/client/principals/notices; the sender is fixed by the platform.

- `targetPrincipalId: string`
- `text: string`
- `intent: string | undefined`
- `channel: string | undefined`
- `title: string | undefined`
- `ttlSeconds: number | undefined`
- `dedupKey: string | undefined`
- `correlationId: string | undefined`
- `deliverWhenOffline: boolean | undefined`
- `constructor(init: `
- `toPayload(): JsonObject`

#### `NotificationPolicy`

类。`class NotificationPolicy`

Body of PUT /agents/client/principals/{id}/notification-policy.

- `channels: readonly string[]`
- `preferredChannel: string`
- `quietHours: string | undefined`
- `maxNoticePerHour: number`
- `constructor(init: `
- `toPayload(): JsonObject`

#### `TodoCreate`

类。`class TodoCreate`

Body of POST /agents/client/principals/todos; the source principal is fixed by the platform.

- `targetPrincipalId: string`
- `prompt: string`
- `flowId: string | undefined`
- `requestMode: string | undefined`
- `expiresInSeconds: number | undefined`
- `deliveryPolicy: string | undefined`
- `idempotencyKey: string | undefined`
- `files: readonly string[] | undefined`
- `constructor(init: `
- `toPayload(): JsonObject`

### `src/transport/records.ts`

#### `ToolCallRecord`

类。`class ToolCallRecord`

Platform-authoritative state of one tool call, as recorded for a message.

- `callId: string | undefined`
- `status: string`
- `messageId: string | undefined`
- `runId: string | undefined`
- `raw: Readonly<Record<string, unknown>>`
- `static fromWire(value: Readonly<Record<string, unknown>>): ToolCallRecord`
- `get resultReceived(): boolean` — The platform holds a final result for this call.
- `get frozenPaused(): boolean` — The call was voided by a pause; late results are rejected.
- `get cancelled(): boolean` — Cancelled agent loop: late results are rejected with tool_call_cancelled.
- `get suspendAccepted(): boolean` — The platform accepted a suspend declaration (waiting/uncertain proves receipt; terminal states prove later resolution). Never a final result by itself.

#### `ToolCallRecordClient`

类。`class ToolCallRecordClient`

Reads the tool call records the platform keeps for one message.

- `static readonly MAX_PAGE_SIZE = 1000`
- `constructor(rest: RestClient)`
- `list(flowId: string, sessionId: string, messageId: string, init?: ToolCallRecordListInit): Promise<Record<string, unknown>>`
- `byCallId(flowId: string, sessionId: string, messageId: string, runId: string | undefined, init?: ` — Earliest record per call id wins; pages until the platform reports no more items.

#### `ToolCallRecordListInit`

接口。`interface ToolCallRecordListInit`

无说明。

- `runId?: string`
- `toolType?: string`
- `viaClient?: boolean`
- `orderBy?: string`
- `offset?: number`
- `limit?: number`

### `src/transport/suspended.ts`

#### `ExternalToolResultClient`

类。`class ExternalToolResultClient`

External-system channel for the final results of suspended calls. The platform accepts a per-suspension result token or a service-account Bearer; the credential provider supplies the gateway JWT. The result token travels only in its request header and is never retained.

- `baseUrl: string`
- `constructor(baseUrl: string, credential?: TokenProvider, init?: `
- `submitWithResultToken(toolResults: readonly ToolResultItemInput[], init: ` — A wrong token yields 401 `result_token_invalid`.
- `submitAsServiceAccount(toolResults: readonly ToolResultItemInput[], init: `
- `close(): void`

#### `RESULT_TOKEN_HEADER`

值。

Backend constant `X_TAIYI_RESULT_TOKEN_HEADER` (utils/constants.py).

`RESULT_TOKEN_HEADER = "X-Taiyi-Result-Token"`

#### `SuspendedToolCallClient`

类。`class SuspendedToolCallClient`

Logged-in user operations on suspended tool calls. Structured error codes (`tool_call_not_found`, `approval_already_voted`, ...) surface through `ApiError.detailCode`.

- `constructor(rest: RestClient)`
- `submitResults(sessionId: string, toolResults: readonly ToolResultItemInput[], init?: ` — Backfills final results for suspended calls (idempotent). Reusing `submissionId` with identical content is a no-op on the platform; the same id with different content is rejected.
- `listWaiting(init?: ` — Lists suspended calls the current user may handle.
- `get(runId: string, callId: string): Promise<WaitingToolCall>` — Fetches one suspended call with its approval rule and tally.
- `decide(runId: string, callId: string, decision: "approve" | "reject", init?: ` — Casts an approval vote. Rejecting requires a non-blank `comment` that becomes part of the final failure result; `result` is only honoured for any-mode approvals.

#### `ToolResultItemInput`

类型。

One final-result backfill entry given with camelCase properties.

`type ToolResultItemInput = Parameters<typeof SuspendedToolResultItem.toWire>[0];`

### `src/tools/checkpoint.ts`

#### `CheckpointToolResultsAdapter`

类。`class CheckpointToolResultsAdapter`

Keeps the tool results of a paused run queued until the platform accepts them on resume.

- `constructor(outbox: InMemoryReportOutbox)`
- `prepare(checkpoint: ResumableCheckpoint, flowId: string, sessionId: string, pendingResults: Readonly<Record<string, unknown>>): PreparedToolResults`
- `direct(checkpoint: ResumableCheckpoint, flowId: string, sessionId: string, pendingResults: Readonly<Record<string, unknown>>): PreparedToolResults`
- `reconcile(entry: OutboxEntry, checkpoint: ResumableCheckpoint, flowId: string, sessionId: string): PreparedToolResults`
- `reconcileWithRecords(entry: OutboxEntry, checkpoint: ResumableCheckpoint, flowId: string, sessionId: string, records: ToolCallRecordClient, suspendedCalls?: Su…` — `suspendedCalls` is an optional run/call-keyed fallback for records whose message_id was rebound by the backend after a cancelled loop; see `PlatformResultReconciler`.
- `accepted(entry: OutboxEntry | undefined): void` — The platform accepted the submission: drop it and the individual results it covers.
- `failed(entry: OutboxEntry, error: unknown): OutboxStatus`
- `static outstanding(checkpoint: ResumableCheckpoint): Set<string>` — Calls whose results are not yet held by the platform.

### `src/tools/reconciler.ts`

#### `PlatformResultReconciler`

类。`class PlatformResultReconciler`

Classifies compensation entries against platform tool call records. It only classifies: a result whose platform state is unknown is never replayed.

- `constructor(records: ToolCallRecordClient, suspendedCalls?: SuspendedToolCallClient | undefined, init?: `
- `classify(flowId: string, sessionId: string, runId: string | undefined, callIdsByMessage: CallIdsByMessage): Promise<ReconcileVerdict>`
- `suspendAccepted(payload: Payload): Promise<boolean>` — Whether the platform already accepted the suspend declaration carried by `payload`. A waiting/uncertain record proves the declaration was received and must not be re-posted; the final result arrives through the external channel. Unknown states never resolve.
- `classifyClientPayload(payload: Payload): Promise<ReconcileVerdict>`
- `classifyCheckpointPayload(results: unknown, flowId: string, sessionId: string, runId: string | undefined): Promise<ReconcileVerdict>`
- `classifyCheckpointCalls(results: unknown, flowId: string, sessionId: string, runId: string | undefined, callIds: readonly string[]): Promise<ReconcileVerdict>`

#### `ReconcileVerdict`

值。

无说明。

```ts
ReconcileVerdict: { readonly RECEIVED: "received"; readonly DISCARD_PAUSED: "discard_paused"; readonly UNKNOWN: "unknown"; }
```

#### `reconcileOutboxDeadLetters`

函数。

Resolves dead-letter entries against platform records on reconnect. Received, pause-frozen or cancelled entries are deleted; unknown states are kept and never replayed.

```ts
function reconcileOutboxDeadLetters(outbox: InMemoryReportOutbox, records: ToolCallRecordClient, suspendedCalls?: SuspendedToolCallClient, init?: { logger?: Logger; }): Promise<number>;
```

### `src/tools/outbox.ts`

#### `FileReportOutbox`

类。`class FileReportOutbox extends InMemoryReportOutbox`

One JSON file per entry under `<stateDirectory>/report-outbox`.

- `directory: string`
- `quarantineDirectory: string`
- `constructor(stateDirectory: string, limits?: Partial<OutboxLimits>, init?: `
- `get isPersistent(): boolean`

#### `InMemoryReportOutbox`

类。`class InMemoryReportOutbox`

Keeps unsent results in memory; entries survive retries inside one process only.

- `limits: OutboxLimits`
- `constructor(limits?: Partial<OutboxLimits>, init?: `
- `get isPersistent(): boolean`
- `put(proposed: OutboxEntry): OutboxEntry`
- `find(id: string): OutboxEntry | undefined`
- `list(type: OutboxType): OutboxEntry[]` — Pending and reporting entries of one type, oldest first; dead letters are excluded.
- `listAll(): OutboxEntry[]`
- `forCheckpoint(checkpointId: string): OutboxEntry[]`
- `markReporting(id: string): OutboxEntry`
- `markRetry(id: string, error: string, backoffSeconds: number): OutboxEntry`
- `markDeadLetter(id: string, error: string): OutboxEntry`
- `delete(id: string): void`

#### `OUTBOX_LIMIT_DEFAULTS`

值。

无说明。

`OUTBOX_LIMIT_DEFAULTS: OutboxLimits`

#### `OutboxEntry`

类。`class OutboxEntry`

One result that still has to reach the platform; the payload is a deep-frozen JSON value.

- `id: string`
- `type: OutboxType`
- `dedupeKey: string`
- `payload: unknown`
- `status: OutboxStatus`
- `flowId: string | undefined`
- `sessionId: string | undefined`
- `messageId: string | undefined`
- `runId: string | undefined`
- `callId: string | undefined`
- `checkpointId: string | undefined`
- `checkpointVersion: number`
- `submissionId: string | undefined`
- `submissionHash: string | undefined`
- `createdAtEpochMs: number`
- `retryCount: number`
- `nextAttemptAtEpochMs: number`
- `lastError: string | undefined`
- `static create(init: `
- `copy(): OutboxEntry`
- `get isDue(): boolean`
- `toRecord(): Record<string, unknown>`
- `static fromRecord(value: unknown): OutboxEntry`

#### `OutboxStatus`

值。

无说明。

`OutboxStatus: { readonly PENDING: "pending"; readonly REPORTING: "reporting"; readonly DEAD_LETTER: "dead_letter"; }`

#### `OutboxType`

值。

无说明。

```ts
OutboxType: { readonly CLIENT_TOOL_RESULT: "client_tool_result"; readonly CHECKPOINT_TOOL_RESULTS: "checkpoint_tool_results"; }
```

#### `canonicalText`

函数。

JSON with sorted keys and no padding, so equal payloads compare equal.

`function canonicalText(value: unknown): string;`

#### `checkpointResultsEntry`

函数。

无说明。

```ts
function checkpointResultsEntry(init: { readonly flowId: string; readonly sessionId: string; readonly runId: string; readonly checkpointId: string; readonly checkpointVersion: number; readonly submissionId: string; readonly payload: readonly Record<string, unknown>[]; }): OutboxEntry;
```

#### `clientResultEntry`

函数。

无说明。

`function clientResultEntry(payload: Record<string, unknown>): OutboxEntry;`

#### `entryId`

函数。

无说明。

`function entryId(type: OutboxType, dedupeKey: string): string;`

#### `newSubmissionId`

函数。

Same content on the same checkpoint yields the same id, so retries stay idempotent.

`function newSubmissionId(checkpointId: string, payload: readonly unknown[]): string;`

#### `payloadHash`

函数。

无说明。

`function payloadHash(payload: unknown): string;`

#### `resolveOutboxLimits`

函数。

无说明。

`function resolveOutboxLimits(init?: Partial<OutboxLimits>): OutboxLimits;`

#### `OutboxLimits`

接口。`interface OutboxLimits`

无说明。

- `maxEntries: number`
- `maxEntryBytes: number`
- `maxTotalBytes: number`
- `maxRetries: number`

#### `PreparedToolResults`

接口。`interface PreparedToolResults`

无说明。

- `entry: OutboxEntry | undefined`
- `toolResults: Record<string, unknown>[]`
- `persisted: boolean`

### `src/transport/protocol.ts`

#### `StreamProtocolResolver`

类。`class StreamProtocolResolver`

Resolves the stream protocol for AUTO from /api/v1/config; an explicit configuration always wins.

- `constructor(rest: RestClient, configured?: StreamProtocolValue, logger?: Logger)`
- `get automatic(): boolean`
- `resolve(): Promise<StreamProtocolValue>`
- `refresh(): Promise<StreamProtocolValue>`

### `src/watchdog.ts`

#### `StreamIdleWatchdog`

类。`class StreamIdleWatchdog`

Stream-level idle guard: while a tool runs, the tool period applies instead of the idle period.

- `static deriveToolTimeoutMs(maxRegisteredMs: number | undefined): number`
- `constructor(idleTimeoutMs: number, toolTimeoutMs: number)`
- `get effectiveTimeoutMs(): number | undefined` — Undefined disables the check.
- `toolStarted(): void`
- `toolFinished(): void`

#### `withIdleWatchdog`

函数。

Fails the source with `StreamIdleTimeoutError` when no event arrives in time and aborts the transport so its connection is released. The timer only runs while waiting for an event.

```ts
function withIdleWatchdog<T>(source: AsyncIterable<T>, watchdog: StreamIdleWatchdog, abort: AbortController): AsyncGenerator<T, void, undefined>;
```

### `src/skills/models.ts`

#### `DEFAULT_SKILL_LIMITS`

值。

无说明。

`DEFAULT_SKILL_LIMITS: SkillLimits`

#### `EMPTY_SKILL_SUPPLY`

值。

无说明。

`EMPTY_SKILL_SUPPLY: SkillSupplySnapshot`

#### `SkillDefinition`

类。`class SkillDefinition`

无说明。

- `name: string`
- `body: string`
- `source: SkillSource`
- `id: string | undefined`
- `slug: string | undefined`
- `description: string | undefined`
- `homepage: string | undefined`
- `category: string | undefined`
- `prerequisites: readonly string[]`
- `files: readonly ClientSkillFile[]`
- `metadata: JsonValue`
- `summary: string | undefined`
- `skillFile: string | undefined`
- `skillDir: string | undefined`
- `relativeDir: string | undefined`
- `enabled: boolean`
- `version: string | undefined`
- `elevatedRisk: boolean`
- `constructor(init: SkillDefinitionInit)`
- `get key(): string`
- `matches(candidate: string): boolean`
- `with(changes: Partial<SkillDefinitionInit>): SkillDefinition`
- `asClient(init: `
- `missingEnvironment(environ?: Readonly<Record<string, string | undefined>>): string[]`

#### `SkillQuery`

类。`class SkillQuery`

无说明。

- `flowId: string`
- `sessionId: string`
- `requestMode: string`
- `principal: string`
- `availableTools: ReadonlySet<string> | undefined`
- `constructor(init: `

#### `SkillSelection`

类。`class SkillSelection`

无说明。

- `requestedNames: readonly string[]`
- `defaultNames: readonly string[]`
- `localSupplyEnabled: boolean`
- `allowedSkills: ReadonlySet<string> | undefined`
- `constructor(init?: `

#### `SkillSupplyPolicy`

类。`class SkillSupplyPolicy`

无说明。

- `localEnabled: boolean`
- `platformEnabled: boolean`
- `toleratePlatformFailure: boolean`
- `constructor(init?: Partial<SkillSupplyPolicy>)`
- `static localOnly(): SkillSupplyPolicy`

#### `SkillSupplySnapshot`

类。`class SkillSupplySnapshot`

无说明。

- `packages: readonly ClientSkillPackage[]`
- `requestedSkillNames: readonly string[]`
- `diagnostics: readonly string[]`
- `constructor(packages?: readonly ClientSkillPackage[], requestedSkillNames?: readonly string[], diagnostics?: readonly string[])`
- `asWire(): JsonObject[]`
- `subset(allowedNames: Iterable<string>): SkillSupplySnapshot`

#### `clientSkillAsWire`

函数。

无说明。

`function clientSkillAsWire(skill: ClientSkillDefinition): JsonObject;`

#### `clientSkillFileAsWire`

函数。

无说明。

`function clientSkillFileAsWire(file: ClientSkillFile): JsonObject;`

#### `clientSkillPackageAsWire`

函数。

无说明。

`function clientSkillPackageAsWire(pkg: ClientSkillPackage): JsonObject;`

#### `skillKey`

函数。

无说明。

`function skillKey(value: string | null | undefined): string;`

#### `summarizeSkill`

函数。

无说明。

`function summarizeSkill(body: string): string;`

#### `validateSkillPackagePayloads`

函数。

Validates caller-supplied `client_skill_packages` wire payloads before they are sent.

`function validateSkillPackagePayloads(packages: readonly unknown[]): void;`

#### `validateSkillPackages`

函数。

无说明。

`function validateSkillPackages(packages: readonly ClientSkillPackage[]): void;`

#### `ClientSkillDefinition`

接口。`interface ClientSkillDefinition`

无说明。

- `name: string`
- `slug?: string`
- `description?: string`
- `homepage?: string`
- `category?: string`
- `prerequisites?: readonly string[]`
- `files?: readonly ClientSkillFile[]`
- `metadata?: JsonValue`
- `summary?: string`
- `content?: string`
- `summaryOnly?: boolean`
- `skillDir?: string`
- `rootDir?: string`
- `source?: string`
- `relativeDir?: string`
- `enabled?: boolean`
- `version?: string`

#### `ClientSkillFile`

接口。`interface ClientSkillFile`

无说明。

- `path: string`
- `source?: string`
- `description?: string`

#### `ClientSkillPackage`

接口。`interface ClientSkillPackage`

无说明。

- `packageName: string`
- `skills: readonly ClientSkillDefinition[]`
- `rootDir?: string`
- `bundled?: boolean`

#### `SkillDefinitionInit`

接口。`interface SkillDefinitionInit`

无说明。

- `name: string`
- `body: string`
- `source: SkillSource`
- `id?: string`
- `slug?: string`
- `description?: string`
- `homepage?: string`
- `category?: string`
- `prerequisites?: readonly string[]`
- `files?: readonly ClientSkillFile[]`
- `metadata?: JsonValue`
- `summary?: string`
- `skillFile?: string`
- `skillDir?: string`
- `relativeDir?: string`
- `enabled?: boolean`
- `version?: string`
- `elevatedRisk?: boolean`

#### `SkillLimits`

接口。`interface SkillLimits`

无说明。

- `maxSkills: number`
- `maxDepth: number`
- `maxEntries: number`
- `maxFileBytes: number`
- `maxTotalBytes: number`
- `maxBodyChars: number`
- `maxFilesPerSkill: number`

### `src/skills/constants.ts`

#### `SkillSource`

值。

无说明。

```ts
SkillSource: { readonly WORKSPACE: "workspace"; readonly USER: "user"; readonly COMPAT: "compat"; readonly BUNDLED: "bundled"; readonly PLATFORM: "platform"; }
```

#### `SkillSyncMode`

值。

无说明。

`SkillSyncMode: { readonly DISABLED: "DISABLED"; readonly CONFIRM: "CONFIRM"; readonly AUTO: "AUTO"; }`

#### `SkillSyncStatus`

值。

无说明。

```ts
SkillSyncStatus: { readonly DISABLED: "DISABLED"; readonly CONFIRMATION_REQUIRED: "CONFIRMATION_REQUIRED"; readonly INSTALLED: "INSTALLED"; readonly REJECTED: "REJECTED"; }
```

#### `SkillSourceValue`

值。

无说明。

```ts
SkillSource: { readonly WORKSPACE: "workspace"; readonly USER: "user"; readonly COMPAT: "compat"; readonly BUNDLED: "bundled"; readonly PLATFORM: "platform"; }
```

#### `SkillSyncModeValue`

值。

无说明。

`SkillSyncMode: { readonly DISABLED: "DISABLED"; readonly CONFIRM: "CONFIRM"; readonly AUTO: "AUTO"; }`

#### `SkillSyncStatusValue`

值。

无说明。

```ts
SkillSyncStatus: { readonly DISABLED: "DISABLED"; readonly CONFIRMATION_REQUIRED: "CONFIRMATION_REQUIRED"; readonly INSTALLED: "INSTALLED"; readonly REJECTED: "REJECTED"; }
```

### `src/skills/parser.ts`

#### `SkillDocumentParser`

类。`class SkillDocumentParser`

无说明。

- `parse(markdown: string, init: `

#### `safeSkillRelativePath`

函数。

无说明。

`function safeSkillRelativePath(value: string): string;`

### `src/skills/providers.ts`

#### `BundledSkillProvider`

类。`class BundledSkillProvider implements SkillProvider`

Reads packaged skill directories that ship with an application; nothing is discovered implicitly.

- `constructor(roots: readonly string[], init?: `
- `get source(): SkillSource`
- `discover(): Promise<DiscoveredSkills>`
- `load(skill: SkillDefinition): Promise<SkillDefinition>`

#### `FileSystemSkillProvider`

类。`class FileSystemSkillProvider implements SkillProvider`

Reads `SKILL.md` documents below one directory; symlinks and hidden entries are skipped.

- `constructor(root: string, source: SkillSource, init?: `
- `get source(): SkillSource`
- `discover(): Promise<DiscoveredSkills>`
- `load(skill: SkillDefinition): Promise<SkillDefinition>`

#### `PlatformSkillProvider`

类。`class PlatformSkillProvider implements SkillProvider`

Platform skill catalog with a bounded time-limited cache of loaded content.

- `constructor(client: SkillClient, init?: `
- `get source(): SkillSource`
- `discover(query: SkillQuery): Promise<DiscoveredSkills>`
- `load(skill: SkillDefinition, query: SkillQuery): Promise<SkillDefinition>`

#### `DiscoveredSkills`

接口。`interface DiscoveredSkills`

无说明。

- `skills: readonly SkillDefinition[]`
- `diagnostics: readonly string[]`

#### `SkillProvider`

接口。`interface SkillProvider`

无说明。

- `source: SkillSource`
- `discover(query: SkillQuery): Promise<DiscoveredSkills>`
- `load(skill: SkillDefinition, query: SkillQuery): Promise<SkillDefinition>`

### `src/skills/supplier.ts`

#### `SkillRegistry`

类。`class SkillRegistry`

Merges the catalogs of all providers; an earlier source wins for the same skill key.

- `constructor(providers: readonly SkillProvider[])`
- `discover(query: SkillQuery, init: `
- `load(skill: SkillDefinition, query: SkillQuery, discovery: SkillDiscovery): Promise<SkillDefinition>`

#### `SkillSupplier`

类。`class SkillSupplier`

Turns the visible skills of one request into the client skill packages sent to the platform.

- `registry: SkillRegistry`
- `policy: SkillSupplyPolicy`
- `constructor(registry: SkillRegistry, policy?: SkillSupplyPolicy)`
- `supply(query: SkillQuery, selection: SkillSelection): Promise<SkillSupplySnapshot>`
- `visibleSkills(query: SkillQuery, selection: SkillSelection): Promise<SkillDefinition[]>`
- `find(query: SkillQuery, selection: SkillSelection, reference: string): Promise<SkillDefinition | undefined>`
- `fetch(query: SkillQuery, selection: SkillSelection, reference: string): Promise<SkillDefinition | undefined>`

#### `SkillDiscovery`

接口。`interface SkillDiscovery`

无说明。

- `skills: readonly SkillDefinition[]`
- `providers: ReadonlyMap<string, SkillProvider>` — Owning provider of each discovered skill, keyed by `SkillDefinition.key`.
- `diagnostics: readonly string[]`

### `src/skills/manager.ts`

#### `SkillManager`

类。`class SkillManager`

Creates, uploads and deletes skills in the configured workspace and user directories.

- `workspaceSkills: string | undefined`
- `userSkills: string | undefined`
- `client: SkillClient | undefined`
- `constructor(workspaceSkills: string | undefined, userSkills: string | undefined, client?: SkillClient)`
- `create(scope: SkillSource, slug: string, markdown: string, init?: ` — Writes `markdown` as `<root>/<slug>/SKILL.md`. The frontmatter name is the display name; only document validity is enforced, not name == slug.
- `upload(skill: SkillDefinition, init?: `
- `delete(skill: SkillDefinition): Promise<void>`
- `installArchive(userSkills: string | undefined, slug: string, archive: Uint8Array): Promise<void>`

#### `SkillSynchronizer`

类。`class SkillSynchronizer`

Installs platform skill packages into the user directory, gated by the sync mode: DISABLED never installs, CONFIRM asks `confirmation(slug)` first, AUTO installs.

- `client: SkillClient | undefined`
- `userSkills: string | undefined`
- `mode: SkillSyncModeValue`
- `confirmation: ((slug: string) => boolean | Promise<boolean>) | undefined`
- `manager: SkillManager`
- `constructor(client: SkillClient | undefined, userSkills: string | undefined, mode?: SkillSyncModeValue, confirmation?: (slug: string) => boolean | Promise<bool…`
- `install(skill: SkillDefinition, archive: Uint8Array): Promise<SkillSyncStatusValue>`

### `src/skills/tools.ts`

#### `SkillTools`

类。`class SkillTools`

Registers `skill_list`, `skill_fetch`, `skill_create`, `skill_upload` and `skill_delete`.

- `constructor(supplier: SkillSupplier, manager: SkillManager, defaultNames?: readonly string[])`
- `register(plugins: PluginManager): void`
- `list(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult>`
- `fetch(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult>`
- `create(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult>`
- `upload(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult>`
- `delete(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult>`

### `src/skills/archives.ts`

#### `MAX_ARCHIVE_ENTRIES`

值。

无说明。

`MAX_ARCHIVE_ENTRIES = 64`

#### `MAX_ARCHIVE_ENTRY_BYTES`

值。

无说明。

`MAX_ARCHIVE_ENTRY_BYTES = 1000000`

#### `MAX_ARCHIVE_TOTAL_BYTES`

值。

无说明。

`MAX_ARCHIVE_TOTAL_BYTES = 4000000`

#### `createSkillArchive`

函数。

Packs a validated local skill into `{slug}/SKILL.md` plus its declared files.

`function createSkillArchive(skill: SkillDefinition): Promise<Uint8Array>;`

#### `inspectSkillArchive`

函数。

Inflates an uploaded package under the expansion limits; returns relative path to content.

`function inspectSkillArchive(archive: Uint8Array): Promise<Map<string, Uint8Array>>;`

#### `readDeclaredSkillFile`

函数。

无说明。

`function readDeclaredSkillFile(skill: SkillDefinition, requested: string): Promise<string>;`

#### `safeArchivePath`

函数。

无说明。

`function safeArchivePath(value: string): string;`

#### `validateSkillSlug`

函数。

无说明。

`function validateSkillSlug(slug: string): void;`

### `src/mcp/base.ts`

#### `MCP_PROTOCOL_VERSION`

值。

无说明。

`MCP_PROTOCOL_VERSION = "2025-03-26"`

#### `McpError`

类。

无说明。

`class McpError extends TaiyiFlowError { }`

#### `McpClient`

接口。`interface McpClient`

The half of an MCP client that the tool registration needs.

- `listTools(): Promise<readonly McpTool[]>`
- `callTool(toolName: string, args: JsonObject, init?: `
- `close(): Promise<void>`

#### `McpTool`

接口。`interface McpTool`

无说明。

- `name: string`
- `description: string`
- `inputSchema: JsonObject`

#### `parseTools`

函数。

无说明。

`function parseTools(result: JsonObject): McpTool[];`

#### `parseResult`

函数。

无说明。

`function parseResult(payload: unknown, requestId: number, method: string): JsonObject;`

#### `registerTools`

函数。

Registers every server tool as `c_{serverName}_{tool}` on the plugin manager, so it passes through the same permission, Hook, cancellation and reporting chain as local tools.

```ts
function registerTools(client: McpClient, serverName: string, pluginManager: PluginManager, init?: { readonly transport?: string; readonly telemetry?: Telemetry; }): Promise<string[]>;
```

### `src/mcp/http.ts`

#### `StreamableHttpMcpClient`

类。`class StreamableHttpMcpClient implements McpClient`

Speaks MCP Streamable HTTP over one POST endpoint; JSON and SSE responses are both read.

- `serverUrl: string`
- `constructor(serverUrl: string, init?: StreamableHttpMcpInit)`
- `get sessionId(): string | undefined` — The session the server granted during `initialize`, when it issued one.
- `listTools(): Promise<readonly McpTool[]>`
- `callTool(toolName: string, args: Readonly<Record<string, unknown>>, init?: ` — A cancelled call rejects with the abort reason and is never replayed.
- `registerTools(serverName: string, pluginManager: PluginManager, init?: `
- `close(): Promise<void>` — Ends the server session when one was granted; safe to call more than once.

#### `StreamableHttpMcpInit`

接口。`interface StreamableHttpMcpInit`

无说明。

- `headers?: Readonly<Record<string, string>>`
- `timeoutMs?: number`
- `maxResponseBytes?: number`
- `fetch?: typeof globalThis.fetch` — Replaces the global `fetch`, for tests and custom agents.
- `logger?: Logger`

### `src/mcp/stdio.ts`

#### `DEFAULT_INHERITED_ENVIRONMENT`

值。

无说明。

`DEFAULT_INHERITED_ENVIRONMENT: readonly string[]`

#### `StdioMcpClient`

类。`class StdioMcpClient implements McpClient`

One MCP server process; requests are newline- or `Content-Length:`-framed JSON-RPC over stdio.

- `constructor(config: StdioMcpServerConfig, policy: StdioMcpPolicy, init?: StdioMcpClientInit)`
- `get pendingCount(): number`
- `get isClosed(): boolean`
- `get isAlive(): boolean`
- `listTools(): Promise<readonly McpTool[]>`
- `callTool(toolName: string, args: JsonObject, init?: ` — A cancelled call rejects with the abort reason and is never replayed.
- `close(): Promise<void>` — Stops the process and fails every pending request; safe to call more than once.

#### `StdioMcpManager`

类。`class StdioMcpManager implements CloseablePlugin`

Owns one client process per distinct configuration, within the policy's server limit.

- `constructor(policy: StdioMcpPolicy, init?: StdioMcpManagerInit)`
- `get instanceCount(): number`
- `instance(config: StdioMcpServerConfig): StdioMcpClient`
- `listTools(config: StdioMcpServerConfig): Promise<readonly McpTool[]>`
- `callTool(config: StdioMcpServerConfig, toolName: string, args: JsonObject): Promise<JsonObject>`
- `registerTools(serverName: string, config: StdioMcpServerConfig, pluginManager: PluginManager, init?: `
- `close(): Promise<void>`

#### `StdioMcpPolicy`

类。`class StdioMcpPolicy`

Denies every command and environment variable until the application allows it.

- `workspace: string`
- `allowedCommands: ReadonlySet<string>`
- `allowedEnvironment: ReadonlySet<string>`
- `trustServerConfig: boolean`
- `inheritedEnvironment: ReadonlySet<string>`
- `maxServers: number`
- `maxArguments: number`
- `maxArgumentChars: number`
- `maxFrameBytes: number`
- `maxLifetimeMs: number`
- `stopTimeoutMs: number`
- `constructor(init: StdioMcpPolicyInit)`
- `validate(config: StdioMcpServerConfig): void`
- `workingDirectory(config: StdioMcpServerConfig): string`
- `environment(config: StdioMcpServerConfig): Record<string, string>` — The child sees only inherited names that exist and the configuration's allowed variables.

#### `StdioMcpServerConfig`

类。`class StdioMcpServerConfig`

The values stay in private fields so that debuggers and logs never print arguments or secrets.

- `#private`
- `constructor(command: string, args?: readonly string[], env?: Environment, cwd?: string)`
- `get command(): string`
- `get args(): readonly string[]`
- `get env(): Environment`
- `get cwd(): string | undefined`
- `static parse(value: string, environment?: Environment): StdioMcpServerConfig` — Reads a `stdio://command arg` line or a `data:` URI that carries a JSON object.
- `static fromDict(value: unknown): StdioMcpServerConfig`
- `get cacheKey(): string` — Identical configurations share one process; secrets take part in the hash only.
- `toString(): string`

#### `takeFrames`

函数。

Removes whole frames from the start of `buffer`; what remains is an unfinished frame.

`function takeFrames(buffer: Buffer, limit: number): { readonly frames: readonly Buffer[]; readonly rest: Buffer; };`

#### `StdioMcpClientInit`

接口。`interface StdioMcpClientInit`

无说明。

- `requestTimeoutMs?: number`
- `processFactory?: StdioMcpProcessFactory`
- `onTermination?: (client: StdioMcpClient) => void`

#### `StdioMcpManagerInit`

接口。`interface StdioMcpManagerInit`

无说明。

- `requestTimeoutMs?: number`
- `processFactory?: StdioMcpProcessFactory`

#### `StdioMcpPolicyInit`

接口。`interface StdioMcpPolicyInit`

无说明。

- `workspace: string`
- `allowedCommands?: readonly string[]`
- `allowedEnvironment?: readonly string[]`
- `trustServerConfig?: boolean` — The configuration comes from a source the application trusts, so its command and environment variables need no allowlist.
- `inheritedEnvironment?: readonly string[]`
- `maxServers?: number`
- `maxArguments?: number`
- `maxArgumentChars?: number`
- `maxFrameBytes?: number`
- `maxLifetimeMs?: number`
- `stopTimeoutMs?: number`

#### `StdioMcpProcess`

接口。`interface StdioMcpProcess`

The part of `ChildProcess` the client depends on; tests supply a fake.

- `stdin: Writable`
- `stdout: Readable`
- `stderr: Readable`
- `exitCode: number | null` — Set once the process ended, `null` while it is running.
- `exited: Promise<void>` — Resolves when the process ended and its streams closed.
- `kill(signal?: NodeJS.Signals): void`

#### `StdioMcpProcessFactory`

类型。

无说明。

```ts
type StdioMcpProcessFactory = (command: string, args: readonly string[], options: { readonly cwd: string; readonly env: Readonly<Record<string, string>>; }) => Promise<StdioMcpProcess>;
```

#### `StdioMcpServerConfigInit`

接口。`interface StdioMcpServerConfigInit`

无说明。

- `command: string`
- `args?: readonly string[]`
- `env?: Environment`
- `cwd?: string`

### `src/collaboration/client.ts`

#### `COLLABORATION_CLIENT_TYPES`

值。

无说明。

`COLLABORATION_CLIENT_TYPES: readonly ["text", "agentbot", "assistant"]`

#### `ROLE_COLLABORATION_WORKER`

值。

无说明。

`ROLE_COLLABORATION_WORKER = "collaboration_worker"`

#### `ROLE_PRIMARY_CLI`

值。

无说明。

`ROLE_PRIMARY_CLI = "primary_cli"`

#### `WORKER_CAPABILITIES`

值。

无说明。

`WORKER_CAPABILITIES: string`

#### `CollaborationPlugin`

类。`class CollaborationPlugin`

The optional collaboration link. Nothing connects until `start()` is called; the socket lives at `/api/v1/agents/client/websocket` and carries `{type, event, payload}` envelopes.

- `constructor(baseUrl: string, init?: CollaborationInit)`
- `get isConnected(): boolean` — True once the platform answered the handshake with `connection.ready`.
- `get isRunning(): boolean`
- `get principalId(): string | undefined` — The principal the platform confirmed in `connection.ready`.
- `get lastConnectionError(): string | undefined`
- `get lastHeartbeatAt(): string | undefined` — UTC time of the last connect success or inbound frame; undefined before the first one.
- `get taskCount(): number`
- `onTask(handler: TaskHandler): this` — Background task handler; the signal aborts when the plugin closes.
- `onTaskDispatch(handler: TaskDispatchHandler): this` — Replaces the background handler; return true once the task is accepted.
- `onTaskCancel(handler: (cancel: TaskCancel) => MaybePromise<void>): this`
- `onScheduleCancel(handler: ScheduleCancelHandler): this`
- `onTaskSnapshot(handler: PayloadHandler): this`
- `onRelease(handler: ReleaseHandler): this`
- `onNotification(handler: PayloadHandler): this` — Handles notification.v1 deliveries; each delivery is acknowledged automatically.
- `onResumeRequested(handler: ResumeRequestHandler): this`
- `onCheckpointState(handler: PayloadHandler): this`
- `onOriginAvailable(handler: PayloadHandler): this`
- `onConnectionReady(handler: PayloadHandler): this`
- `onKicked(handler: KickedHandler): this`
- `onConnectionError(handler: ConnectionErrorHandler): this` — Handles `connection.error` refusals; a license terminal limit also stops reconnecting.
- `onConnectionLost(handler: ConnectionLostHandler): this` — Observes established connections dropping; fires once per lost connection.
- `start(): Promise<void>`
- `close(): Promise<void>` — Stops reconnecting, closes the socket and aborts background tasks; safe to call twice.
- `sendSessionUpdate(sessionId: string | undefined): Promise<boolean>`
- `fetchRecentNotifications(limit: number, cursor?: string): Promise<boolean>` — Requests unread recent notifications; the platform chains replies along `next_cursor`.
- `markNotificationRead(deliveryId: string): Promise<boolean>`
- `sendResumeNotificationAck(notificationId: string, checkpointId: string, checkpointVersion: number, result?: string): Promise<boolean>` — Acknowledges a resume notification over REST first and over the socket as a fallback. The platform redelivers the same notification until one channel settles.
- `sendTaskAck(taskId: string, expectedVersion?: number): Promise<boolean>`
- `sendTaskResult(taskId: string, result: unknown, expectedVersion?: number): Promise<boolean>`
- `sendTaskError(taskId: string, error: string, expectedVersion?: number): Promise<boolean>`
- `sendTaskStatus(taskId: string, status: string, expectedVersion?: number, statusPayload?: Payload): Promise<boolean>` — Rejects when the socket is absent, so terminal confirmations are never dropped silently and callers can enter their report-unknown compensation path.
- `sendScheduleAck(scheduleId: string, runRecordId: string): Promise<boolean>`
- `sendScheduleStatus(scheduleId: string, runRecordId: string, status: string, init?: `
- `sendScheduleResult(scheduleId: string, runRecordId: string, result: unknown): Promise<boolean>`
- `sendScheduleError(scheduleId: string, runRecordId: string, error: string): Promise<boolean>`
- `reconnectDelay(attempt: number): number` — The delay before the given reconnect attempt, jittered between half the ceiling and the ceiling.

#### `connectionErrorSummary`

函数。

Reports only the outermost error class name and an HTTP status code; messages, URLs and headers may carry credentials and never enter the summary.

`function connectionErrorSummary(error: unknown): string;`

#### `CollaborationClientType`

类型。

无说明。

`type CollaborationClientType = (typeof COLLABORATION_CLIENT_TYPES)[number];`

#### `CollaborationInit`

接口。`interface CollaborationInit`

无说明。

- `apiKey?: string`
- `accessToken?: TokenProvider`
- `role?: CollaborationRole`
- `clientId?: string`
- `deviceId?: string`
- `instanceId?: string`
- `credentialHeaders?: Readonly<Record<string, string>>`
- `onUnauthorized?: () => Promise<void>`
- `heartbeatIntervalMs?: number`
- `inboundSilenceTimeoutMs?: number`
- `reconnectDelayMs?: number`
- `maxReconnectDelayMs?: number`
- `connectTimeoutMs?: number`
- `maxDispatchVersions?: number`
- `clientType?: CollaborationClientType`
- `deviceName?: string`
- `restPoster?: RestPoster`
- `logger?: Logger`

#### `CollaborationRole`

类型。

无说明。

`type CollaborationRole = typeof ROLE_COLLABORATION_WORKER | typeof ROLE_PRIMARY_CLI;`

#### `ConnectionErrorHandler`

类型。

无说明。

`type ConnectionErrorHandler = (error: TransportError) => MaybePromise<void>;`

#### `ConnectionLostHandler`

类型。

无说明。

`type ConnectionLostHandler = () => MaybePromise<void>;`

#### `KickedHandler`

类型。

无说明。

`type KickedHandler = (reason: string) => MaybePromise<void>;`

#### `Payload`

类型。

无说明。

`type Payload = Readonly<Record<string, unknown>>;`

#### `PayloadHandler`

类型。

无说明。

`type PayloadHandler = (payload: Payload) => MaybePromise<void>;`

#### `ReleaseHandler`

类型。

无说明。

`type ReleaseHandler = (push: ReleasePush) => MaybePromise<void>;`

#### `RestPoster`

类型。

无说明。

`type RestPoster = (path: string, body: Payload) => MaybePromise<unknown>;`

#### `ResumeRequestHandler`

类型。

无说明。

`type ResumeRequestHandler = (request: ResumeRequest) => MaybePromise<void>;`

#### `ScheduleCancelHandler`

类型。

无说明。

`type ScheduleCancelHandler = (cancel: ScheduleCancel) => MaybePromise<void>;`

#### `TaskDispatchHandler`

类型。

无说明。

`type TaskDispatchHandler = (task: TaskDispatch) => MaybePromise<boolean>;`

#### `TaskHandler`

类型。

无说明。

`type TaskHandler = (task: TaskDispatch, signal: AbortSignal) => MaybePromise<void>;`

### `src/collaboration/models.ts`

#### `ReleasePush`

类。`class ReleasePush`

无说明。

- `version: string`
- `payload: Readonly<Record<string, unknown>>`
- `constructor(version: string, payload: Readonly<Record<string, unknown>>)`

#### `ResumeRequest`

类。`class ResumeRequest`

An `agent_loop.resume_requested` body.

- `notificationId: string`
- `checkpointId: string`
- `checkpointVersion: number`
- `sessionId: string`
- `runId: string`
- `flowId: string`
- `resumeStage: string`
- `reason: string`
- `expiresAt: string | undefined`
- `payload: Readonly<Record<string, unknown>>`
- `static fromPayload(payload: Payload): ResumeRequest`

#### `ScheduleCancel`

类。`class ScheduleCancel`

A `schedule_task.cancel` body; a schedule run has no task id, so `runRecordId` is the cancel anchor.

- `scheduleId: string`
- `runRecordId: string`
- `cancelRequestId: string`
- `cancelRequestedAt: string`
- `payload: Readonly<Record<string, unknown>>`
- `static fromPayload(payload: Payload): ScheduleCancel`

#### `TaskCancel`

类。`class TaskCancel`

无说明。

- `taskId: string`
- `taskKind: string`
- `version: number`
- `sourcePrincipalType: string`
- `correlationId: string`
- `cancelRequestId: string`
- `cancelRequestedAt: string`
- `payload: Readonly<Record<string, unknown>>`
- `static fromPayload(payload: Payload): TaskCancel`

#### `TaskDispatch`

类。`class TaskDispatch`

A task the platform dispatched over the collaboration socket; `payload` keeps the raw envelope body.

- `taskId: string`
- `taskKind: string`
- `taskType: string`
- `version: number`
- `flowId: string`
- `inputValue: string`
- `sessionId: string`
- `childSessionId: string`
- `childRunId: string`
- `sourceSessionId: string`
- `sourceRunId: string`
- `sourceMessageId: string`
- `scheduleId: string`
- `runRecordId: string`
- `requestMode: string`
- `instanceId: string`
- `payload: Readonly<Record<string, unknown>>`
- `targetPrincipalId: string`
- `sourcePrincipalType: string`
- `sourcePrincipalId: string`
- `files: readonly string[] | undefined`
- `runOptions: Readonly<Record<string, unknown>>` — Dispatch run options (reasoning, thinking_effort, model, internet_search, knowledge scopes/docs).
- `static fromPayload(payload: Payload, taskType: string): TaskDispatch`
- `withVersion(version: number): TaskDispatch`

### `src/collaboration/schedule.ts`

#### `SchedulePlugin`

类。`class SchedulePlugin`

Runs callbacks on the collaboration link's clock; every callback reports its own outcome.

- `constructor(collaboration: CollaborationPlugin, init?: `
- `get taskCount(): number`
- `schedule(taskId: string, task: ScheduledTask, init: ` — Runs `task` every `periodMs`, starting after `initialDelayMs`; a repeated task id replaces the old one.
- `scheduleOnce(taskId: string, task: ScheduledTask, init: ` — Runs `task` once after `delayMs` and reports the outcome as the task's result or error.
- `cancel(taskId: string): boolean` — Stops the task; returns false when no such task is running.
- `close(): Promise<void>` — Stops every task; safe to call more than once.

#### `ScheduledTask`

类型。

无说明。

`type ScheduledTask = (signal: AbortSignal) => MaybePromise<void>;`

### `src/worker/tasks.ts`

#### `PlatformTaskReporter`

类。`class PlatformTaskReporter implements TaskReporter`

无说明。

- `constructor(rest: RestClient)`
- `setCancelledStatusSender(sender: CancelledStatusSender): this` — Wires the collaboration-WS sender for cancelled terminal confirmation.
- `setCancelledFeedbackIdentity(clientId: string, deviceId: string): this` — Enables the REST feedback channel for cancelled confirmation; without it only the WS sender is used.
- `setScheduleStatusSender(sender: ScheduleStatusSender): this` — Once wired, schedule reports travel over the WS only; a failed send raises instead of falling back to REST.
- `acknowledged(task: TaskDispatch): Promise<void>` — Report dispatched -> acknowledged for REST-only flows; schedule runs keep running semantics.
- `running(task: TaskDispatch, progress?: JsonValue): Promise<void>`
- `success(task: TaskDispatch, result: JsonValue): Promise<void>`
- `failure(task: TaskDispatch, error: string): Promise<void>`
- `timeout(task: TaskDispatch, error: string, durationMs?: number): Promise<void>`
- `cancelled(task: TaskDispatch, cancelRequestId: string): Promise<void>`

#### `TaskDetachedError`

类。

Local-only shutdown detach: the platform run stays RUNNING for a restarted instance.

`class TaskDetachedError extends TaiyiFlowError { }`

#### `TaskExecutionState`

值。

无说明。

```ts
TaskExecutionState: { readonly QUEUED: "queued"; readonly RUNNING: "running"; readonly PAUSED: "paused"; readonly SUCCESS: "success"; readonly FAILED: "failed"; readonly TIMEOUT: "timeout"; readonly CANCELLED: "cancelled"; readonly REPORT_UNKNOWN: "report_unknown"; }
```

#### `TaskExecutor`

类。`class TaskExecutor`

无说明。

- `constructor(handler: WorkerTaskHandler, reporter: TaskReporter, init?: `
- `get registrySize(): number`
- `prepare(task: TaskDispatch): TaskReservation`
- `reject(reservation: TaskReservation): void` — Gives up an accepted reservation, for example when the handler cannot be started.
- `execute(reservation: TaskReservation): Promise<TaskExecutionState>`
- `run(task: TaskDispatch): Promise<TaskRunResult>` — Runs `task` to a local terminal or `report_unknown` state without ever throwing.
- `stateOfTaskId(taskId: string): TaskExecutionState | undefined` — Local state of a collaboration task id; undefined when this worker has no record.
- `stateOf(task: TaskDispatch): TaskExecutionState | undefined`
- `registerControl(task: TaskDispatch, control: TaskControl): Promise<void>`
- `unregisterControl(task: TaskDispatch, control: TaskControl): void`
- `cancel(cancel: `
- `scheduleCancel(cancel: ` — Platform cancel of a schedule run, anchored on `runRecordId`.
- `pauseAll(): Promise<void>`
- `resumeAll(): Promise<void>`
- `cancelAll(requestPrefix: string): Promise<void>`
- `detachAll(): Promise<void>` — Local-only shutdown detach: releases local slots without cancelling or reporting to the platform, so tasks stay RUNNING server-side for a restarted instance.
- `completeAdopted(task: TaskDispatch, result?: JsonValue, error?: string): Promise<TaskExecutionState | undefined>` — Terminal outcome for an adopted task whose original run loop unwound during a local detach. Reports exactly once and never re-executes the task.
- `flushUnknownReports(): Promise<void>` — Retries terminal reports that earlier failed, after the connection is ready again.
- `reconcile(snapshot: Readonly<Record<string, unknown>>): void` — Restores local state from a platform task or run-record snapshot.

#### `TaskTimeoutError`

类。`class TaskTimeoutError extends TaiyiFlowError`

Client-side schedule budget exhausted; `durationMs` is the measured run time.

- `durationMs: number`
- `constructor(message?: string, durationMs?: number)`

#### `TaskCancelledError`

类。

无说明。

`class TaskCancelledError extends TaiyiFlowError { }`

#### `CancelledStatusSender`

类型。

Sends task.status(status=cancelled) over the collaboration WS; must raise when undeliverable.

```ts
type CancelledStatusSender = (taskId: string, cancelRequestId: string, expectedVersion: number | undefined) => Promise<void>;
```

#### `ProgressReporter`

类型。

无说明。

`type ProgressReporter = (progress: JsonValue) => Promise<void>;`

#### `ScheduleStatusReport`

接口。`interface ScheduleStatusReport`

无说明。

- `scheduleId: string`
- `runRecordId: string`
- `status: string`
- `result: Readonly<Record<string, unknown>> | undefined`
- `error: string | undefined`
- `durationMs: number | undefined`
- `cancelRequestId: string | undefined`

#### `ScheduleStatusSender`

类型。

Sends a schedule run report over the collaboration WS; must raise when undeliverable.

`type ScheduleStatusSender = (report: ScheduleStatusReport) => Promise<void>;`

#### `TaskControl`

接口。`interface TaskControl`

无说明。

- `pause(): Promise<void>`
- `resume(): Promise<void>`
- `cancel(): Promise<void>`
- `detach?(): Promise<void>` — Local-only detach for worker shutdown; defaults to cancel.
- `invalidate(): void`

#### `TaskExecution`

接口。`interface TaskExecution`

无说明。

- `key: string`
- `task: TaskDispatch`
- `state: TaskExecutionState`
- `result: JsonValue | undefined`
- `error: string | undefined`

#### `TaskReporter`

接口。`interface TaskReporter`

无说明。

- `running(task: TaskDispatch, progress?: JsonValue): Promise<void>`
- `success(task: TaskDispatch, result: JsonValue): Promise<void>`
- `failure(task: TaskDispatch, error: string): Promise<void>`
- `timeout?(task: TaskDispatch, error: string, durationMs: number): Promise<void>` — Only schedule run records accept the `timeout` status; other tasks fall back to failure.
- `cancelled(task: TaskDispatch, cancelRequestId: string): Promise<void>`

#### `TaskReservation`

接口。`interface TaskReservation`

无说明。

- `execution: TaskExecution`
- `accepted: boolean`

#### `TaskRunResult`

接口。`interface TaskRunResult`

无说明。

- `task_id: string`
- `status: TaskExecutionState`
- `result: JsonValue | undefined`
- `error: string | undefined`

#### `WorkerTaskHandler`

接口。`interface WorkerTaskHandler`

无说明。

- `execute(task: TaskDispatch, progress: ProgressReporter, signal: AbortSignal): JsonValue | Promise<JsonValue>` — `signal` aborts on cancel or local detach; a handler that ignores it is abandoned, not awaited.

### `src/worker/session-tasks.ts`

#### `SCHEDULE_DEFAULT_TIMEOUT_SECONDS`

值。

无说明。

`SCHEDULE_DEFAULT_TIMEOUT_SECONDS = 300`

#### `SCHEDULE_RECOVERY_DELAYS_MS`

值。

Wait before each disconnect-recovery round; the last rounds all wait the maximum delay.

`SCHEDULE_RECOVERY_DELAYS_MS: readonly number[]`

#### `AgentSessionTaskHandler`

类。`class AgentSessionTaskHandler implements WorkerTaskHandler`

Runs schedule dispatches. `request_mode` routes the run: `command` executes the prompt through the shell tool chain, `ask`/`plan`/`agent` start a chat with the persisted metadata applied. A client-side budget (`timeout_seconds`) interrupts local execution and reports timeout.

- `constructor(agentFor: (flowId: string) => ScheduleAgent, init?: AgentSessionTaskHandlerInit)`
- `execute(task: TaskDispatch, _progress: unknown, signal: AbortSignal): Promise<JsonObject>`
- `resumeAgentLoop(request: ResumeRequest, ack: (result: string) => Promise<void>): Promise<void>` — Platform-driven checkpoint resume. Unacknowledged failures propagate so the connection releases its dedup claim and the platform can redeliver; the per-key gate keeps retries from racing.
- `adoptWaitingTask(task: TaskDispatch): Promise<void>` — Restart reconciliation for a RUNNING task snapshot. Read-only: a session that still has waiting suspensions on the platform is adopted passively so a later resume notification can drive it here. Nothing is replayed and no task status is reported.
- `flushToolReports(): Promise<void>`
- `flushResumeReports(outbox?: InMemoryReportOutbox): Promise<void>` — Replays the persisted checkpoint submissions of the flows that have due entries.
- `recoverDisconnectedSessions(): Promise<void>` — Reconnect recovery round: single-flight, every disconnected session resumes. An explicit external trigger, so it also applies under the MANUAL policy; one failing session never aborts the round.
- `close(): Promise<void>`

#### `TextSegments`

类。`class TextSegments`

Full text plus the last AI message, split on `split_assistant_message`.

- `add(chunk: string): void`
- `split(): void`
- `get fullText(): string`
- `get lastText(): string`
- `since(marker: number): string[]` — Text appended after the first `marker` chunks.
- `get count(): number`

#### `checkScheduleRunRecord`

函数。

Run-record state before a recovery round. A missing record is superseded when other records exist and final when the list is empty; a newer `triggered_at` on another record supersedes this run.

`function checkScheduleRunRecord(records: readonly unknown[], runRecordId: string): RunRecordState;`

#### `pickScheduleCheckpoint`

函数。

Only network checkpoints that need no user resume are schedule-resumable.

```ts
function pickScheduleCheckpoint(checkpoints: readonly ResumableCheckpoint[], sessionId: string, runId: string): ResumableCheckpoint | undefined;
```

#### `scheduleBudgetSeconds`

函数。

`timeout_seconds` from the dispatch payload.

`function scheduleBudgetSeconds(task: TaskDispatch): number;`

#### `scheduleRecordsList`

函数。

A bare list or a paginated `{data: [...]}` runs response.

`function scheduleRecordsList(response: unknown): unknown[];`

#### `scheduleRecoveryDelayMs`

函数。

Wait before round `nextAttempt` (1-based); beyond the ladder the last step is used.

`function scheduleRecoveryDelayMs(nextAttempt: number, delays?: readonly number[]): number;`

#### `scheduleRunRetryDelayMs`

函数。

Ladder delay versus a network-freezing retry-after hint: the larger wins, the hint is capped.

`function scheduleRunRetryDelayMs(nextAttempt: number, retryAfterMs?: number, delays?: readonly number[]): number;`

#### `scheduleSummary`

函数。

Last AI message, think-stripped, truncated to 100 characters.

`function scheduleSummary(text: string): string;`

#### `stripThink`

函数。

Keeps only the non-think segments; an unclosed think block drops everything after the tag.

`function stripThink(text: string): string;`

#### `RunRecordState`

类型。

无说明。

`type RunRecordState = "final" | "superseded" | "active";`

#### `ScheduleAgent`

接口。`interface ScheduleAgent`

无说明。

- `workspace: string`
- `workspaceFor?(flowId: string, sessionId: string): string` — Per-session workspace directory; the task's working directory for relative paths.
- `bindSessionOwner?(flowId: string, sessionId: string, owner: string): void` — Shares the workspace of a session with the other sessions of the same owner key.
- `fileDelivery?: FileDelivery` — Worker-only task output delivery ledger (deliver_file).
- `platformMcp?: PlatformMcpConnector` — Worker-only platform MCP connector; connects a flow's via-client servers.
- `toolHooks: readonly ToolExecutionHook[]`
- `permissionHooks: readonly PermissionHook[]`
- `schedules: ScheduleClient`
- `execution: ExecutionController`
- `tools: ToolDispatcher`
- `createSession(init?: CreateSessionOptions): AgentSession`
- `sessionStatus(sessionId: string): Promise<Record<string, unknown> | undefined>`
- `renameSession(sessionId: string, sessionName: string): Promise<void>`
- `resolveFlowId(): Promise<string>`
- `suspendedTools: `
- `toolReporter: `
- `reconcileDeadLetters(): Promise<unknown>`
- `flushResumeReports(): Promise<void>`
- `close(): Promise<void>`

#### `ScheduleControlRegistrar`

类型。

无说明。

`type ScheduleControlRegistrar = (task: TaskDispatch, control: TaskControl, registered: boolean) => void | Promise<void>;`

#### `AgentSessionTaskHandlerInit`

接口。`interface AgentSessionTaskHandlerInit`

无说明。

- `onControl?: ScheduleControlRegistrar`
- `recoveryDelaysMs?: readonly number[]`
- `logger?: Logger`
- `onTaskWaiting?: (taskId: string, waitingCallIds: readonly string[]) => MaybePromise<void>` — Local-only observation of a tool_suspend freeze; the task stays RUNNING on the platform.
- `onAdoptedSuccess?: (task: TaskDispatch, result: JsonObject) => MaybePromise<void>` — Terminal outcome of a task adopted after a restart; never re-executes it.
- `onAdoptedFailure?: (task: TaskDispatch, error: string) => MaybePromise<void>`
- `defaultFlowId?: string` — Fallback flow for dispatches without a payload flow_id; `SERVER_DEFAULT` resolves `/api/v1/config`.
- `boundFlowId?: string` — A todo whose flow_id differs from this binding is refused; unset disables the check.
- `sessionPrincipalId?: () => string | undefined` — Session-ownership principal, resolved per request; undefined keeps the platform default.
- `sameOwnerProbe?: (task: TaskDispatch) => MaybePromise<boolean | undefined>` — Read-only proof that a todo's agent source principal belongs to this account.
- `mcpResolver?: SubtaskMcpResolver` — Resolves the client MCP server configurations a dialogue subtask is allowed to use.
- `sessionOwner?: (task: TaskDispatch) => string` — Owner key of a task's session workspace; unset keeps one directory per session.
- `sessionOwnerStore?: SessionOwnerStore` — Keeps the owner bindings across restarts; unset keeps them in memory only.

#### `WORKER_OWNED_SESSION_OWNER`

值。

Owner key of sessions the worker itself initiated: no source principal to share with.

`WORKER_OWNED_SESSION_OWNER = "worker"`

#### `sessionWorkspaceOwner`

函数。

Sessions of one source principal (a user or an agent) share a workspace; the rest are the worker's own.

`function sessionWorkspaceOwner(task: TaskDispatch): string;`

### `src/worker/approvals.ts`

#### `ApprovalChannel`

值。

无说明。

`ApprovalChannel: { readonly PLATFORM: "platform"; readonly LOCAL: "local"; }`

#### `DesktopApprovalForwarder`

类。`class DesktopApprovalForwarder`

没有配置审批 handler 时，把需要确认的工具调用挂起，交给桌面端审批面板处理。 挂起后平台暂停本次运行；用户在桌面端批准后平台续跑，模型会重新发起同一个工具调用， 此时查到之前挂起的那次调用已通过，就放行这一次。驳回或过期则视为新的申请，再次挂起。

- `constructor(supportSuspend: SupportSuspend, suspendedCalls: SuspendedCallLookup)`
- `evaluate(sessionId: string, toolCall: ToolCall, reason: string | undefined): Promise<PermissionResult>`

#### `WorkerApprovalHook`

类。`class WorkerApprovalHook`

无说明。

- `constructor(policy: PermissionPolicy | DecisionEvaluator, channel: ApprovalChannel, init?: WorkerApprovalHookInit)`
- `onPermission(sessionId: string, toolCall: ToolCall): Promise<PermissionDecision>`
- `evaluate(sessionId: string, toolCall: ToolCall): Promise<PermissionResult>`

#### `ApprovalAudit`

接口。`interface ApprovalAudit`

无说明。

- `record(sessionId: string, toolCall: ToolCall, decision: PermissionDecision): Promise<void> | void`

#### `DecisionEvaluator`

类型。

A decision evaluator: a `PermissionHook` plus the gate's `evaluate`.

```ts
type DecisionEvaluator = Pick<PermissionHook, "onPermission"> & { evaluate?(sessionId: string, toolCall: ToolCall): PermissionResult | Promise<PermissionResult>; };
```

#### `WorkerApprovalHookInit`

接口。`interface WorkerApprovalHookInit`

无说明。

- `approvalHandler?: DecisionEvaluator`
- `approvalAudit?: ApprovalAudit`
- `approvalForwarder?: DesktopApprovalForwarder`

### `src/worker/auth.ts`

#### `BOOTSTRAP_REJECTED_DETAIL`

值。

无说明。

```ts
BOOTSTRAP_REJECTED_DETAIL = "\u90E8\u7F72\u7968\u636E\u65E0\u6548\u6216\u5DF2\u8FC7\u671F\uFF0C\u8BF7\u5728\u684C\u9762\u7AEF\u91CD\u65B0\u5BFC\u51FA\u90E8\u7F72\u914D\u7F6E"
```

#### `STORED_CREDENTIAL_REJECTED_DETAIL`

值。

A ticket-bootstrapped worker has no usable ticket any more once its own token is rejected.

```ts
STORED_CREDENTIAL_REJECTED_DETAIL = "\u52A9\u7406\u767B\u5F55\u51ED\u8BC1\u5DF2\u5931\u6548\uFF0C\u8BF7\u5728\u684C\u9762\u7AEF\u91CD\u65B0\u5BFC\u51FA\u90E8\u7F72\u914D\u7F6E"
```

#### `PRINCIPAL_CREDENTIAL_HEADER`

值。

无说明。

`PRINCIPAL_CREDENTIAL_HEADER = "X-Taiyi-Principal-Credential"`

#### `PRINCIPAL_CREDENTIAL_PREFIX`

值。

无说明。

`PRINCIPAL_CREDENTIAL_PREFIX = "tyac-"`

#### `PersistentWorkerAuth`

类。`class PersistentWorkerAuth extends WorkerAuth`

无说明。

- `constructor(token: string, deviceId: string, store: CredentialStore, init?: PersistentWorkerAuthInit, bootstrap?: boolean)`
- `get supportsRefresh(): boolean`
- `get deviceId(): string | undefined`
- `get humanAccount(): boolean`
- `accessToken(): string`

#### `PrivateKeyWorkerAuth`

类。`class PrivateKeyWorkerAuth extends WorkerAuth`

Self-signing gateway credential: there is nothing to exchange, so signing replaces refreshing.

- `constructor(token: string, privateKey: string)`
- `get supportsRefresh(): boolean`
- `accessToken(): string`

#### `StaticWorkerAuth`

类。`class StaticWorkerAuth extends WorkerAuth`

API key or JWT: nothing to exchange, so a 401 is final.

- `constructor(token: string)`
- `accessToken(): string`

#### `WorkerAuth`

类。`abstract class WorkerAuth`

Gateway credential of a worker. A generation counter tells callers whether a token was replaced.

- `static apiKey(apiKey: string): WorkerAuth`
- `static jwt(token: string): WorkerAuth`
- `static rs256PrivateKey(token: string, privateKey: string): WorkerAuth` — Signs short-lived RS256 gateway tokens with an RSA private key, the same claims as the gateway's ApiHelper tokens (`iss` = the application token, `exp`). The token is signed once and reused; it is re-signed on use when its remaining lifetime falls below {@link PRIVATE_KEY_JWT_REFRESH_MARGIN_SECONDS}, and immediately after a 401. 
- `static persistentToken(token: string, deviceId: string, store: CredentialStore, init?: PersistentWorkerAuthInit): WorkerAuth`
- `static ssoTicket(ticket: string, store: CredentialStore, deviceId?: string, init?: PersistentWorkerAuthInit): WorkerAuth` — Bootstraps from a one-time deploy ticket: the worker trades it for a persistent token of its own and keeps that in the store. A stored credential wins over the ticket, so the ticket is only used on first start.
- `get generation(): number` — Increases whenever the access token may have changed.
- `get deviceId(): string | undefined`
- `get supportsRefresh(): boolean`
- `get humanAccount(): boolean` — A human-account credential (persistent token); false for service forms.
- `withPrincipalCredential(credential: string): this` — Overlays a `tyac-` principal credential on the gateway credential; it travels only in its own header.
- `get principalCredential(): string | undefined`
- `principalCredentialHeaders(): Record<string, string>`
- `accessToken(): string`
- `authenticate(baseUrl: string, authBaseUrl?: string): Promise<void>`
- `refresh(): Promise<boolean>`
- `refreshAfterUnauthorized(observedGeneration: number): Promise<boolean>` — Refreshes at most once per generation: callers that saw the same rejected token share the outcome instead of each re-exchanging the persistent token.
- `executeWithRetry<T>(operation: () => Promise<T>): Promise<T>` — Runs `operation`; a 401 triggers one refresh and one retry.
- `close(): Promise<void>`

#### `PRIVATE_KEY_ERROR`

值。

无说明。

`PRIVATE_KEY_ERROR = "Invalid private key for rs256_private_key: expected an RSA private key in PEM form"`

#### `PRIVATE_KEY_JWT_LIFETIME_SECONDS`

值。

Lifetime of a self-signed gateway token; the same as the backend's own gateway tokens.

`PRIVATE_KEY_JWT_LIFETIME_SECONDS = 300`

#### `PRIVATE_KEY_JWT_REFRESH_MARGIN_SECONDS`

值。

A token with less than this left is re-signed on use so it cannot expire in flight.

`PRIVATE_KEY_JWT_REFRESH_MARGIN_SECONDS = 60`

#### `PersistentWorkerAuthInit`

接口。`interface PersistentWorkerAuthInit`

无说明。

- `fetch?: typeof fetch`

### `src/worker/credentials.ts`

#### `CredentialStore`

接口。`interface CredentialStore`

无说明。

- `load(): PersistentCredentials | undefined`
- `save(credentials: PersistentCredentials): void`
- `clear(): void`

#### `EncryptedFileCredentialStore`

类。`class EncryptedFileCredentialStore implements CredentialStore`

AES-256-GCM credential file plus a separate 32-byte key file, both written with owner-only permissions.

- `constructor(credentialFile: string, keyFile: string, init?: EncryptedFileCredentialStoreInit)`
- `load(): PersistentCredentials | undefined`
- `save(credentials: PersistentCredentials): void`
- `clear(): void`

#### `PersistentCredentials`

类。`class PersistentCredentials`

Persistent token, device id and access token. Printing or serializing never reveals the values.

- `persistentToken: string`
- `deviceId: string`
- `accessToken: string`
- `constructor(persistentToken: string, deviceId: string, accessToken: string)`
- `toString(): string`
- `toJSON(): string`
- `[INSPECT](): string`

#### `EncryptedFileCredentialStoreInit`

接口。`interface EncryptedFileCredentialStoreInit`

无说明。

- `workspace?: string`
- `logger?: Logger`

### `src/worker/events.ts`

#### `WorkerEvent`

类。`class WorkerEvent`

A single worker observation. `action` is one of `connected` / `disconnected` / `kicked` / `refused` for connections, `started` / `finished` for tasks, `flushed` / `flush_failed` for the outbox and the error stage (`start` / `task` / `drain` / `report-outbox` / `hook`) for errors. Events carry identifiers and state only, never tokens or tool result bodies.

- `kind: WorkerEventKind`
- `action: string`
- `detail: Readonly<Record<string, unknown>>`
- `occurredAt: string`
- `constructor(init: WorkerEventInit)`

#### `WorkerEventKind`

值。

无说明。

```ts
WorkerEventKind: { readonly CONNECTION: "connection"; readonly TASK: "task"; readonly OUTBOX: "outbox"; readonly ERROR: "error"; }
```

#### `WorkerEventInit`

接口。`interface WorkerEventInit`

无说明。

- `kind: WorkerEventKind`
- `action: string`
- `detail?: Readonly<Record<string, unknown>>`
- `occurredAt?: string`

### `src/worker/health.ts`

#### `HealthServer`

类。`class HealthServer`

Minimal HTTP endpoint that answers `GET /health` from a status provider.

- `constructor(status: StatusProvider, port?: number, init?: HealthServerInit)`
- `get port(): number | undefined`
- `start(): Promise<void>`
- `close(): Promise<void>`

#### `HealthServerInit`

接口。`interface HealthServerInit`

无说明。

- `host?: string`
- `logger?: Logger`

#### `StatusProvider`

类型。

无说明。

`type StatusProvider = () => Record<string, unknown>;`

### `src/worker/identity.ts`

#### `Ability`

类。`class Ability`

无说明。

- `name: string`
- `constructor(name: string)`
- `static shell(): Ability`
- `static files(): Ability`
- `static search(): Ability`

#### `WorkerIdentity`

类。`class WorkerIdentity`

无说明。

- `workerId: string`
- `displayName: string`
- `constructor(workerId: string, displayName: string)`

#### `WorkerRole`

值。

无说明。

`WorkerRole: { readonly COLLABORATION_WORKER: "collaboration_worker"; readonly PRIMARY_CLI: "primary_cli"; }`

#### `WorkerIdentityValidator`

接口。`interface WorkerIdentityValidator`

Third-party identity check of an identity, its role and its abilities.

- `validate(identity: WorkerIdentity, role: WorkerRole, abilities: readonly Ability[]): Promise<void> | void`

#### `WorkerRegistrationRequest`

接口。`interface WorkerRegistrationRequest`

无说明。

- `displayName: string`
- `role: WorkerRole`
- `abilities?: readonly Ability[]`

#### `WorkerRegistrationResult`

接口。`interface WorkerRegistrationResult`

无说明。

- `identity: WorkerIdentity`

#### `WorkerRegistrar`

接口。`interface WorkerRegistrar`

Registers a worker with the third-party identity system and returns the bound identity.

- `register(request: WorkerRegistrationRequest): Promise<WorkerRegistrationResult> | WorkerRegistrationResult`

### `src/worker/reconc.ts`

#### `TaskResultReconciler`

类。`class TaskResultReconciler`

Read-only terminal reconciliation driven by `task_result` notifications. The only platform call is the task-record lookup, and only for tasks this worker executed. A platform/local mismatch is reported to the observer and never triggers a cancel, replay or local-state rewrite.

- `constructor(lookup: (taskId: string) => Promise<JsonValue>, localState: (taskId: string) => TaskExecutionState | undefined, onMismatch: (taskId: string, platfo…`
- `onDelivery(delivery: Record<string, unknown>): Promise<void>` — Never throws: reconciliation must not break notification processing.

#### `TodoDispatchRegistry`

类。`class TodoDispatchRegistry`

In-memory record of todos this worker dispatched as the source side. Only the identity and the last observed platform terminal status are kept; the platform stays authoritative and nothing survives a restart.

- `constructor(capacity?: number)`
- `register(taskId: string): void`
- `status(taskId: string): string | undefined`
- `recordTerminal(taskId: string, status: string): boolean` — Caches the platform terminal status; true only when the task is registered and the status is new.

#### `TaskResultReconcilerInit`

接口。`interface TaskResultReconcilerInit`

无说明。

- `dispatchRegistry?: TodoDispatchRegistry`
- `capacity?: number`
- `cooldownMs?: number`
- `logger?: Logger`

### `src/worker/config.ts`

#### `WorkerAuthType`

值。

无说明。

```ts
WorkerAuthType: { readonly API_KEY: "api_key"; readonly JWT: "jwt"; readonly PERSISTENT_TOKEN: "persistent_token"; /** One-time deploy ticket traded for a persistent token of the worker's own on first start. */ readonly SSO_TICKET: "sso_ticket"; /** Short-lived RS256 gateway tokens signed by the worker with an RSA private key. */ readonly RS256_PRIVATE_KEY:…
```

#### `WorkerConfig`

类。`class WorkerConfig`

Validated `worker.yml`; secrets are referenced by environment variable name only.

- `baseUrl: string`
- `auth: WorkerAuthConfig`
- `identity: WorkerIdentityConfig`
- `workspace: string`
- `authBaseUrl: string`
- `loginPathPatterns: readonly string[]`
- `collaborationClientType: string`
- `clientId: string`
- `deviceId: string`
- `recoveryPolicy: (typeof RecoveryPolicy)[keyof typeof RecoveryPolicy]`
- `permissionPolicy: PermissionPolicy`
- `permission: WorkerPermissionConfig`
- `approvalChannel: "platform" | "local"`
- `request: RequestDefaultsInput`
- `defaultFlowId: string`
- `execution: WorkerExecutionConfig`
- `extensions: WorkerExtensionsConfig`
- `healthCheck: WorkerHealthCheckConfig`
- `stateDir: string | undefined`
- `outbox: WorkerOutboxConfig`
- `tools: WorkerToolsConfig`
- `mcp: WorkerMcpConfig`
- `static load(file: string): Promise<WorkerConfig>`
- `static parse(source: string): WorkerConfig`
- `createAuth(secrets?: Readonly<Record<string, string | undefined>>): WorkerAuth` — Resolves the secrets named by this configuration, or reads them from the file named by `auth.secrets-file`; the configuration object itself never holds a credential.

#### `buildWorker`

函数。

无说明。

```ts
function buildWorker(config: WorkerConfig, extensions: WorkerExtensions, secrets?: Readonly<Record<string, string | undefined>>): DigitalWorker;
```

#### `loadWorkerExtensions`

函数。

无说明。

`function loadWorkerExtensions(config: WorkerConfig, load?: ExtensionLoader): Promise<WorkerExtensions>;`

#### `runWorker`

函数。

Loads the configuration, starts the worker and resolves when a stop is requested.

`function runWorker(configPath: string, init?: RunWorkerInit): Promise<"signal" | "offline">;`

#### `ExtensionLoader`

类型。

无说明。

`type ExtensionLoader = (specifier: string) => Promise<unknown>;`

#### `RunWorkerInit`

接口。`interface RunWorkerInit`

无说明。

- `secrets?: Readonly<Record<string, string | undefined>>`
- `load?: ExtensionLoader`
- `logger?: DigitalWorkerInit["logger"]`
- `signal?: AbortSignal` — Aborting it stops the worker; by default SIGINT and SIGTERM are handled.

#### `WorkerAuthConfig`

接口。`interface WorkerAuthConfig`

无说明。

- `type: WorkerAuthType` — Environment variable that holds the token; the configuration never stores the token itself.
- `tokenSecret: string`
- `deviceId: string`
- `credentialFile?: string`
- `keyFile?: string`
- `principalCredentialSecret: string` — Environment variable that holds the optional `tyac-` principal credential.
- `privateKeySecret: string` — Environment variable that holds the RSA private key of `rs256_private_key`.
- `secretsFile?: string` — JSON file holding the credentials in plaintext (`token`, optional `principal-credential` and `private-key`); exclusive with the `*-secret` names. Only the path is kept here, never the contents.

#### `WorkerExecutionConfig`

接口。`interface WorkerExecutionConfig`

无说明。

- `concurrency: number`
- `connectTimeoutMs: number`
- `drainTimeoutMs: number`
- `requestTimeoutMs: number`
- `streamIdleTimeoutMs: number`
- `toolExecutionTimeoutMs: number | undefined`

#### `WorkerExtensions`

接口。`interface WorkerExtensions`

无说明。

- `identityValidator: WorkerIdentityValidator`
- `workerRegistrar?: WorkerRegistrar`
- `taskHandler?: WorkerTaskHandler`
- `taskReporter?: TaskReporter`
- `approvalHandler?: DecisionEvaluator`
- `approvalAudit?: ApprovalAudit`
- `subtaskMcpResolver?: SubtaskMcpResolver`
- `hooks: readonly WorkerHook[]`

#### `WorkerExtensionsConfig`

接口。`interface WorkerExtensionsConfig`

无说明。

- `identityValidator: string`
- `workerRegistrar: string`
- `taskHandler: string`
- `taskReporter: string`
- `approvalHandler: string`
- `approvalAudit: string`
- `subtaskMcpResolver: string`
- `hooks: readonly string[]`

#### `WorkerHealthCheckConfig`

接口。`interface WorkerHealthCheckConfig`

无说明。

- `port: number` — 0 disables the local health endpoint.
- `host: string`

#### `WorkerIdentityConfig`

接口。`interface WorkerIdentityConfig`

无说明。

- `workerId: string`
- `displayName: string`
- `role: WorkerRole`
- `abilities: readonly string[]`
- `principalId: string`
- `deviceName: string`

#### `WorkerOutboxConfig`

接口。`interface WorkerOutboxConfig`

无说明。

- `maxEntries: number`
- `maxEntryBytes: number`
- `maxTotalBytes: number`
- `maxRetries: number`

#### `WorkerPermissionConfig`

类。`class WorkerPermissionConfig`

无说明。

- `rules: readonly PermissionRuleInput[]`
- `writeConfirmation: string`
- `categories: Readonly<Record<string, string>>`
- `constructor(rules: readonly PermissionRuleInput[], writeConfirmation: string, categories: Readonly<Record<string, string>>)`
- `toPermissionSettings(policy: PermissionPolicy, browserPermissionMode?: string): PermissionSettings` — Invalid rules and categories are dropped by the gate, never widened.

#### `WorkerSkillsConfig`

接口。`interface WorkerSkillsConfig`

无说明。

- `enabled: boolean`
- `platformEnabled: boolean`
- `workspaceDir: string | undefined`
- `userDir: string | undefined`
- `compatDir: string | undefined`
- `defaultNames: readonly string[]`
- `bundledResources: readonly string[]`
- `toleratePlatformFailure: boolean`
- `syncMode: string`

#### `WorkerSubtaskConfig`

接口。`interface WorkerSubtaskConfig`

无说明。

- `maxTasks: number`
- `maxParallelism: number`
- `timeoutMs: number`

#### `WorkerToolsConfig`

接口。`interface WorkerToolsConfig`

无说明。

- `builtinTools: boolean`
- `allowedShellCommands: readonly string[]`
- `media: boolean`
- `requestUserAction: boolean`
- `shellCommandTimeoutMs: number`
- `skills: WorkerSkillsConfig`
- `subtask: WorkerSubtaskConfig`
- `browser: WorkerBrowserConfig`

### `src/worker/cli.ts`

#### `runWorkerCli`

函数。

无说明。

```ts
function main(argv?: readonly string[], io?: { stdout?: (text: string) => void; stderr?: (text: string) => void; env?: Readonly<Record<string, string | undefined>>; secrets?: Readonly<Record<string, string | undefined>>; load?: ExtensionLoader; }): Promise<number>;
```

#### `createJsonLogger`

函数。

JSON-lines logger; messages, whitelisted context fields and `context.error` are redacted before they reach the stream.

`function createJsonLogger(level: string, write?: (line: string) => void): Logger;`

#### `resolveConfigPath`

函数。

Resolves the configuration path; invalid command lines are reported through `stderr`.

```ts
function resolveConfigPath(argv: readonly string[], env?: Readonly<Record<string, string | undefined>>): string | undefined;
```

### `src/worker/worker.ts`

#### `DigitalWorker`

类。`class DigitalWorker`

Resident digital worker: passive collaboration connection, task admission, reporting, approval audit, recovery reconciliation and observation hooks.

- `baseUrl: string`
- `workspace: string`
- `role: WorkerRole`
- `abilities: readonly Ability[]`
- `concurrency: number`
- `principals: PrincipalClient`
- `memories: MemoryClient`
- `files: FileClient`
- `clientDirectory: ClientDirectoryClient`
- `quotaCredits: QuotaCreditClient`
- `constructor(init: DigitalWorkerInit)`
- `get state(): WorkerState`
- `get activeTaskCount(): number`
- `get isConnected(): boolean`
- `get principalId(): string | undefined` — Principal confirmed by the platform in connection.ready; undefined before.
- `get identity(): WorkerIdentity | undefined` — Unset until registration completes during start().
- `get resolvedClientId(): string | undefined`
- `get resolvedDeviceId(): string | undefined`
- `get resolvedInstanceId(): string | undefined`
- `get subtaskServerParallelism(): number | undefined` — `max_parallelism_subtask` from `/api/v1/config`; undefined until loaded or when unavailable.
- `execute(task: TaskDispatch, progress: (progress: JsonValue) => Promise<void>, signal: AbortSignal): Promise<JsonValue>`
- `start(): Promise<void>`
- `pause(): Promise<void>`
- `resume(): Promise<void>`
- `drain(timeoutMs: number): Promise<boolean>`
- `wait(): Promise<void>`
- `healthStatus(): JsonObject` — Operational snapshot for local health probes; carries no credentials.
- `close(): Promise<void>`
- `taskState(task: TaskDispatch): TaskExecutionState | undefined`
- `dispatchTodo(request: TodoCreate): Promise<unknown>` — Dispatches a todo to another principal; the platform executes it.
- `dispatchedTodoStatus(taskId: string): string | undefined` — Last observed platform terminal status of a todo dispatched here.
- `sendNotice(request: NoticeCreate): Promise<unknown>` — Sends a notice to another principal; a notice has no task lifecycle.
- `notificationPolicy(principalId: string): Promise<unknown>`
- `updateNotificationPolicy(principalId: string, policy: NotificationPolicy): Promise<unknown>`
- `uploadArtifact(flowId: string, sessionId: string, file: string): Promise<UploadedFile>`

#### `WorkerRuntime`

类。`class WorkerRuntime`

Bounded task admission with an explicit pause that survives a reconnect.

- `constructor(init?: `
- `get state(): WorkerState`
- `get isPaused(): boolean`
- `get activeTasks(): number` — Accepted operations, including those still waiting for a slot.
- `submit(operation: (signal: AbortSignal) => Promise<void>): Runner | undefined` — Returns undefined when paused, offline or full; the caller then rejects the task.
- `pause(): void`
- `resume(): void`
- `online(): void`
- `wait(): Promise<void>` — Resolves when the worker goes offline for good.
- `drain(timeoutMs: number): Promise<boolean>` — Pauses admission and waits up to `timeoutMs` for accepted work to finish.
- `close(): Promise<void>`

#### `WorkerState`

值。

无说明。

```ts
WorkerState: { readonly ONLINE: "online"; readonly BUSY: "busy"; readonly PAUSED: "paused"; readonly OFFLINE: "offline"; }
```

#### `defaultDeviceName`

函数。

The hostname cut to 64 characters, else a fixed platform-neutral name.

`function defaultDeviceName(): string;`

#### `isAgentSessionTask`

函数。

The default routing predicate: tasks the agent session handler can execute.

`function isAgentSessionTask(task: TaskDispatch): boolean;`

#### `DigitalWorkerInit`

接口。`interface DigitalWorkerInit`

无说明。

- `baseUrl: string`
- `auth: WorkerAuth`
- `workspace: string`
- `identity?: WorkerIdentity`
- `displayName?: string`
- `role?: WorkerRole`
- `abilities?: readonly Ability[]`
- `workerRegistrar?: WorkerRegistrar`
- `identityValidator: WorkerIdentityValidator`
- `clientId?: string`
- `deviceId?: string`
- `deviceName?: string`
- `stateDir?: string`
- `outboxLimits?: Partial<OutboxLimits>`
- `concurrency?: number`
- `recoveryPolicy?: (typeof RecoveryPolicy)[keyof typeof RecoveryPolicy]`
- `permissionPolicy?: PermissionPolicy`
- `permissionSettings?: PermissionSettingsInit`
- `approvalChannel?: "platform" | "local"`
- `approvalHandler?: DecisionEvaluator`
- `approvalAudit?: ApprovalAudit`
- `taskHandler?: WorkerTaskHandler`
- `taskReporter?: TaskReporter`
- `workerHooks?: readonly WorkerHook[]`
- `connectTimeoutMs?: number`
- `drainTimeoutMs?: number`
- `requestTimeoutMs?: number`
- `streamIdleTimeoutMs?: number`
- `toolExecutionTimeoutMs?: number`
- `credentialHeaders?: Readonly<Record<string, string>>`
- `collaboration?: CollaborationPlugin`
- `enableBuiltinTools?: boolean`
- `allowedShellCommands?: readonly string[]`
- `shellCommandTimeoutMs?: number`
- `enableMediaTools?: boolean`
- `enableRequestUserAction?: boolean`
- `requestDefaults?: RequestDefaultsInput`
- `defaultFlowId?: string`
- `browserSettings?: BrowserSettings` — Registers the `taiyiflow-in-chrome__` tools in every worker agent when enabled.
- `telemetry?: Telemetry` — Receives spans and metrics; `taiyiflow-sdk/otel` adapts this to OpenTelemetry.
- `subtaskMcpResolver?: SubtaskMcpResolver`
- `subtaskMaxTasks?: number`
- `subtaskMaxParallelism?: number`
- `subtaskTimeoutMs?: number`
- `skills?: WorkerSkillsOptions`
- `mcp?: WorkerMcpOptions` — Connects the platform's via-client MCP servers in every worker agent when enabled.
- `authBaseUrl?: string`
- `loginPathPatterns?: readonly string[]`
- `collaborationClientType?: CollaborationClientType`
- `principalId?: string`
- `fetch?: typeof fetch`
- `logger?: Logger`

#### `WorkerHook`

接口。`interface WorkerHook`

无说明。

- `onReady?(worker: DigitalWorker): MaybePromise<void>`
- `onEvent?(event: WorkerEvent): MaybePromise<void>`
- `onTaskStart?(task: TaskDispatch): MaybePromise<void>`
- `onTaskFinish?(task: TaskDispatch, state: TaskExecutionState): MaybePromise<void>`
- `onTaskWaiting?(taskId: string, waitingCallIds: readonly string[]): MaybePromise<void>`
- `onNotification?(delivery: Payload): MaybePromise<void>`
- `onError?(stage: string, error: unknown): MaybePromise<void>`
- `onStop?(): MaybePromise<void>`

#### `WorkerSkillsOptions`

接口。`interface WorkerSkillsOptions`

无说明。

- `workspaceDir?: string`
- `userDir?: string`
- `compatDir?: string`
- `bundledResources?: readonly string[]`
- `platformEnabled?: boolean`
- `toleratePlatformFailure?: boolean`
- `defaultNames?: readonly string[]`

### `src/worker/subtasks.ts`

#### `SUBTASK_TASK_KIND`

值。

无说明。

`SUBTASK_TASK_KIND = "dialogue_subtask"`

#### `SUBTASK_TOOL_NAME`

值。

无说明。

`SUBTASK_TOOL_NAME = "run_subtask"`

#### `SubtaskCapabilitySnapshot`

类。`class SubtaskCapabilitySnapshot`

Capability set a subtask inherits from its parent request; MCP server configurations are never carried.

- `#private`
- `reasoning: boolean | undefined`
- `internetSearch: boolean | undefined`
- `knowledgeScopes: string[] | string | undefined`
- `knowledgeDocs: string[] | string | undefined`
- `requestedSkillNames: readonly string[]`
- `clientSkillPackages: readonly JsonMapping[]`
- `clientMcpServerNames: readonly string[]`
- `model: string | undefined`
- `constructor(init?: `
- `static fromRequest(request: ChatRequest | undefined): SubtaskCapabilitySnapshot`
- `static fromMapping(value: JsonMapping | Record<string, unknown>): SubtaskCapabilitySnapshot` — Builds a snapshot from `features` plus the top-level capability keys of a mapped value.
- `toFeatures(): JsonObject`
- `availableTools(): string[] | undefined`
- `apply(request: ChatRequest): void`

#### `SubtaskOrchestrator`

类。`class SubtaskOrchestrator`

Supplies `run_subtask`, which fans out dialogue subtasks through the platform or a local executor.

- `maxTasks: number`
- `maxParallelism: number`
- `timeoutMs: number`
- `constructor(rest: RestClient, plugins: PluginManager, dispatcher?: SubtaskDispatcher | undefined, init?: SubtaskOrchestratorInit)`
- `execute(context: ToolExecutionContext, call: ToolCall): Promise<JsonObject>`

#### `SubtaskTask`

类。`class SubtaskTask`

A platform collaboration task as seen by the orchestrator.

- `taskId: string`
- `version: number`
- `payload: JsonObject`
- `constructor(taskId: string, version: number, payload: JsonObject)`
- `static fromPlatform(value: JsonMapping | Record<string, unknown>): SubtaskTask`
- `get status(): string | undefined`

#### `SubtaskCanceller`

类型。

无说明。

`type SubtaskCanceller = (task: SubtaskTask) => Promise<void>;`

#### `SubtaskDispatcher`

类型。

无说明。

`type SubtaskDispatcher = (task: SubtaskTask) => Promise<JsonObject>;`

#### `SubtaskMcpResolver`

接口。`interface SubtaskMcpResolver`

Resolves the configuration of the client MCP servers a subtask may use.

- `resolve(flowId: string, serverNames: ReadonlySet<string>): Record<string, JsonMapping> | Promise<Record<string, JsonMapping>>`

#### `SubtaskOrchestratorInit`

接口。`interface SubtaskOrchestratorInit`

无说明。

- `canceller?: SubtaskCanceller`
- `localClientId?: string`
- `localDeviceId?: string`
- `maxTasks?: number`
- `maxParallelism?: number`
- `timeoutMs?: number`
- `pollIntervalMs?: number`
- `logger?: Logger`

### `src/worker/session-owner-store.ts`

#### `SESSION_OWNERS_FILE`

值。

无说明。

`SESSION_OWNERS_FILE = "session-owners.json"`

#### `SessionOwnerStore`

类。`class SessionOwnerStore`

Session owner bindings kept in the worker's state directory, so a session resumed after a restart lands in its source user's shared workspace again. A missing state directory keeps the bindings in memory only; IO failures are logged and never fail the task.

- `constructor(stateDir: string | undefined, logger?: Logger)`
- `load(flowId: string): Map<string, string>` — Session id -> owner key of the bindings persisted for `flowId`; empty when none are readable.
- `save(flowId: string, sessionId: string, owner: string): void` — Persists the owner of a task session; a blank session id or owner, or no state dir, is a no-op.

## 子路径 `taiyiflow-sdk/otel`

### `src/otel/index.ts`

#### `createOtelTelemetry`

函数。

Adapts the SDK telemetry seam to OpenTelemetry. Spans stay independent of each other and carry identifiers and states only; a cancellation is recorded as `cancelled`, not as an error.

`function createOtelTelemetry(init?: OtelTelemetryInit): Telemetry;`

#### `OtelTelemetryInit`

接口。`interface OtelTelemetryInit`

Providers the adapter reads; omitted ones fall back to the globally registered ones.

- `tracerProvider?: TracerProvider` — Defaults to the globally registered tracer provider.
- `meterProvider?: MeterProvider` — Defaults to the globally registered meter provider.

### `src/instrumentation.ts`

#### `Telemetry`

接口。`interface Telemetry`

无说明。

- `startSpan(name: string, attributes?: TelemetryAttributes): TelemetrySpan | undefined` — Starts an independent span; spans are never parents of each other.
- `recordDuration(name: "chat_duration" | "tool_duration", durationMs: number, attributes: TelemetryAttributes): void`
- `addCount(name: "ws_reconnect_count", amount: number, attributes: TelemetryAttributes): void`
- `observeGauge(name: "outbox_depth", read: () => number): void` — Registers a gauge that is read while the telemetry is active.

#### `TelemetryAttributes`

类型。

无说明。

`type TelemetryAttributes = Readonly<Record<string, TelemetryValue>>;`

#### `TelemetrySpan`

接口。`interface TelemetrySpan`

无说明。

- `setAttribute(key: string, value: TelemetryValue): void`
- `end(init?: ` — Ends the span; a user cancellation is not an error.

## 子路径 `taiyiflow-sdk/browser`

### `src/browser/settings.ts`

#### `BrowserMode`

值。

无说明。

`BrowserMode: { readonly DISABLED: "disabled"; readonly HEADLESS: "headless"; readonly REMOTE_CDP: "remote_cdp"; }`

#### `BrowserSettings`

类。`class BrowserSettings`

Immutable browser configuration; values are validated and normalized on construction.

- `mode: BrowserMode`
- `executablePath: string | undefined`
- `launchArguments: readonly string[]`
- `actionTimeoutMs: number`
- `maxPagesPerSession: number`
- `maxReadTextCharacters: number`
- `maxConsoleMessages: number`
- `maxScreenshotBytes: number`
- `executeJsEnabled: boolean`
- `allowedHosts: ReadonlySet<string>`
- `allowedCidrs: readonly string[]`
- `remoteEndpoint: string | undefined`
- `remoteHeaders: Readonly<Record<string, string>>`
- `loginGateDetection: boolean`
- `loginPathPatterns: readonly string[]`
- `ssoLoginUrl: string | undefined`
- `constructor(init?: BrowserSettingsInit)`
- `static disabled(): BrowserSettings`
- `static of(value: BrowserSettingsInput): BrowserSettings`
- `get enabled(): boolean`
- `redactedRemoteHost(): string` — Scheme, host and port only: the path and query may carry credentials.

#### `BrowserModeValue`

类型。

无说明。

`type BrowserModeValue = (typeof BrowserMode)[keyof typeof BrowserMode];`

#### `BrowserSettingsInit`

接口。`interface BrowserSettingsInit`

无说明。

- `mode?: BrowserMode | string`
- `executablePath?: string` — Chromium executable for `headless`; unset uses the one supplied by the caller's setup.
- `launchArguments?: readonly string[]`
- `actionTimeoutMs?: number`
- `maxPagesPerSession?: number`
- `maxReadTextCharacters?: number`
- `maxConsoleMessages?: number`
- `maxScreenshotBytes?: number`
- `executeJsEnabled?: boolean` — Independent switch for `execute_js`; off by default.
- `allowedHosts?: readonly string[]` — Hosts that skip the private-address check entirely.
- `allowedCidrs?: readonly string[]` — Networks a navigation may target although they are private or local.
- `remoteEndpoint?: string` — `remote_cdp` only: the CDP endpoint.
- `remoteHeaders?: Readonly<Record<string, string>>` — `remote_cdp` only: extra handshake headers, such as an Authorization value.
- `loginGateDetection?: boolean`
- `loginPathPatterns?: readonly string[]`
- `ssoLoginUrl?: string` — Absolute, or relative to the platform base URL; read from `/config` when unset.

#### `BrowserSettingsInput`

类型。

无说明。

`type BrowserSettingsInput = BrowserSettings | BrowserSettingsInit;`

### `src/browser/network.ts`

#### `BrowserNavigationBlockedError`

类。

A navigation target that the policy refuses; the message never echoes the URL.

`class BrowserNavigationBlockedError extends TaiyiFlowError { }`

#### `BrowserNetworkPolicy`

类。`class BrowserNetworkPolicy`

Allows only `about:blank` and HTTP(S) URLs whose host is allowlisted or resolves exclusively to public addresses. Every routed request is checked again, so the browser never reaches a private or local network by redirect or subresource.

- `constructor(settings: BrowserSettings, init?: BrowserNetworkPolicyInit)`
- `validate(value: string): Promise<string>`
- `isAllowed(value: string): Promise<boolean>`

#### `BrowserNetworkPolicyInit`

接口。`interface BrowserNetworkPolicyInit`

无说明。

- `resolve?: HostResolver` — Replaces the system resolver; used by tests to avoid real DNS lookups.

#### `HostResolver`

类型。

无说明。

`type HostResolver = (host: string) => Promise<readonly string[]>;`

### `src/browser/login-gate.ts`

#### `isLoginGate`

函数。

Classifies a page URL as a login or authorization page. Declared patterns win and disable the fallback heuristics; this is a URL check only, with no DOM probing.

`function isLoginGate(url: string | undefined, declaredPatterns?: readonly string[], ssoLoginUrl?: string): boolean;`

### `src/browser/runtime.ts`

#### `BROWSER_TOOL_PREFIX`

值。

无说明。

`BROWSER_TOOL_PREFIX = "taiyiflow-in-chrome__"`

#### `LOGIN_GATE_HINT`

值。

无说明。

`LOGIN_GATE_HINT: string`

#### `BrowserRuntime`

类。`class BrowserRuntime`

Chromium tools for one `TaiyiAgent`. Each flow/session pair owns its own browser context; tabs, element references and console buffers never cross sessions. `playwright-core` is loaded only when the first browser context is needed.

- `settings: BrowserSettings`
- `networkPolicy: BrowserNetworkPolicy`
- `constructor(settings: BrowserSettings, rest: RestClient, init?: BrowserRuntimeInit)`
- `register(plugins: PluginManager): void`
- `closeSession(sessionId: string): Promise<void>` — Closes every context of one session; a remote browser itself stays connected.
- `close(): Promise<void>`

#### `registerBrowserTools`

函数。

Registers the Chromium tools; returns `undefined` for disabled or absent settings.

```ts
function registerBrowserTools(plugins: PluginManager, rest: RestClient, settings: BrowserSettings | undefined): BrowserRuntime | undefined;
```

#### `BrowserDriver`

接口。`interface BrowserDriver`

The part of `playwright-core` the runtime calls; the real module satisfies it as is.

- `chromium: `

#### `BrowserRuntimeInit`

接口。`interface BrowserRuntimeInit`

无说明。

- `driver?: () => Promise<BrowserDriver>` — Replaces the `playwright-core` driver; used by tests and alternative Chromium hosts.

## 子路径 `taiyiflow-sdk/worker`

### `src/worker/identity.ts`

#### `ConfiguredIdentityValidator`

类。`class ConfiguredIdentityValidator implements WorkerIdentityValidator`

Built-in identity check: once a `workerId` is configured, only that identity is accepted; an empty one allows every identity. It is a floor, not a replacement for the operator's own identity governance. Referenced from `worker.yml` as `taiyiflow-sdk/worker#ConfiguredIdentityValidator`; the loader passes `identity.worker-id`.

- `workerId: string`
- `constructor(workerId: string)`
- `validate(identity: WorkerIdentity): void`

#### `WorkerIdentityValidator`

接口。`interface WorkerIdentityValidator`

Third-party identity check of an identity, its role and its abilities.

- `validate(identity: WorkerIdentity, role: WorkerRole, abilities: readonly Ability[]): Promise<void> | void`
