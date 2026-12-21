# 变更日志

本文件记录项目的所有重要变更，格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

0.x 阶段的 minor 版本可能包含破坏性变更，并在对应条目标注。包根未导出的内部模块不承诺兼容。

## [Unreleased]

### 新增（代码模式，2026-12-21）

- 2026-12-21：新增代码模式（代码编排）：`TaiyiAgent` 的 `codeModeEnabled` 选项开启后，模型通过 `run_code` 提交一段 JavaScript 脚本编排多次工具调用，脚本在本进程内执行。默认关闭；`agent.createSession({ codeModeOverride })` 与 `AgentSession.codeModeOverride` 可按会话覆盖。
- 2026-12-21：开启后首帧的 `clientMcpServers.local` 只保留 `run_code` 与对话控制工具，`availableTools` 列出脚本可调的 `c_local_<工具名>`、`c_<组名>_<工具名>`，并追加 `code_mode` 指令层；服务端工具经 `GET /api/v1/agents/client/tool/list` 发现，脚本里的 `p_`/`s_` 调用经 `POST /api/v1/agents/client/tool/call` 执行，本机子调用在结果之前一次性上报到 `POST /api/v1/agents/client/tool/sub-calls`。
- 2026-12-21：脚本内的工具调用按预批准派发：权限 Hook 的 `ASK` 视为 `ALLOW`、`DENY` 照常拒绝，问答、计划模式对变更类工具的拦截同样生效；`run_code` 自身按变更类工具审批。单次脚本最多 200 次调用、同时 3 个、默认 600 秒。Python 与 Java SDK 同日做相同修改。详见[代码模式](docs/code-mode.md)。

### 变更

- 2026-12-18：数字员工挂了文件交付能力时，不再把「需要交给用户的文件，请调用 `deliver_file` 工具发送给用户。」拼在任务正文末尾，而是通过 `client_instructions` 随每个请求发送，由服务端注入系统提示词（**行为变更**）。任务正文与用户消息里不再出现这句话；Worker 的所有会话都带上这句提示，不再限于派发任务。智能体新增 `extraClientInstructions` 属性用于追加这段文字。Java SDK 同日做相同修改。
- 2026-12-18：数字员工自动装配平台的 stdio 类 MCP 服务时，不再检查命令白名单，按平台上的配置原样启动命令并传入其环境变量，与桌面端一致（**行为变更**）；配置项 `mcp.allowed-commands` 随之删除，配置文件里保留该项不会报错，也不再起作用。直接使用 `StdioMcpPolicy` 的应用默认行为不变，需要免白名单时可设置 `trustServerConfig: true`。Python 与 Java SDK 同日做相同修改。
- 2026-12-18：数字员工执行待办时，结果里的 `text` 改为最后一条 AI 回复（去掉思考内容），不再包含之前调用工具的中间输出；定时任务的结果不受影响。
- 2026-12-18：待办随单下发的 `model` 为自定义模型（`custom:` 开头）时不再发送，对话使用默认模型（**行为变更**）。自定义模型可能需要经派活人的桌面客户端转发请求，后台 Worker 没有这条网络通道。Python 与 Java SDK 同日做相同修改。
- 2026-12-14：`PlatformProbeClient.health()`/`healthCheck()` 改为鉴权调用（**行为变更**）。真实平台联调证实网关对 `/health` 与 `/api/health_check` 的匿名访问返回 302/401，匿名探针在实际部署中不可用；三个探针端点现统一携带 `Authorization: Bearer` 与凭证头，401 时按既有链路触发一次换牌重试。`getAnonymous` 保留为通用匿名能力，不再被探针使用。Python 与 Java SDK 同日做相同修改。

### 文档

- 2026-12-12：制定实施计划（基线、协议清单、Phase 0–10 与决策点 D1–D9），落地 AGENTS.md、README.md、LICENSE、CONTRIBUTING.md、SECURITY.md 等基础文件。
- 2026-12-12：新增中文开发文档与由代码生成的 API 参考 `docs/api-reference.md`；README、CONTRIBUTING.md 与 SECURITY.md 同步为已实现状态。
- 2026-12-12：文档改为 VitePress 站点（结构与 Python SDK 的文档一致）：单篇手册拆分为入门、核心能力、数字员工与协同、集成与部署、参考五个分组的 19 篇页面，新增本地搜索、导航折叠与图表放大预览，并移除 `docs/handbook.md`。新增 `npm run docs:site:dev` 与 `npm run docs:site:build`；文档契约测试改为覆盖 `docs/` 下全部页面。新增工作流 `.github/workflows/docs.yml`，推送到 GitHub 仓库的 `main` 后构建并发布到 GitHub Pages。新增根目录 `Makefile`：npm 脚本的同名入口，目标名与 Python SDK 的 Makefile 一致，另有独立的 `make sbom`。文档站点的默认上下文目录改为 `/taiyi/nodesdk/docs/`（与 Python、Java SDK 同一风格），GitHub Pages 构建仍为 `/taiyiflow-nodesdk/`。

### 变更

- 2026-12-12：完成 Phase 10 发布质量与可观测性（离线）。包根导出遥测类型 `Telemetry`、`TelemetryAttributes`、`TelemetrySpan`、`TelemetryValue` 与结构化日志辅助 `withLogContext`；新增子路径导出 `taiyiflow-sdk/otel`（`createOtelTelemetry`、`OtelTelemetryInit`），`@opentelemetry/api` 为可选同伴依赖，核心包不加载它。`AgentOptions` 与 `DigitalWorkerInit` 增加 `telemetry`，`registerTools` 增加 MCP 调用的 `telemetry` 选项；SDK 上报 `session.chat`、`tool.execute`、`ws.connect`、`mcp.call`、`worker.task` 五类 Span，以及 `chat_duration`、`tool_duration`、`ws_reconnect_count` 与 `outbox_depth`，属性只含标识符与状态。`createJsonLogger` 为异常增加脱敏后的 `exception` 字段。冻结的语义登记在计划第 4.13 节，相对 Python 的偏差登记在 5.13；OpenTelemetry 导出链路待使用方接入真实后端验证。
- 2026-12-12：完成 Phase 9 可选浏览器能力。新增子路径导出 `taiyiflow-sdk/browser`：`BrowserSettings`、`BrowserMode`、`BrowserRuntime`、`registerBrowserTools`、`BrowserNetworkPolicy`、`BrowserNavigationBlockedError`、`isLoginGate`、`BROWSER_TOOL_PREFIX` 与 `LOGIN_GATE_HINT`；`BrowserRuntime` 注册 18 个 `taiyiflow-in-chrome__` 工具（`tabs_context`、`tabs_create`、`navigate`、`set_view_size`、`wait_for`、`click`、`type`、`hover`、`scroll`、`select_option`、`press_key`、`get_element_info`、`get_element_ref`、`screenshot`、`read_text`、`read_console`、`execute_js`、`set_browser_type`），支持 `headless` 与 `remote_cdp` 两种模式；`AgentOptions` 增加 `browser`，`TaiyiAgent` 新增 `browserRuntime`，`DigitalWorkerInit` 增加 `browserSettings`，Worker YAML 新增 `tools.browser` 段（此前非 `disabled` 的 `tools.browser.mode` 会报错）。`playwright-core` 是可选同伴依赖，未安装时核心包与该子路径均可导入。导航只放行 `about:blank`、白名单主机以及解析到公网地址或 `allowed_cidrs` 的目标，并复查每个路由请求；截图只写入会话 workspace；`execute_js` 默认关闭；登录页只按地址探测并提示调用 `request_user_action`。新增 `examples/browser.ts`。冻结的语义登记在计划第 4.12 节，相对 Python 的偏差登记在 5.12；真实浏览器与 CDP 连接待联调。
- 2026-12-12：重连后的通知补投在 `notification.fetch_recent` 请求中同时带 `unacked_only: true`，只拉取尚未回执的通知，已处理的通知不再在每次重连时重复投递；`unread_only: true` 保留以兼容不支持该字段的后端，真实平台上的过滤效果待联调。
- 2026-12-12：完成 Phase 8 数字员工、认证与受控子任务。包根导出 `DigitalWorker`（身份校验与登记、协同连接、任务调度、显式暂停与恢复、排空关闭、恢复对账、观测 Hook `WorkerHook` / `WorkerEvent`）、`WorkerAuth`（`apiKey`、`jwt`、`persistentToken`、`withPrincipalCredential`）与 `EncryptedFileCredentialStore`、`WorkerApprovalHook`、`TaskResultReconciler`、`HealthServer`、`SubtaskOrchestrator` 与 `SubtaskCapabilitySnapshot`（`run_subtask` 受控子任务）、`WorkerConfig` / `buildWorker` / `runWorker` / `createJsonLogger`，新增 CLI `taiyiflow-worker`、`deploy/worker.yml`、`deploy/worker-extensions.mjs`、`examples/worker.ts` 与 `examples/worker-with-tasks.ts`；`TaiyiAgent` 无新增依赖。**破坏性变更**：Phase 7 导出的 `ScheduleTaskHandler` 更名为 `AgentSessionTaskHandler`，在定时任务之外补齐普通任务路由、默认 Flow、挂起等待、被动接管与检查点续跑，`schedule-tasks.ts` 改为 `session-tasks.ts`。冻结的语义登记在计划第 4.11 节，相对 Python 的偏差登记在 5.11；真实平台的任务、认证换牌、审批审计、恢复与子任务待联调。
- 2026-12-12：完成 Phase 7 协同连接与 Schedule。包根导出 `CollaborationPlugin`（显式 `start()` 的可选协同连接，默认不连接）、`SchedulePlugin`、`ScheduleRoute` 与 `ScheduleTools`（六个定时任务内置工具）、`TaskExecutor`、`PlatformTaskReporter`、`ScheduleTaskHandler` 及任务状态常量与异常；`TaiyiAgent` 新增 `renameSession`。任务先回报 running 再执行，终态回报失败进入 `report_unknown` 且只补传不重跑；定时任务按 agent/ask/plan/command 路由，断连后在预算内从网络检查点续跑。计划新增 4.10 与 5.10。
- 2026-12-12：完成 Phase 6 REST 能力全集、SKILL、媒体与 MCP。包根导出 REST 能力客户端（`SessionClient`、`SessionGroupClient`、`ModelsClient`、`SkillClient`、`MemoryClient`、`ConfigClient`、`FileClient`、`FlowMetadataClient`、`ScheduleClient`、`CollaborationTaskClient`、`NotificationClient`、`McpServerClient`、`IntentionClient`、`PrincipalClient`、`ClientDirectoryClient`、`QuotaCreditClient`、`AgentAppClient`、`AgentPluginClient`、`PlatformProbeClient`）与 `FlowRunClient`，新增异常 `FlowRunError`、`SubmissionUnknownError`、`FlowRunTimeoutError`；导出 SKILL 的解析、来源、供应、管理、同步与技能包工具（`SkillManager`、`SkillSynchronizer`、`SkillSupplier` 等）；导出 `MediaUnderstandingPlugin`、`ImageUnderstandingService`、`AskUserPlugin`、`RequestUserActionPlugin`、`SessionContextPlugin`；导出 MCP 客户端（`StreamableHttpMcpClient`、`StdioMcpClient`、`StdioMcpManager`、`StdioMcpPolicy`、`StdioMcpServerConfig`、`registerTools`）；`AgentOptions` 增加 `enableMediaTools`、`userInteractionHandler`、`enableRequestUserAction`、`skillSupplier`、`skillManager`，`TaiyiAgent` 新增 `supportSuspend()`；新增运行时依赖 `yaml`、`adm-zip`。注册后的 MCP 工具与内置工具走同一条权限、Hook 与回报链。冻结的语义登记在计划第 4.9 节，相对 Python 的偏差登记在 5.9；各能力端点、媒体 Flow 与真实 MCP 服务端待联调。
- 2026-12-12：完成 Phase 5 执行控制与恢复。`AgentSession` 新增 `pause`、`cancel`、`attach`、`resume`、`retry`、`repeat`、`recoverReport`、`attachWaiting`，支持断线对账与 MANUAL/AUTO 恢复；包根导出 `SessionClient`、`ToolCallRecordClient`、`SuspendedToolCallClient`、`ExternalToolResultClient`、`CheckpointToolResultsAdapter`、`PlatformResultReconciler`、`InMemoryReportOutbox`、`FileReportOutbox` 与 `ResumeLeaseRegistry`；`TaiyiAgent` 新增 `reconcileDeadLetters`、`flushResumeReports`；工具结果改为先写入 Outbox 再回报；`AgentOptions` 增加 `stateDirectory`、`outbox`，`recoveryPolicy`、`recoveryMaxAttempts`、`recoveryMinBackoffMs`、`recoveryMaxBackoffMs`、`autoRestartOnExecutionLoss`、`resumeEstablishTimeoutMs` 自本阶段起生效。恢复语义登记在计划第 4.8 节，相对 Java 的偏差登记在 5.8；真实平台的暂停、检查点与恢复流程待联调。
- 2026-12-12：完成 Phase 4 工具调度、审批与内置插件。包根导出 `PluginManager`、`toolDefinition`、`ToolDispatcher`、`ApprovalBroker`、`ToolResultReporter`、`PermissionGate`、`PermissionSettings`、`PermissionRule`、`ToolCategory`、`FilePlugin`、`SearchPlugin`、`ShellPlugin`、`BackgroundProcessRegistry`、`WorkspaceAudit` 与 `registerBuiltinPlugins`；`TaiyiAgent` 新增 `registerTool`、`onToolExecution`、`onPermission`、`workspaceFor`，`AgentSession` 新增 `approve`、`deny`；`AgentOptions` 增加 `workspace`、`enableBuiltinTools`、`allowedShellCommands`、`shellCommandTimeoutMs`、`permissionHook`、`permissionHooks`、`permissionSettings`；新增 `examples/tools.ts`。
- 2026-12-12：完成 Phase 2 传输层。包根导出 `RestClient`（动态 token、401 换牌重试、登录页防御、结构化错误、表单与流式 multipart 请求、原始字节下载）、`WebSocketStreamClient`、`SseStreamClient`、`SseFrameParser`、`StreamProtocolResolver`（AUTO 协议）与 `ExecutionController`（pause/cancel/可恢复检查点的请求封装）。
- 2026-12-12：完成 Phase 3 核心对话。包根导出 `TaiyiAgent`（`createSession`、`onStream`、`onLifecycle`、默认 Flow 解析、并发上限、WS→SSE 回退、幂等 `close()`）、`AgentSession`（`chat`、`wait`、`interrupt`、`close`）、`SessionStream` 与有界事件队列、`StreamIdleWatchdog`；新增 `StreamIdleTimeoutError`，`AgentOptions` 增加 `logger` 与 `onUnauthorized`；新增 `examples/minimal.ts` 与 `examples/multi-session.ts`。工具执行、执行控制与恢复尚未实现，真实平台待联调。
- 2026-12-12：新增异常 `StreamConnectionError`、`RequestTimeoutError`；新增可注入的 `Logger`，默认不输出。调用方的 `AbortSignal` 取消保持为运行时的 `AbortError`，不被包装成 SDK 异常。
- 2026-12-12：完成 Phase 1。包根导出协议模型（`ChatRequest`、`StreamEvent`、`ToolCall`、`ToolResult`、`RunContext`、`ResumableCheckpoint` 等）、事件与关闭码常量、`ServiceConfig`、请求默认值、异常层级与脱敏、四类 Hook 接口、权限判定和 `AgentOptions` 校验。出站模型拒绝未知属性，入站模型把未知字段保存在 `extra` 中。
- 2026-12-12：`CloseCode` 在参考 SDK 基础上增加 `SESSION_CONCURRENCY_EXCEEDED`（4029）；异常消息额外脱敏 `X-Taiyi-Principal-Credential`。

### 工程

- 2026-12-12：完成 Phase 10 工程与质量保障。新增覆盖率门槛（语句 88%、分支 82%、函数 90%、行 88%）、长期运行测试 `npm run test:stress`（`tests/stress`）、离线基准 `npm run bench`（`benchmarks/`，说明与结果见其中的 README 与 RESULTS）、依赖审计 `npm run audit`、`Dockerfile`、CI 矩阵（Linux/macOS × Node.js 22/24，含密钥扫描与镜像构建）以及发布脚本 `scripts/release.sh`（从不推送）；新增 `npm run docs:api` 与 `docs:check`。镜像构建、密钥扫描与 CI 矩阵尚未在本地验证；发布演练尚未执行。
- 2026-12-12：完成 Phase 0 工程骨架。建立 TypeScript（仅 ESM，Node.js 22 及以上）、Vitest、ESLint、Prettier 与 CI 配置，提供 `npm run check` 质量门禁和打包安装冒烟脚本。
- 2026-12-12：引入与 Python SDK 共用的契约 fixtures 及结构校验测试；登记协议核查差异（计划第 5.6 节）。包根暂未导出公共 API。
