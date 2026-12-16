# API 索引

本页是 SDK 公开 API 的索引：说明哪些名称承诺兼容、它们按用途如何分组、从哪里导入，以及异常如何组织。逐个类与方法的完整签名由代码生成，放在[完整 API 参考](api-reference.md)中，本页不重复。

## 生成与更新

完整 API 参考由 `npm run docs:api` 从编译产物 `dist/*.d.ts` 生成，写入 `docs/api-reference.md`，并随仓库提交。新增或修改公开 API 后必须重新生成；`npm run docs:check` 与 CI 会校验它与代码一致。不要手工修改该文件。

## 稳定公共 API 边界

兼容性承诺只覆盖三个入口：

| 入口                    | 内容                                                              | 说明                                                                      |
| ----------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `taiyiflow-sdk`         | 智能体、会话、传输、工具、插件、技能、MCP、协同与数字员工         | 包根，核心包不依赖任何可选能力                                            |
| `taiyiflow-sdk/otel`    | OpenTelemetry 适配器 `createOtelTelemetry`                        | 需要自行安装可选同伴依赖 `@opentelemetry/api`                             |
| `taiyiflow-sdk/browser` | 浏览器能力的类型与运行时 `BrowserRuntime`、`registerBrowserTools` | 需要自行安装可选同伴依赖 `playwright-core`                                |
| `taiyiflow-sdk/worker`  | 内置身份校验器 `ConfiguredIdentityValidator`                      | 无额外依赖；供 `worker.yml` 的 `extensions.identity-validator` 按包名引用 |

其他路径（例如 `taiyiflow-sdk/dist/agent.js`）属于内部实现，即使当前可以导入，也不承诺跨版本稳定。

## 包根导出分组

下表按用途列出主要导出，每个分组链接到完整参考中对应的模块。

### 智能体与会话

| API                                                                                                                                                   | 说明                                                                                                                                                                          |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`TaiyiAgent`](api-reference.md#src-agent-ts)                                                                                                         | 主入口：配置校验、资源所有权、插件与权限装配；`createSession()` 创建会话，`registerTool()` 注册工具，`close()` 幂等关闭                                                       |
| [`AgentSession`](api-reference.md#src-session-ts)                                                                                                     | 单会话：`chat()`、执行控制（`pause()`、`cancel()`、`interrupt()`）、恢复（`attach()`、`resume()`、`retry()`、`repeat()`）、审批（`approve()`、`deny()`）、`wait()`、`close()` |
| `SessionStream`、`SessionEventQueue`、`SessionManager`                                                                                                | `chat()` 返回的单一异步事件流、每个会话的有界事件队列、Agent 上的会话登记表                                                                                                   |
| [`SessionState`](api-reference.md#src-models-constants-ts)、`StreamProtocol`、`RecoveryPolicy`、`CloseCode`、`EventType`、`ClientType`                | 状态机、流协议、恢复策略、WebSocket 关闭码、事件类型与客户端类型枚举                                                                                                          |
| [`ChatRequest`](api-reference.md#src-models-chat-request-ts)、[`RequestDefaults`](api-reference.md#src-models-request-defaults-ts)、`ImageGeneration` | 首帧请求模型、Agent 级请求默认值与图像生成开关                                                                                                                                |
| [`RunContext`](api-reference.md#src-models-run-ts)、`ResumableCheckpoint`、`AgentLoopControlResult`                                                   | 执行关联上下文、可续跑检查点与执行控制的返回结果                                                                                                                              |
| [`StreamEvent`](api-reference.md#src-models-stream-event-ts)                                                                                          | 流事件：`messageText`、`errorMessage` 等便捷访问器，`fromWire()` 校验线上帧                                                                                                   |

### Hook 与权限

| API                                                                                                 | 说明                                                                                                        |
| --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| [`StreamHook`、`ToolExecutionHook`、`PermissionHook`、`SessionHook`](api-reference.md#src-hooks-ts) | 四类 Hook 的接口，按需实现其中的可选方法                                                                    |
| [`PermissionPolicy`](api-reference.md#src-hooks-ts)                                                 | `readonly`、`confirm`、`auto` 三档策略                                                                      |
| [`PermissionSettings`](api-reference.md#src-security-permission-ts)、`PermissionRule`               | 细粒度规则与写确认设置                                                                                      |
| [`PermissionGate`](api-reference.md#src-security-gate-ts)                                           | 内置权限判定引擎，实现 `PermissionHook`；`extractCommand()`、`analyzeCommandArguments()` 用于命令结构化分析 |
| [`Approval`、`ApprovalBroker`](api-reference.md#src-tools-approval-ts)                              | 审批等待与裁决登记                                                                                          |

### 工具与插件

| API                                                                                                                                                                                                                                                         | 说明                                                                      |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| [`ToolCall`、`ToolResult`、`ToolDecisionResult`](api-reference.md#src-models-tool-ts)                                                                                                                                                                       | 工具调用、执行结果与权限裁决的协议模型                                    |
| [`PluginManager`、`ToolDefinition`、`ToolExecutionContext`、`toolDefinition()`](api-reference.md#src-plugins-manager-ts)                                                                                                                                    | 工具注册表、工具定义与执行上下文（会话、run、工作目录、取消信号）         |
| [`ToolDispatcher`](api-reference.md#src-tools-dispatch-ts)、[`ToolResultReporter`](api-reference.md#src-tools-reporter-ts)                                                                                                                                  | 权限、Hook、执行、REST 回报组成的调度链，以及结果回报                     |
| [`FileReportOutbox`、`InMemoryReportOutbox`、`OutboxEntry`、`OutboxStatus`](api-reference.md#src-tools-outbox-ts)                                                                                                                                           | 有界瞬态结果 Outbox 及其记录与状态                                        |
| [`CheckpointToolResultsAdapter`](api-reference.md#src-tools-checkpoint-ts)、[`PlatformResultReconciler`](api-reference.md#src-tools-reconciler-ts)                                                                                                          | 检查点结果回填、与平台调用记录对账与死信对账                              |
| [`FilePlugin`](api-reference.md#src-plugins-files-ts)、[`SearchPlugin`](api-reference.md#src-plugins-search-ts)、[`ShellPlugin`](api-reference.md#src-plugins-shell-ts)                                                                                     | 文件、搜索与 Shell 插件；`FILE_SEARCH_SKIP_DIRS` 为文件搜索的默认排除目录 |
| [`registerBuiltinPlugins`](api-reference.md#src-plugins-builtin-ts)、[`MediaUnderstandingPlugin`](api-reference.md#src-plugins-media-ts)、[`AskUserPlugin`、`RequestUserActionPlugin`、`SessionContextPlugin`](api-reference.md#src-plugins-interaction-ts) | 内置插件、媒体理解与交互工具                                              |
| [`ScheduleTools`、`ScheduleRoute`](api-reference.md#src-plugins-schedule-ts)                                                                                                                                                                                | 模型可调用的定时任务工具及其路由                                          |
| [`WorkspaceAudit`、`WorkspaceScan`](api-reference.md#src-plugins-workspace-ts)                                                                                                                                                                              | 工作区扫描与变更审计                                                      |

### 技能与 MCP

| API                                                                                                                                                                               | 说明                                               |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| [`SkillSupplier`、`SkillRegistry`、`SkillSupplyPolicy`、`SkillQuery`](api-reference.md#src-skills-supplier-ts)                                                                    | 按请求供应技能包                                   |
| [`FileSystemSkillProvider`、`PlatformSkillProvider`、`BundledSkillProvider`](api-reference.md#src-skills-providers-ts)                                                            | 技能来源                                           |
| [`SkillManager`、`SkillSynchronizer`](api-reference.md#src-skills-manager-ts)、[`SkillTools`](api-reference.md#src-skills-tools-ts)                                               | 技能管理、同步与模型可调用的技能工具               |
| [`SkillDefinition`、`ClientSkillDefinition`、`SkillDocumentParser`](api-reference.md#src-skills-models-ts)                                                                        | 技能包结构与 `SKILL.md` 解析                       |
| [`StreamableHttpMcpClient`](api-reference.md#src-mcp-http-ts)、[`StdioMcpClient`、`StdioMcpManager`、`StdioMcpPolicy`、`StdioMcpServerConfig`](api-reference.md#src-mcp-stdio-ts) | Streamable HTTP 与 stdio MCP 接入及 stdio 安全策略 |
| [`McpClient`、`McpTool`、`McpError`、`registerTools`](api-reference.md#src-mcp-base-ts)                                                                                           | MCP 客户端接口与把 MCP 工具注册到插件管理器的函数  |

### 传输与 REST 客户端

这些类大多通过 `TaiyiAgent` 的属性获得，无需自行构造。

| API                                                                                                                                                                                                         | 说明                                                  |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| [`RestClient`](api-reference.md#src-transport-rest-ts)                                                                                                                                                      | 带凭证的 REST 客户端；`ApiError` 保留状态码与错误码   |
| [`SseStreamClient`](api-reference.md#src-transport-sse-ts)、[`WebSocketStreamClient`](api-reference.md#src-transport-websocket-ts)                                                                          | SSE 与 WebSocket 流客户端                             |
| [`ExecutionController`](api-reference.md#src-transport-execution-ts)                                                                                                                                        | 暂停、取消、检查点与执行控制请求                      |
| [`SessionClient`、`SessionGroupClient`、`ConfigClient`、`ModelsClient`、`MemoryClient`、`SkillClient`、`FileClient`、`FlowMetadataClient`、`validateFiles`](api-reference.md#src-transport-capabilities-ts) | 会话、分组、配置、模型、记忆、技能与文件上传下载      |
| [`ScheduleClient`、`NotificationClient`、`CollaborationTaskClient`、`McpServerClient` 等](api-reference.md#src-transport-platform-ts)                                                                       | 定时任务、通知、协同任务、平台 MCP 配置、主体与额度等 |
| [`SuspendedToolCallClient`、`ExternalToolResultClient`](api-reference.md#src-transport-suspended-ts)                                                                                                        | 工具挂起调用的查询与外部回填                          |
| [`ToolCallRecordClient`、`ToolCallRecord`](api-reference.md#src-transport-records-ts)                                                                                                                       | 平台工具调用记录，对账依据                            |
| [`FlowRunClient`、`FlowRunTask`、`FlowRunResult`](api-reference.md#src-transport-flow-run-ts)                                                                                                               | 不经会话直接以 REST 运行 Flow                         |
| [`StreamProtocolResolver`](api-reference.md#src-transport-protocol-ts)、[`StreamIdleWatchdog`](api-reference.md#src-watchdog-ts)                                                                            | 流协议选择与流空闲看门狗                              |

`TaiyiAgent` 上的 REST 入口：`rest`、`execution`、`sessions`、`plugins`、`tools`、`toolCallRecords`、`suspendedTools`、`sessionGroups`、`models`、`skills`、`memories`、`config`、`flowMetadataApi`、`files`、`schedules`、`notifications()`、`collaborationTasks`、`mcpServers`、`intentions`、`clientDirectory`、`quotaCredits`、`probes`、`agentApps`、`agentPlugins`。用法见[智能体与会话](agent-and-session.md)。

### 协同、数字员工与浏览器

| API                                                                                                                                                                                                                                  | 说明                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| [`CollaborationPlugin`](api-reference.md#src-collaboration-client-ts)、[`SchedulePlugin`](api-reference.md#src-collaboration-schedule-ts)                                                                                            | 协同 WebSocket 连接与在 Agent 内响应平台的定时任务派发       |
| [`TaskDispatch`、`TaskCancel`、`ResumeRequest`、`ReleasePush`、`ScheduleCancel`](api-reference.md#src-collaboration-models-ts)                                                                                                       | 协同任务协议模型                                             |
| [`DigitalWorker`、`WorkerRuntime`、`WorkerState`、`WorkerHook`](api-reference.md#src-worker-worker-ts)                                                                                                                               | 常驻数字员工、任务运行时与观察点                             |
| [`WorkerAuth`](api-reference.md#src-worker-auth-ts)、[`WorkerIdentity`、`WorkerRole`、`Ability`、`WorkerIdentityValidator`、`WorkerRegistrar`](api-reference.md#src-worker-identity-ts)                                              | 认证、身份、角色、能力声明与使用方实现的校验登记接口         |
| [`TaskExecutor`、`TaskReporter`、`WorkerTaskHandler`](api-reference.md#src-worker-tasks-ts)、[`AgentSessionTaskHandler`](api-reference.md#src-worker-session-tasks-ts)                                                               | 任务执行器、平台回报、自定义任务处理器与默认的任务路由到会话 |
| [`WorkerConfig`、`loadWorker`、`runWorker`、`runWorkerCli`](api-reference.md#src-worker-config-ts)                                                                                                                                   | YAML 配置、扩展加载、运行入口与命令行入口                    |
| [`EncryptedFileCredentialStore`、`CredentialStore`、`PersistentCredentials`](api-reference.md#src-worker-credentials-ts)                                                                                                             | 独立加密凭证存储                                             |
| [`SubtaskOrchestrator`、`SubtaskMcpResolver`](api-reference.md#src-worker-subtasks-ts)                                                                                                                                               | 受控子任务 `run_subtask`                                     |
| [`HealthServer`](api-reference.md#src-worker-health-ts)                                                                                                                                                                              | 数字员工的健康检查端点                                       |
| [`BrowserSettings`、`BrowserMode`](api-reference.md#src-browser-settings-ts)、[`BrowserNetworkPolicy`](api-reference.md#src-browser-network-ts)、[`BrowserRuntime`、`registerBrowserTools`](api-reference.md#src-browser-runtime-ts) | 可选 Chromium 运行时；从 `taiyiflow-sdk/browser` 导入        |

### 日志与可观测性

| API                                                                         | 说明                                                                    |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| [`Logger`、`NOOP_LOGGER`、`withLogContext`](api-reference.md#src-logger-ts) | 可注入的日志接口；`withLogContext` 绑定字段，只输出白名单内的上下文字段 |
| [`createJsonLogger`](api-reference.md#src-worker-cli-ts)                    | 输出 JSON 行的 logger，为异常增加脱敏后的 `exception` 字段              |
| [`Telemetry`、`TelemetrySpan`](api-reference.md#src-instrumentation-ts)     | 遥测接口：Span 与指标，通过 `telemetry` 选项注入                        |
| [`createOtelTelemetry`](api-reference.md#src-otel-index-ts)                 | OpenTelemetry 适配器，从 `taiyiflow-sdk/otel` 导入                      |

## 子路径 `taiyiflow-sdk/otel`

[`createOtelTelemetry`](api-reference.md#src-otel-index-ts) 把 SDK 的 Span 与指标接到 OpenTelemetry，核心包不加载它。需要自行安装 `@opentelemetry/api`，Span 与指标清单见[可观测性](observability.md)。

## 子路径 `taiyiflow-sdk/browser`

[`BrowserSettings`](api-reference.md#src-browser-settings-ts)、[`BrowserRuntime`](api-reference.md#src-browser-runtime-ts)、[`registerBrowserTools`](api-reference.md#src-browser-runtime-ts)、[`BrowserNetworkPolicy`](api-reference.md#src-browser-network-ts) 与 [`isLoginGate`](api-reference.md#src-browser-login-gate-ts)。公开 API 不出现 `playwright-core` 的类型，需要自行安装该依赖，见[浏览器工具](browser.md)。

## 子路径 `taiyiflow-sdk/worker`

[`ConfiguredIdentityValidator`](api-reference.md#子路径-taiyiflow-sdk-worker)：内置的身份校验器，配置了 `identity.worker-id` 时只接受一致的 `workerId`。`worker.yml` 用 `taiyiflow-sdk/worker#ConfiguredIdentityValidator` 引用，见[数字员工](digital-worker.md#握手类型与接入凭证)。数字员工其余的 API 从包根导出。

## 异常层级

所有 SDK 异常继承自 `TaiyiFlowError`，定义在 [`src/errors.ts`](api-reference.md#src-errors-ts)。

```text
TaiyiFlowError
├── ConfigurationError        # 构造参数或配置非法
├── TransportError
│   ├── AuthenticationError   # 401 / 令牌失效
│   ├── ApiError              # REST 非 2xx，保留 status、errorCode 与 detail
│   ├── LicenseError          # 授权硬限制
│   │   ├── LicenseExpiredError
│   │   └── LicenseTerminalLimitError
│   ├── RequestTimeoutError
│   ├── StreamConnectionError # 流连接建立失败
│   ├── StreamIdleTimeoutError
│   ├── StreamClosedError     # WS 异常关闭，带关闭码
│   └── FlowRunError          # 非流式运行 Flow 失败
│       ├── SubmissionUnknownError
│       └── FlowRunTimeoutError
├── ProtocolError             # 帧、JSON 或事件结构非法，或流中的 error 事件
├── McpError                  # MCP 协议或策略错误（定义在 src/mcp/base.ts）
├── SessionClosedError        # 会话已关闭后继续操作
├── SessionConflictError      # 同会话执行冲突、并发上限、会话 ID 重复
├── SkillError
├── ToolExecutionError
│   └── ApprovalTimeoutError
├── RecoveryError
│   ├── OutboxError           # Outbox 容量或记录损坏
│   └── ReportConflictError   # 终态回报冲突
├── TaskCancelledError        # 任务被取消（定义在 src/worker/tasks.ts）
├── TaskTimeoutError          # 任务执行超时
└── TaskDetachedError         # 任务已脱离本次执行，结果不应再回报
```

使用要点：

- 异常消息默认脱敏，覆盖 `Authorization` 头、`api_key`、`access_token`、`persistent_token` 等键值与 URL 中的用户信息。
- 分支处理使用异常类型与结构化字段：`ApiError.status`、`ApiError.detailCode`、`ApiError.errorCode`、`StreamClosedError.code` 中的关闭码。不要匹配本地化错误文本。
- `ConfigurationError` 只应在构造阶段出现，运行期出现说明调用顺序有误。
- 用户通过 `AbortSignal` 取不会抛出 SDK 异常，SDK 按取消语义传播，不包装成普通失败。

## 相关文档

- [智能体与会话](agent-and-session.md)：构造参数表与用法示例
- [Hook 体系与权限审批](hooks.md)
- [内置工具插件](plugins.md)
- [执行控制与恢复](execution-control.md)
- [数字员工](digital-worker.md)
- [可观测性](observability.md)：日志与 OpenTelemetry
- [传输协议参考](protocol.md)
- [版本策略](versioning.md)
- [从 Python 或 Java SDK 迁移](migration.md)
- [故障排查](troubleshooting.md)
