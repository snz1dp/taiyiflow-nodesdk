# 变更日志

本文件记录项目的所有重要变更，格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

0.x 阶段的 minor 版本可能包含破坏性变更，并在对应条目标注。包根未导出的内部模块不承诺兼容。

## [Unreleased]

### 文档

- 2026-12-12：制定实施计划（基线、协议清单、Phase 0–10 与决策点 D1–D9），落地 AGENTS.md、README.md、LICENSE、CONTRIBUTING.md、SECURITY.md 等基础文件。

### 变更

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

- 2026-12-12：完成 Phase 0 工程骨架。建立 TypeScript（仅 ESM，Node.js 22 及以上）、Vitest、ESLint、Prettier 与 CI 配置，提供 `npm run check` 质量门禁和打包安装冒烟脚本。
- 2026-12-12：引入与 Python SDK 共用的契约 fixtures 及结构校验测试；登记协议核查差异（计划第 5.6 节）。包根暂未导出公共 API。
