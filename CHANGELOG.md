# 变更日志

本文件记录项目的所有重要变更，格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

0.x 阶段的 minor 版本可能包含破坏性变更，并在对应条目标注。包根未导出的内部模块不承诺兼容。

## [Unreleased]

### 文档

- 2026-12-12：制定实施计划（基线、协议清单、Phase 0–10 与决策点 D1–D9），落地 AGENTS.md、README.md、LICENSE、CONTRIBUTING.md、SECURITY.md 等基础文件。

### 变更

- 2026-12-12：完成 Phase 4 工具调度、审批与内置插件。包根导出 `PluginManager`、`toolDefinition`、`ToolDispatcher`、`ApprovalBroker`、`ToolResultReporter`、`PermissionGate`、`PermissionSettings`、`PermissionRule`、`ToolCategory`、`FilePlugin`、`SearchPlugin`、`ShellPlugin`、`BackgroundProcessRegistry`、`WorkspaceAudit` 与 `registerBuiltinPlugins`；`TaiyiAgent` 新增 `registerTool`、`onToolExecution`、`onPermission`、`workspaceFor`，`AgentSession` 新增 `approve`、`deny`；`AgentOptions` 增加 `workspace`、`enableBuiltinTools`、`allowedShellCommands`、`shellCommandTimeoutMs`、`permissionHook`、`permissionHooks`、`permissionSettings`；新增 `examples/tools.ts`。
- 2026-12-12：完成 Phase 2 传输层。包根导出 `RestClient`（动态 token、401 换牌重试、登录页防御、结构化错误、表单与流式 multipart 请求、原始字节下载）、`WebSocketStreamClient`、`SseStreamClient`、`SseFrameParser`、`StreamProtocolResolver`（AUTO 协议）与 `ExecutionController`（pause/cancel/可恢复检查点的请求封装）。
- 2026-12-12：完成 Phase 3 核心对话。包根导出 `TaiyiAgent`（`createSession`、`onStream`、`onLifecycle`、默认 Flow 解析、并发上限、WS→SSE 回退、幂等 `close()`）、`AgentSession`（`chat`、`wait`、`interrupt`、`close`）、`SessionStream` 与有界事件队列、`StreamIdleWatchdog`；新增 `StreamIdleTimeoutError`，`AgentOptions` 增加 `logger` 与 `onUnauthorized`；新增 `examples/minimal.ts` 与 `examples/multi-session.ts`。工具执行、执行控制与恢复尚未实现，真实平台待联调。
- 2026-12-12：新增异常 `StreamConnectionError`、`RequestTimeoutError`；新增可注入的 `Logger`，默认不输出。调用方的 `AbortSignal` 取消保持为运行时的 `AbortError`，不被包装成 SDK 异常。
- 2026-12-12：完成 Phase 1。包根导出协议模型（`ChatRequest`、`StreamEvent`、`ToolCall`、`ToolResult`、`RunContext`、`ResumableCheckpoint` 等）、事件与关闭码常量、`ServiceConfig`、请求默认值、异常层级与脱敏、四类 Hook 接口、权限判定和 `AgentOptions` 校验。出站模型拒绝未知属性，入站模型把未知字段保存在 `extra` 中。
- 2026-12-12：`CloseCode` 在参考 SDK 基础上增加 `SESSION_CONCURRENCY_EXCEEDED`（4029）；异常消息额外脱敏 `X-Taiyi-Principal-Credential`。

### 工程

- 2026-12-12：完成 Phase 0 工程骨架。建立 TypeScript（仅 ESM，Node.js 22 及以上）、Vitest、ESLint、Prettier 与 CI 配置，提供 `npm run check` 质量门禁和打包安装冒烟脚本。
- 2026-12-12：引入与 Python SDK 共用的契约 fixtures 及结构校验测试；登记协议核查差异（计划第 5.6 节）。包根暂未导出公共 API。
