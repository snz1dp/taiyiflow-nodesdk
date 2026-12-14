# TaiyiFlow Node SDK 实施计划

> 状态：**D1–D9 已于 2026-12-12 按建议定案（均为 A）**；Phase 0 至 Phase 10 已完成（离线），真实平台验收已于 2026-12-13 在本机后端执行，对话、工具、执行控制、协同、Schedule 与 Worker 的核心链路通过，未通过或未执行的部分仍待联调，结果见 8.3，M1 核心对话已具备离线闭环，客户端工具调度、审批、内置插件与执行控制、断线恢复、有界 Outbox 已落地；REST 能力客户端、SKILL、媒体与交互插件、Streamable HTTP 与 stdio MCP 已落地；可选协同连接、Schedule 插件与工具、任务执行器、平台回报与 Schedule 任务处理器已落地；常驻数字员工 `DigitalWorker`、三种认证形态与加密凭证存储、完整的 Agent 会话任务处理器、受控子任务、YAML 配置、扩展加载与 Worker CLI 已落地；可选 Chromium 浏览器工具（`taiyiflow-sdk/browser` 子路径，`playwright-core` 为可选同伴依赖）已落地，真实浏览器行为待联调；覆盖率门槛、长期运行测试、离线基准、Dockerfile、CI 矩阵、依赖审计、发布脚本、可选 OpenTelemetry、结构化日志辅助、开发手册与生成的 API 参考已落地，其中镜像构建、密钥扫描与 CI 矩阵待 CI 环境验证。
> 制定日期：2026-12-12
> 参考实现：`../taiyiflow-pythonsdk`（主要移植来源）、`../taiyiflow-javasdk`（功能与可靠性语义的原始来源）
> 协议权威：`../taiyiflow-dev` 后端实现
> 本文档是 Node SDK 唯一权威实施计划，范围、决策或进度变化应同步更新本文档。

## 1. 目标与原则

实现一个面向 Node.js 后台、CLI 与服务的 TaiyiFlow SDK，与 Java SDK、Python SDK 能力对齐，覆盖两类使用形态：

1. `TaiyiAgent` 主动驱动平台智能体：多会话并行、WS/SSE 流式对话、REST 能力、工具执行与 Hook。
2. `DigitalWorker` 常驻数字员工：协同连接、任务执行与回报、审批、恢复对账、子任务、凭证与运行状态管理。

实施遵循以下原则：

- **协议一致，API TypeScript 化**：线上字段、事件、端点和错误语义与后端一致；公开 API 使用 TypeScript 惯用法（`camelCase`、`AsyncIterable`、`AbortSignal`、Promise），不机械翻译 Python 或 Java。
- **以 Python SDK 为主要移植来源**：Python SDK 已吸收 Java SDK 截至 `8ec6e70` 的全部对齐批次与缺陷修复（含后端契约跟进），是三端中最新且最完整的同构实现。按 Python 的最终行为移植，可以避免重走 Java/Python 两侧各自踩过的缺陷；语义有疑问时回查 Java，协议有疑问时回查后端。
- **安全默认**：写工具默认需要审批；文件与搜索限定 workspace；Shell 与 stdio MCP 默认拒绝未显式允许的命令；日志与异常不得泄露令牌。
- **副作用谨慎**：`attach`/`resume` 不创建新执行；状态未知、结果回报未知或工具副作用不确定时禁止盲目重试。
- **可验证对齐**：每个阶段用契约 fixtures 与对照测试闭环；单元测试不冒充真实平台联调。
- **平台负责 LLM 编排**：SDK 不实现前端 UI、语音 dialogue 链路或另一套 Agent 大脑。

## 2. 基线

| 仓库                  | 基线提交    | 角色         | 说明                                                                                                              |
| --------------------- | ----------- | ------------ | ----------------------------------------------------------------------------------------------------------------- |
| `taiyiflow-pythonsdk` | `9bc5dfd`   | 主要移植来源 | 工作区干净；计划 Phase 0–28 全部离线完成，最近一次门禁记录为 1490 passed                                          |
| `taiyiflow-javasdk`   | `23d92aa`   | 语义仲裁     | 多模块（core/worker/collaboration/plugins/browser/spring-boot-starter）；工作区有未提交的文档改动，核对以提交为准 |
| `taiyiflow-dev`       | `58b3d6b66` | 协议权威     | 路由、schema、事件、关闭码、执行控制与协同封套以此为准                                                            |
| `taiyiflow-jssdk`     | `5f2c36a`   | 边界参照     | 浏览器前端 SDK（npm 包名 `taiyiflow`，UMD/ESM），与本仓库定位不同，见 D9                                          |
| `taiyiflow-electron`  | —           | 语义参照     | 执行控制与工具运行时语义的仲裁方，不能越过后端协议                                                                |

参考顺序：

1. **协议事实以 `../taiyiflow-dev` 后端代码为准**。
2. **功能与可靠性语义以 `../taiyiflow-pythonsdk` 为准**，其计划与变更日志记录了每项行为对齐的来源提交与刻意偏差；存在疑问时以 `../taiyiflow-javasdk` 仲裁。
3. 文档、注释与代码冲突时，先核查并在本计划登记差异，不得选择更方便实现的一种静默通过。

上游在实施期间继续演进时，按基线提交之后的增量单独登记为新的 Phase（参照 Python 仓 `plans/002` 的做法），不在本计划内混入未核实的增量。

### 2.1 移植规模参考

Python SDK 源码约 1.9 万行（不含测试、示例与文档），测试 1490 例。按模块的大致分布如下，用于安排阶段次序，不作为工作量承诺：

| 模块群       | Python 主要文件                                                          | 约行数 | 复杂度要点                                        |
| ------------ | ------------------------------------------------------------------------ | ------ | ------------------------------------------------- |
| 会话与智能体 | `session.py`、`agent.py`、`models.py`、`watchdog.py`、`session_lease.py` | 3900   | 状态机、恢复、挂起、网络冻结、并发配额            |
| Worker       | `worker/*.py`、`worker_entry.py`                                         | 4900   | 认证换牌、任务对账、子任务、todo/通知、CLI 与配置 |
| 协同         | `collaboration/*.py`                                                     | 1350   | WS 封套、重连、补投、Schedule 回调                |
| 传输与能力面 | `transport/*.py`                                                         | 3400   | REST/WS/SSE、能力客户端、挂起回填                 |
| 插件与工具链 | `plugins/*.py`、`tools/*.py`                                             | 4400   | File/Search/Shell、进程、媒体、调度、Outbox、对账 |
| 安全         | `security/*.py`                                                          | 1900   | 命令守卫、权限门控、shell 结构化分析              |
| 技能与 MCP   | `skills/*.py`、`mcp/*.py`                                                | 2500   | SKILL 供应/同步、HTTP 与 stdio MCP                |
| 浏览器       | `browser/*.py`                                                           | 1300   | Chromium 运行时、网络策略、登录页探测             |

### 2.2 基线增量核对（2026-12-12）

基线由 Python `2fa0d24`、Java `8ec6e70`、后端 `8006605956` 更新为 2 节的当前提交。基线之后的提交以文档为主，行为变更逐项核对如下。结论来自代码阅读，本次未重跑测试；真实平台验收仍见 8.3。

| 变更                                                                      | Python    | Java      | 后端         | Node 结论                                                                                                                                        |
| ------------------------------------------------------------------------- | --------- | --------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| 文件搜索与递归 grep 默认排除目录，`search_files` 增 `includeExcludedDirs` | `52162be` | `6830f2d` | —            | 已具备，无需改动：Phase 4 移植时已包含，排除目录表与 Python 一致（见 4.7）                                                                       |
| 重连通知补投只拉未回执                                                    | `1bb3115` | `8ab0c75` | `522a57cf6d` | 已具备，无需改动（见 5.10 与第 11 节）                                                                                                           |
| 恢复时跳过用户手动暂停的检查点，不静默续跑                                | —         | `f64e6c7` | —            | 已具备，无需改动：会话恢复命中手动暂停的检查点时停在 PAUSED，Worker 的恢复阶梯只挑选网络原因的检查点（`pickScheduleCheckpoint`），与 Python 一致 |
| 会话列表响应新增 `paused_session_ids`                                     | 未接入    | 未接入    | `733ffc2791` | 无需改动：会话列表的响应原样透传，调用方可直接读取；Python 与 Java 同样未建模                                                                    |
| 审批通知正文的工具名显示中文                                              | —         | —         | `06a5cbac`   | 纯后端变更，SDK 无需改动                                                                                                                         |

## 3. 技术选型与包结构

D1–D9 已于 2026-12-12 按建议定案，下表为定案后的技术选型；决策依据与被否选项见第 10 节。

| 项目           | 定案                                                                                       | 决策点 |
| -------------- | ------------------------------------------------------------------------------------------ | ------ |
| 运行时         | Node.js 22 及以上（当前维护中的 LTS）                                                      | D2     |
| 语言           | TypeScript，`strict` 全开；源码 ESM，使用 `node:` 协议前缀导入内置模块                     | —      |
| 分发           | npm 包，版本从 `0.1.0` 起，0.x 阶段 minor 可含破坏性变更                                   | D1     |
| 模块格式       | 仅 ESM（`"type": "module"`），带类型声明的双入口条件导出                                   | D2     |
| 包结构         | 单包，按子路径导出可选能力（`/worker`、`/browser`、`/otel`）                               | D3     |
| HTTP / SSE     | Node 内置 `fetch` 流式读取，自行严格解析 SSE 帧；不引入 HTTP 框架                          | —      |
| WebSocket      | `ws`（握手需要自定义 `Authorization` 头）                                                  | D5     |
| 数据模型       | `zod` 定义线上 schema，出站字段拼写校验、入站前向兼容                                      | D4     |
| SKILL 与技能包 | `yaml` 解析 front matter，`adm-zip` 读写技能包；随 Phase 6 引入，开发依赖 `@types/adm-zip` | —      |
| 取消与清理     | `AbortSignal` 贯穿取消与超时；资源提供幂等 `close()`，不依赖隐式全局状态                   | —      |
| 进程           | `child_process.spawn`，`shell: false`；POSIX 进程组与进程树清理                            | —      |
| 凭证加密       | Node 内置 `crypto` 的 AES-256-GCM；主密钥来自环境变量或权限 0600 的密钥文件                | —      |
| 浏览器         | `playwright-core` 作为可选同伴依赖，使用方自备 Chromium                                    | D7     |
| MCP            | 自行实现 Streamable HTTP 与 stdio 客户端                                                   | D6     |
| 测试           | Vitest；本地假 WS/SSE/REST 服务；`@types/ws` 等类型齐全                                    | D8     |
| 静态检查       | `tsc --noEmit`、ESLint（含 `@typescript-eslint` 推荐规则）、Prettier                       | D8     |
| 可观测性       | 可注入 logger；OpenTelemetry 作为可选子路径，核心包不依赖                                  | —      |

核心依赖保持最小。标「—」的条目属于 Node 平台的直接推论（例如握手鉴权头、流式读取），不单列决策点；如有异议可在拍板时一并提出。

### 3.1 目标目录

```text
taiyiflow-nodesdk/
├── package.json
├── tsconfig.json
├── README.md
├── AGENTS.md
├── LICENSE
├── CHANGELOG.md
├── CONTRIBUTING.md
├── SECURITY.md
├── plans/
│   └── 001-node-sdk-implementation.md
├── src/
│   ├── index.ts                 # 稳定公共出口
│   ├── agent.ts                 # TaiyiAgent、配置与资源所有权
│   ├── session.ts               # AgentSession、会话状态与执行控制
│   ├── hooks.ts                 # 四类 Hook
│   ├── models/                  # 请求、事件、工具、检查点等协议模型
│   ├── errors.ts                # 公共异常层级与脱敏
│   ├── transport/               # REST、WS、SSE、协议解析、能力客户端
│   ├── tools/                   # 插件管理、工具调度、运行时、进程管理、Outbox
│   ├── plugins/                 # File、Search、Shell、媒体与高价值工具
│   ├── skills/                  # SKILL 来源、供应、管理与同步
│   ├── security/                # 命令守卫、权限门控、shell 结构化分析
│   ├── browser/                 # 可选 Chromium 运行时与网络策略
│   ├── mcp/                     # Streamable HTTP 与 stdio MCP
│   ├── collaboration/           # 可选协同连接与定时任务
│   └── worker/                  # 数字员工、任务、认证、凭证、配置与 CLI
├── examples/
├── tests/
│   ├── unit/
│   ├── contract/                # 契约 fixtures 与 Python/Java 用例对照
│   ├── integration/             # 默认跳过，显式配置后运行
│   └── fixtures/
└── deploy/
```

允许在实现时合并小模块，但不得把传输、会话状态、工具副作用和 Worker 状态机重新耦合为单体文件。稳定公共 API 从包根显式导出，内部模块不承诺兼容。

## 4. 公共 API 草案

Phase 1 冻结签名后再实现后续模块。以下为目标形态，若后端协议或决策点要求调整，应记录原因并同步 README 示例。

### 4.1 最小流式对话

```ts
import { TaiyiAgent } from "taiyiflow-sdk";

const agent = new TaiyiAgent({
  baseUrl: process.env.TAIYIFLOW_BASE_URL!,
  apiKey: process.env.TAIYIFLOW_API_KEY!,
  flowId: process.env.TAIYIFLOW_FLOW_ID,
});

try {
  const session = agent.createSession();
  for await (const event of session.chat("你好，请介绍一下你自己")) {
    if (event.messageText !== undefined) {
      process.stdout.write(event.messageText);
    }
  }
} finally {
  await agent.close();
}
```

`chat()` 返回单一异步事件流；Hook 是同一事件流上的观察与扩展机制，不另建竞争消费通道。调用方可并发迭代多个会话；`flowId` 可省略，首次执行时从 `/api/v1/config` 解析服务端默认 Flow（待 Phase 0 对后端复核）。

### 4.2 命名映射

| Python / Java                                          | Node 目标 API                                                                          | 语义                                                   |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `TaiyiAgent(...)` / `TaiyiAgent.builder()`             | `new TaiyiAgent(options)`                                                              | 构造时校验必填配置                                     |
| `agent.session()` / `newSession()`                     | `agent.createSession({ sessionId?, sessionHooks?, streamHooks? })`                     | 新建隔离会话，可指定 `sessionId` 与会话级 Hook         |
| `chat(...)`                                            | `chat(input, options?)`                                                                | 返回 `AsyncIterable<StreamEvent>`                      |
| `on_stream()` / `onStream()`                           | `onStream()`                                                                           | 注册流 Hook                                            |
| `register_tool()`                                      | `registerTool(name, handler, { definition })`                                          | 注册自定义工具；只有带 definition 的工具才会声明给平台 |
| `on_tool()` / `onToolExecution()`                      | `onToolExecution()`                                                                    | 注册工具 Hook                                          |
| `on_permission()` / `onPermission()`                   | `onPermission()`                                                                       | 注册权限 Hook                                          |
| `on_session()` / `onLifecycle()`                       | `onLifecycle()`                                                                        | 注册会话 Hook                                          |
| `pause()` / `cancel()`                                 | 同名异步方法                                                                           | 服务端执行控制                                         |
| `attach()` / `resume()`                                | `attach()`、`resume(checkpoint?)`，返回事件流                                          | 重接原执行或检查点，不主动新建 run                     |
| `retry()` / `repeat()`                                 | 同名方法，返回事件流                                                                   | 明确创建新 run                                         |
| `recover_report()`                                     | `session.recoverReport(entry)`，返回事件流或 `undefined`                               | 只补传 Outbox 里存的检查点结果，不执行工具             |
| `attach_waiting()`                                     | `attachWaiting(runId)`                                                                 | 新会话接管平台确认处于等待中的 run                     |
| —                                                      | `agent.reconcileDeadLetters()`、`agent.flushResumeReports()`                           | 重连后对账死信；重启后补传本 Flow 的检查点结果         |
| `approve()` / `deny()`                                 | 同名同步方法，返回 `boolean`                                                           | 裁决本地待审批工具；未知或重复回执返回 `false`         |
| `interrupt()`                                          | 同名方法                                                                               | 仅取消本地执行与流资源                                 |
| `wait(timeout=None)`                                   | `wait({ timeoutMs?, signal? })`                                                        | 等待会话结束                                           |
| `aclose()` / `shutdown()`                              | `close()`                                                                              | 幂等释放资源                                           |
| `worker.start()` / `aclose()`                          | `start()` / `close()`；另有 `wait()`、`pause()` / `resume()`、`drain(timeoutMs)`       | 明确生命周期与资源所有权                               |
| `flow_adapter=`                                        | `flowAdapter`                                                                          | 定制新执行首帧的回调，attach/resume 不经过             |
| `FlowRunClient` 与各能力客户端                         | 同名类，均以 `RestClient` 构造                                                         | 同步与异步 Flow 执行、REST 能力面，见 4.9              |
| `SkillManager` / `SkillSynchronizer` / `SkillSupplier` | 同名类                                                                                 | SKILL 的本地与平台管理、安装同步、按请求供应，见 4.9   |
| `mcp.register_tools(client, name, plugins)`            | `registerTools(client, serverName, pluginManager)`，也可用 `client.registerTools(...)` | 注册为 `c_{serverName}_{工具名}`，走同一条工具链       |
| `StdioMcpManager.instance(config)`                     | 同名方法                                                                               | 按配置复用 stdio MCP 实例                              |

| `CollaborationPlugin(...)` | `new CollaborationPlugin(baseUrl, init)`，`start()` / `close()` | 显式启动的可选协同连接，见 4.10 |
| `collaboration.schedule.SchedulePlugin` | `new SchedulePlugin(collaboration, { logger? })`，`schedule`、`scheduleOnce`、`cancel` | 按协同链路的时钟运行回调并各自回报结果 |
| `ScheduleTools` | `new ScheduleTools(rest, route?)` 或 `ScheduleTools.register(plugins, rest, route?)` | 六个定时任务内置工具，见 4.10 |
| `AgentSessionTaskHandler` | `new AgentSessionTaskHandler(agentFor, init)`（Phase 7 导出时名为 `ScheduleTaskHandler`） | 执行定时任务与普通任务派发：agent/ask/plan/command 四种模式、默认 Flow 路由、挂起等待、被动接管与检查点续跑，见 4.10、4.11 |
| `TaskExecutor` / `PlatformTaskReporter` | 同名类：`new TaskExecutor(handler, reporter, { registryCapacity?, logger? })`、`new PlatformTaskReporter(rest)` | 先回报 running 再执行；终态回报失败进入 `REPORT_UNKNOWN` |
| `DigitalWorker(...)` | `new DigitalWorker(init)`：`start()`、`wait()`、`pause()`、`resume()`、`drain(timeoutMs)`、`close()` | 常驻数字员工：身份、协同连接、任务调度、恢复对账与观测 Hook，见 4.11 |
| `WorkerAuth` / 凭证存储 | `WorkerAuth.apiKey(...)`、`.jwt(...)`、`.persistentToken(token, deviceId, store, init?)`、`.withPrincipalCredential(...)`；`EncryptedFileCredentialStore` | API Key、JWT、persistentToken 与 `tyac-` 接入凭证，401 换牌，独立加密凭证存储，见 4.11 |
| `SubtaskOrchestrator` / `run_subtask` | `new SubtaskOrchestrator(rest, plugins, dispatcher?, init)` | 受控子任务：模式只降不升、能力快照、本地与远程投递、取消与超时，见 4.11 |
| `runWorker(configPath, init?)` / `taiyiflow-worker` | `runWorker(path, { secrets?, load?, logger?, signal? })`；CLI `taiyiflow-worker --config deploy/worker.yml` | YAML 配置、扩展动态加载与进程入口，见 4.11 |
| `BrowserSettings` / `BrowserMode` | 从 `taiyiflow-sdk/browser` 导出：`new BrowserSettings(init)`、`BrowserSettings.disabled()`、`BrowserSettings.of(value)` | 浏览器配置，属性以 `Ms` 结尾表示毫秒，见 4.12 |
| `BrowserRuntime` / `register_browser_tools` | `new BrowserRuntime(settings, rest, { driver? })`、`registerBrowserTools(plugins, rest, settings?)` | 注册 18 个 `taiyiflow-in-chrome__` 工具；`TaiyiAgent` 的 `browser` 选项自动完成注册，见 4.12 |
| `BrowserNetworkPolicy` / `is_login_gate` | 同名导出（`isLoginGate`）；另有 `BrowserNavigationBlockedError`、`BROWSER_TOOL_PREFIX`、`LOGIN_GATE_HINT` | 导航目标校验与登录页探测，见 4.12 |

类名 `TaiyiAgent`、`DigitalWorker`、`AgentSession` 与两份参考 SDK 保持一致，便于跨语言对照。

### 4.3 模型与异常

- 模型至少覆盖 `ChatRequest`、`StreamEvent`、`ToolCall`、`ToolResult`、`RunContext`、`ResumableCheckpoint`、`AgentLoopControlResult`、Worker 任务与身份模型。
- 线上 JSON 严格使用 `input_value`、`session_id`、`run_id` 等后端字段名；未知入站字段保留前向兼容性，出站请求不得静默拼错字段。TypeScript 属性使用 `camelCase`（D4=A），由 `zod` schema 负责与线上字段名的双向映射。
- `StreamEvent.messageText` 只读取文本型 `data.chunk`；错误信息读取 `data.error`。
- 异常层级为 `TaiyiFlowError` 下的 `ConfigurationError`、`TransportError`（含 `AuthenticationError`、`ApiError`、`LicenseError` 及其子类、`StreamClosedError`）、`ProtocolError`、`SessionClosedError`、`SessionConflictError`、`ToolExecutionError`（含 `ApprovalTimeoutError`）、`RecoveryError`（含 `OutboxError`、`ReportConflictError`）。
- `ApiError` 保留 HTTP 状态码及结构化 `detail`/`code`；异常字符串默认不包含 Authorization、凭证头或敏感环境变量。
- 用户取消通过 `AbortSignal` 表达，不转换为 SDK 异常；SDK 内部的超时与协议关闭使用专用异常类，二者不得混淆。

### 4.4 Phase 1 冻结的契约

以下语义已随 Phase 1 落地并由测试固定；后续阶段不得静默更改，确需调整时先更新本节并登记变更记录。

- **模型映射**：属性名取线上字段名的 `camelCase`（`session_id` → `sessionId`）。仅三处保留参考 SDK 的短名作为别名：`input_files` → `files`、`reasoning_enabled` → `reasoning`、`model_key` → `model`。
- **出站严格、入站宽松**：出站模型（`ChatRequest`、`ToolResult`、`ToolSuspendPayload` 等）出现未知属性即抛 `ConfigurationError`（`… has unknown field(s): x`），校验失败抛 `ConfigurationError`（`Invalid <模型>: <字段>: <原因>`，`cause` 为 ZodError）。入站模型（`StreamEvent`、`ToolCall`、`ResumableCheckpoint` 等）把未知线上字段原样保存在只读 `extra` 中，`toWire` 时合并回线上对象；结构不合法抛 `ProtocolError`。
- **入站模型由 `fromWire` 构造**：入站模型的类型是 `fromWire` 的返回类型（必含 `extra`），调用方不要手写对象字面量。
- **异常**：所有公共异常继承 `TaiyiFlowError`，`name` 取实际类名，消息在构造时脱敏。`ApiError` 保留 `status`、`detail`、`method`、`path`，`detailCode` 取字符串 detail 或对象 detail 的 `code`/`detail`，`errorCode` 取响应头 `x-taiyiflow-error-code`。
- **脱敏**：除 Python 已覆盖的 `__TOKEN__`、Authorization（Bearer/Basic）、`api_key`/`access_token`/`persistent_token`/`result_token` 和 URL userinfo 外，Node 额外脱敏 `X-Taiyi-Principal-Credential` 的值（AGENTS.md 要求凭证头不得出现在日志与异常中）。
- **关闭码**：`CloseCode` 在 Python 的基础上增加 `SESSION_CONCURRENCY_EXCEEDED = 4029`（Phase 0 核查确认）；1012 视为可恢复的服务重启，不计入错误关闭码。
- **时长与 Hook**：配置中的时长一律用毫秒并以 `Ms` 结尾（`timeoutMs`、`recoveryMinBackoffMs`）。四类 Hook 的回调既可同步也可异步返回（`MaybePromise<T>`），按注册顺序依次等待执行，Agent 级 Hook 先于会话级 Hook。流 Hook 与会话 Hook 是观察者，其异常被捕获并经 logger 记录，不影响事件流；工具 Hook 与权限 Hook 的异常使该次工具调用失败并照常回报。
- **权限判定**：`PermissionPolicy` 为 `auto` / `confirm` / `readonly`。`confirm` 对写操作给出 `ask`，对只读工具给出 `allow`；`readonly` 采用只读白名单，名单外一律 `deny`。权限 Hook 的 `onPermission` 可直接返回 `PermissionDecision`，或返回带 `reason` 的 `PermissionResult`（替代 Python 的 `PermissionHook.evaluate`）。
- **取消**：用户取消只通过 `AbortSignal` 传入，SDK 不把它包装成异常，也不吞成普通失败结果。
- **Agent 配置**：`resolveAgentOptions` 在构造时校验 `baseUrl`（非空且为 http/https 绝对地址）、`flowId`、`clientType`、队列与并发上限、恢复次数与退避区间、各项超时；`flowId` 可省略，由后续阶段在执行时解析服务端默认 Flow。`AgentOptions` 随各阶段补充：Phase 3 增加 `logger` 与 `onUnauthorized`，Phase 4 增加 workspace、shell 与权限选项（见 4.7），Phase 5 增加 `stateDirectory`、`outbox` 与恢复相关选项（见 4.8）；SKILL、浏览器与身份相关选项随各自阶段补充。

Phase 1 的范围取舍：Worker 协同任务模型（`TaskDispatch`、`TaskCancel`、`ScheduleCancel`、`ReleasePush`、`ResumeRequest`）在 Python 中为手工解析的数据类，放到 Phase 7/8 随协同连接实现；`FlowMetadata` 在 Phase 4 只为工具供应增加了最小只读模型（`agent.getFlowMetadata`），完整字段与对照测试放到 Phase 6。

### 4.5 Phase 2 冻结的传输语义

以下语义已随 Phase 2 落地并由测试固定；后续阶段不得静默更改，确需调整时先更新本节并登记变更记录。传输类从包根导出，调用方一般通过 `TaiyiAgent` 间接使用（Phase 3）。

- **REST 超时**：`RestClient` 的 `timeoutMs`（默认 30000，必须为正数）可被单次请求的 `RequestOptions.timeoutMs` 覆盖，覆盖连接、响应头和响应体读取全过程。Python 另有独立的连接超时，Node 不单独提供（刻意偏差）。
- **流式请求的握手超时**：`rest.stream()` 的超时只覆盖到响应头返回，响应体由调用方持有和释放，避免长连接被握手超时中断；流空闲看门狗由 Phase 3 实现。
- **取消与超时的区分**：调用方的 `AbortSignal` 触发时，异常保持运行时的 `AbortError`，不包装成 SDK 异常；SDK 自身超时抛 `RequestTimeoutError`；连接失败等其他传输故障抛 `TransportError`（`REST request failed: <方法> <路径>`）；握手建立失败抛 `StreamConnectionError`。
- **登录页防御**：网关返回 301/302/303/307/308 且 `Location` 的路径包含登录路径（默认 `/login`，可用 `loginPathPatterns` 覆盖）时，或 JSON 请求得到 2xx 但响应体不是 JSON 对象/数组（如登录页 HTML）时，视为凭证失效，抛 `ApiError(401)`，`detail` 为固定的中文说明。空响应体、原始字节下载（`getBytes`、`requestRaw`）的 2xx 响应体不参与登录页判断，后者只检查重定向。
- **401 换牌重试**：出现上述登录页特征或状态码 401 时，先调用一次 `onUnauthorized`（如有）刷新凭证，再重试一次；重试后仍失败则抛 `ApiError(401)`。匿名请求不触发换牌。
- **错误映射**：非 2xx 响应抛 `ApiError`，保留 `status`、`method`、`path`、`detail`（JSON 响应取 `detail` 字段，否则取整个解析结果；非 JSON 取正文前 4096 字符）和响应头中的错误码。错误响应体最多读取 64 KiB。
- **URL 与查询参数**：路径段用 `pathSegment` 编码（等价 Python `quote(safe="")`）；`appendQuery` 对键排序，忽略 `undefined`/`null`，数组展开为同名多值，布尔值编码为 `true`/`false`（Python 发送 `True`/`False`，后端两者都接受，刻意偏差）。
- **上传与下载**：`postMultipart` 以流式请求体发送 multipart，边界为 `taiyiflow-sdk-<随机标识>`；字段名与文件名中的引号、反斜杠和换行被替换为下划线，字段值原样发送（与 Python 一致）。`getBytes` 返回原始字节。
- **关闭**：`RestClient.close()` 幂等；关闭后的客户端拒绝新请求，抛 `TransportError`。
- **对话 WebSocket**：地址为 `<base>/api/v1/run/<编码后的 flowId>/websocket`，凭证放在请求头，不放在 URL。令牌在每次连接时读取；显式传入的 `Authorization` 头优先。连接建立后立即发送首帧（满足 10 秒限制），首帧内容为 `ChatRequest` 的线上字段。二进制帧被忽略；无法解析的文本帧抛 `ProtocolError`；正常关闭（1000）结束事件流，其他关闭码抛 `StreamClosedError`（带关闭码），连接被断开按 1006 处理。调用方取消会关闭连接并结束事件流。该通道只接收事件，不提供工具结果回传。
- **SSE**：以 `POST /api/v1/run/<flowId>/stream` 发起，`Accept: text/event-stream`；会话标识从响应头 `X-TaiyiFlow-Session-id` 读取。帧解析兼容 LF、CRLF、CR 三种换行，忽略注释行，`data:` 多行以 `\n` 拼接，流结束时未以空行结尾的最后一帧照常派发。显式写了 `event:` 的事件按给定类型派发；未写 `event:` 时数据本身必须是事件对象。响应以 BOM 开头视为协议错误，无效 UTF-8 字节被替换而不是中断流。调用方取消会释放连接并结束事件流。
- **AUTO 协议**：`StreamProtocolResolver` 在显式配置时直接使用；为 AUTO 时读取一次 `/api/v1/config` 的 `stream_protocol` 并缓存，`refresh()` 重新读取。取值未知或读取失败时回退到 WebSocket，并通过 logger 记录警告。logger 可注入，默认不输出。

### 4.6 Phase 3 冻结的会话语义

以下语义已随 Phase 3 落地并由测试固定；后续阶段不得静默更改，确需调整时先更新本节并登记变更记录。`TaiyiAgent`、`AgentSession`、`SessionStream`、`StreamIdleWatchdog` 从包根导出。

- **启动时机**：`session.chat(message | ChatRequest, { tweaks?, files?, requestType?, signal? })` 立即启动本次执行并返回单一事件流 `SessionStream`，不等到首次迭代才连接。传入 `ChatRequest` 时不能再带字段覆盖项，否则抛 `ConfigurationError`；新执行固定 `executionMode = "start"`，不伪造 `message_id`。
- **请求定制顺序**：写入会话标识 → 应用 `requestDefaults`（请求里的显式值优先）→ `flowAdapter`（可修改或替换请求，返回的请求重新固定 `sessionId`；返回非对象抛 `ConfigurationError`）→ 规范化关联会话 → 写入客户端身份。
- **有界缓冲与背压**：每个流有容量为 `eventQueueSize`（默认 256）的独立队列。队列满时，真实事件让生产者等待，心跳被丢弃并计入 `droppedHeartbeats`。`for await` 提前退出不中断执行；需要停止时调用 `stream.close()` 或 `session.interrupt()`。
- **取消**：`AbortSignal` 触发等同于本地 `interrupt()`：事件流正常结束、不抛异常，会话进入 `interrupted`；连接建立期间被取消同样直接结束。中断只释放本地资源，不通知服务端，也不销毁 `paused`/`suspended` 的冻结执行。
- **终态映射**：服务端关闭事件 → `done`（出现过挂起检查点或 agent_loop_waiting 时为 `suspended`）；需要用户恢复的暂停检查点 → `paused`；流结束但没有关闭事件 → `disconnected`；关闭码 1012（服务重启）→ `disconnected`。错误事件与传输异常使本次执行以异常结束（`ProtocolError`、`StreamIdleTimeoutError` 等），授权到期或未生效映射为 `LicenseExpiredError`。
- **Hook**：Agent 级先于会话级，按注册顺序依次等待；文本事件先 `onEvent` 后 `onChunk`。流 Hook 与会话 Hook 的异常被捕获并经 logger 记录，不影响事件流。`agent.onStream()`、`agent.onLifecycle()` 返回自身，可链式调用。
- **等待**：`wait({ timeoutMs?, signal? })` 在本次执行结束时返回 `true`，超时返回 `false`；`signal` 中止时抛运行时的 `AbortError`，执行本身不受影响。
- **空闲看门狗**：等待下一个事件的间隔超过 `streamIdleTimeoutMs`（默认 1200000，0 表示关闭）时，本次执行以 `StreamIdleTimeoutError` 结束并释放连接。
- **流协议编排**：`flowId` 省略时从 `/api/v1/config` 解析服务端默认 Flow 并缓存。AUTO 协议下仅当 WebSocket 连接失败（`StreamConnectionError`）才回退到 SSE，连接建立后的其他故障直接失败，不会重复启动执行。SSE 响应头里的会话标识会替换客户端生成的会话标识。
- **并发上限**：`maxSessionConcurrency` 显式配置优先，`0` 表示禁止执行；未配置时取平台配置的 `client_max_session_concurrency`（缺省 3，负数表示不限）。平台配置尚未加载时先放行再异步复核，超限时本次执行以 `SessionConflictError` 失败；配置读取失败按不限处理，30 秒内不重试。同一时刻有其他会话在执行时记录一条警告。
- **资源与身份**：`session.close()` 与 `agent.close()` 幂等；Agent 关闭时中断全部会话并关闭 REST 客户端，之后拒绝新建会话。会话数受 `maxSessions`（默认 100）限制，重复的 `sessionId` 抛 `SessionConflictError`。`clientId` 缺省为每个 Agent 一个随机 UUID，`deviceId` 缺省与之相同。
- **新增配置**：`AgentOptions` 增加 `logger`（默认不输出）与 `onUnauthorized`（凭证失效时刷新后重试一次）。

### 4.7 Phase 4 冻结的工具链语义

以下语义已随 Phase 4 落地并由测试固定；后续阶段不得静默更改，确需调整时先更新本节并登记变更记录。`ToolDispatcher`、`ApprovalBroker`、`ToolResultReporter`、`PluginManager`、`PermissionGate`、`PermissionSettings`、`PermissionRule`、`toolDefinition` 与三个内置插件均从包根导出。

- **工具链顺序**：`ToolDispatcher.dispatch` 固定为「能力与请求模式检查 → 权限 → before → takeover 或插件 → after」，结果一律交由调用方回报 REST。能力快照里没有的工具名（平台以 `c_local_` 前缀下发时同样算命中）返回 `Tool is not present in the capability snapshot`；`ask`/`plan` 请求模式下的写操作返回 `Mutating tools are disabled in <mode> mode`。
- **权限判定**：未配置 `permissionHook` 时先用默认策略判定，再依次执行权限 Hook；配置了 `permissionHook` 时它替代默认门控，默认策略只决定工具目录里声明哪些工具。任一环节给出 `deny` 即终止。权限 Hook 抛出异常时该次调用失败（`Permission check failed: …`），调用方的 `AbortSignal` 取消照常向上传递，不转成失败结果。
- **ASK 与审批**：`ask` 进入会话级等待，由 `session.approve(callId)` / `session.deny(callId, reason?)` 裁决，未知或已裁决的 `callId` 返回 `false`。默认超时 `permissionTimeoutMs` 为 300000，0 表示一直等待；超时或拒绝都形成失败结果并照常回报，超时消息为 `工具 <名称> 的执行确认已超时（等待用户确认超过 <时长>），用户未及时响应。…`。同一 `callId` 重复等待抛 `ToolExecutionError`。
- **默认门控（`PermissionGate`）**：`write_file` 与 `file_edit` 始终需要确认，除非 `permissionSettings.writeConfirmation` 为 `direct`；`readonly` 对写操作直接拒绝（`只读模式禁止执行该工具 (<名称>)`），对白名单外的只读工具同样拒绝，显式 `allow` 规则可以豁免；`confirm` 下写操作转 `ask`；`auto` 下始终执行高危命令守卫，命中即拒绝。命令无法完全解析时，`auto` 仍执行高危守卫（命中即拒绝），其余策略转为确认。权限规则按工具类别或工具名匹配，`deny` 优先于 `ask`，`ask` 优先于 `allow`。
- **Hook 修改**：`before` 返回新的 `ToolCall` 即替换本次调用，返回 `undefined` 表示取消（`Tool call cancelled by before hook`），抛出异常使调用失败；`takeover` 只有返回结果才接管，后面的 Hook 不再执行；`after` 返回新结果即替换，其异常被忽略，不会把已完成的调用变成失败。
- **插件管理**：`PluginManager` 用 `register(name, handler, { definition })` 注册工具，名称必须非空、定义的名称必须与注册名一致。`execute` 找不到处理器时返回 `No handler for tool: <名称>`，处理器抛出的异常脱敏后作为失败结果返回。`close()` 幂等并关闭已注册的可关闭插件。
- **结果回报**：`ToolResultReporter` 只向 `POST /api/v1/agents/client/call/result` 发送结果，默认最多重试 3 次、首次间隔 500 ms、指数退避。平台以 `tool_call_paused`/`tool_call_cancelled` 拒绝时视为已处理（丢弃，不重放）；401/403/408/429 与 5xx 重试；其余 4xx 请求缺陷进入 `dead_letter`，重试耗尽后为 `pending`。结果既没有 `success` 也没有 `suspend` 时抛 `ToolExecutionError`。
- **Agent 接线**：`TaiyiAgent` 收到工具事件后经上述链路执行并回报；会话被中断、恢复代次变化或会话已不接受结果时，迟到的结果被丢弃且不回报；回报未被接受时向事件流发送 `ToolExecutionError`。`enableBuiltinTools` 默认开启，注册 Shell、File、Search 三个插件；`enableBuiltinTools: false` 时不注册，适合只使用自定义工具的场景。
- **工作区**：`workspace` 是内置工具的根目录，默认为当前工作目录，支持 `~`。每个会话在根目录下获得独立子目录（由 flowId 与 sessionId 确定，同一会话稳定），工具上下文的 `workspace` 指向该子目录；File、Search 与 Shell 的 `cwd` 都不能离开配置的根目录。
- **内置工具**：
  - File（`read_file`、`write_file`、`file_edit`、`list_files`）：路径解析后必须位于工作区内，符号链接指向外部时拒绝；写入为原子替换；读取依次尝试 BOM、UTF-8、Big5、GB18030，与 Python 的判定结果一致。
  - Search（`search`/`grep`、`glob_files`、`search_files`）：不跟随符号链接，默认跳过 `node_modules`、`.git` 等目录与二进制文件；`search_files` 单次最多返回 200 条，支持 `offset`、`includeHidden`、`includeExcludedDirs` 与 glob 过滤。
  - Shell（`shell`/`bash`/`execute_command`/`shell_exec`）：用 `spawn` 直接启动、不经过系统 shell，第一个词元必须精确命中 `allowedShellCommands`（默认为空，即全部拒绝）；超时为 `shellCommandTimeoutMs`（默认 30000），单次调用可用 `timeout`（秒）覆盖。后台进程通过 `process_list`/`process_output`/`process_stop`/`process_cleanup`/`task_delete` 管理，句柄是 SDK 私有的随机标识，只在其所属会话内有效；停止会结束整个进程树，会话关闭时停止该会话的后台进程，单次执行结束不停止。
- **新增配置**：`AgentOptions` 增加 `workspace`、`enableBuiltinTools`、`allowedShellCommands`、`shellCommandTimeoutMs`（必须为正数）、`permissionHook`、`permissionHooks`、`permissionSettings`。

### 4.8 Phase 5 冻结的恢复与 Outbox 语义

以下语义已随 Phase 5 落地并由测试固定；后续阶段不得静默更改，确需调整时先更新本节并登记变更记录。`ExecutionController`、`SessionClient`、`ToolCallRecordClient`、`SuspendedToolCallClient`、`ExternalToolResultClient`、`CheckpointToolResultsAdapter`、`PlatformResultReconciler`、`InMemoryReportOutbox`、`FileReportOutbox` 与 `ResumeLeaseRegistry` 从包根导出。

- **执行控制**：`pause()` 调用 `POST /api/v1/run/sessions/{sessionId}/pause`，受理后进入 `pausing`，等流以关闭事件或暂停检查点结束后落到 `paused`；调用失败则回到之前的状态。`cancel()` 调用同路径下的 `cancel`。两者只作用于平台，`interrupt()` 只取消本地资源，不通知服务端，也不终止 `paused`/`suspended` 的冻结执行。
- **attach / resume**：`attach()` 以 `attach` 模式重接原 run，带上当前的 `afterEventId` 与执行游标；`resume(checkpoint?)` 未传检查点时经 `GET /api/v1/run/checkpoints/resumable` 发现，并经 `GET /api/v1/agents/flows/{flowId}/sessions/{sessionId}` 核对会话。二者都不创建新 run；`retry()` / `repeat()` 才以新 `runId` 创建新 run，`repeat()` 遇到 `paused`/`suspended` 先取消。检查点属于其他会话或 run、处于 `waiting`、不可续跑时抛 `RecoveryError`，不发起恢复。attach 收到的 `run_snapshot` 显示 run 停在可续跑的检查点上时，流以关闭事件结束后落到 `disconnected` 而不是 `done`，由显式 `resume` 或 AUTO 恢续推进。
- **恢复策略**：默认 MANUAL。流断开（缺少关闭事件、网络冻结后的关闭、服务重启关闭码 1012）时，MANUAL 停在 `disconnected`，本次执行正常结束不抛异常，由调用方决定 `attach`/`resume`/`retry`。AUTO 按 `recoveryMaxAttempts`（默认 2）做有界对账，每次对账只走下面一条路径：
  1. 存在可用检查点：`requires_user_resume` 的检查点落到 `paused`，否则获取恢复租约后 `resume`。
  2. run 处于等待外部结果：落到 `suspended`，不重启。
  3. 原 run 仍在执行：`attach`。
  4. run 已在服务端完成或取消：分别落到 `done`、`cancelled`。
  5. 确认执行丢失（会话不存在、`run_status` 为失败、检查点过期）且允许重启：以新 `runId` 重新开始。旧会话已不存在时，先经 `GET /api/v1/session_id` 取得平台分配的会话标识，再把会话重新登记到新标识下。
  6. 其余情况：状态未知，退避后重试，次数用尽后本次执行以 `RecoveryError` 结束。执行已丢失但不符合重启条件时同样以 `RecoveryError` 结束，不重新开始。
- **禁止自动重启的条件**：`autoRestartOnExecutionLoss` 为 `false`、没有可重放的输入、本次执行里出现过工具调用、结果曾无法持久化、检查点带有等待中的调用或不确定副作用时，不自动重新开始。授权类错误、协议错误和 400/401/402/403/404/422 直接终止恢复，不重试。
- **退避**：每次对账前先等待一段时间，从 `recoveryMinBackoffMs`（默认 500）起逐次翻倍，上限为 `recoveryMaxBackoffMs`。服务端在 503 重启中或网络冻结事件里给出的 `retry_after` 作为等待时间的下限，同样受上限约束。
- **网络冻结**：收到 `agent_loop_network_freeze_requested` 后，`close { run_finished: true }` 不算完成，按断线处理；用户暂停、挂起和授权错误仍然优先。同一次执行里重复出现的冻结事件只触发一次对账。
- **恢复租约**：同一个 `<sessionId>/<checkpointId>` 在同一进程内只允许一个持有者，租约默认 300000 ms，随流上的事件续期，在进入终态、`paused`、`disconnected` 或失败时释放。租约被占用时 AUTO 退避后重试。
- **建立超时**：`resume`/`attach` 的流在 `resumeEstablishTimeoutMs`（默认 60000，0 表示关闭）内没有收到任何事件时，本次连接以 `RecoveryError` 结束；收到第一个事件后不再检查。
- **恢复时重放的请求内容**：`attach`/`resume` 原样重放本次 run 开始时的 `client_mcp_servers` 与 `available_tools` 快照，不随当前插件变化。`retry`/`repeat`/安全重启沿用快照里的 `client_mcp_servers`，`available_tools` 则按当前插件重新推导（与 Java 的差异见 5.8）。
- **Outbox**：每个工具结果先写入 Outbox 再回报，回报失败或被中断的条目保留，之后以相同内容补传，不重新执行工具。默认上限为 1000 条、单条 1 MiB、总量 16 MiB、累计重试 32 次。未配置 `stateDirectory` 时 Outbox 只在内存中，进程退出后丢失；配置后每个条目保存为 `stateDirectory/report-outbox` 下的独立文件，重启后可继续补传。`stateDirectory` 与自定义 `outbox` 互斥。
- **回报结果分类**：平台以 `tool_call_paused`/`tool_call_cancelled` 拒绝时视为已处理并删除。单次回报内最多重试 3 次；仍未成功的条目保持 `pending`，到期后随下一次 attach 或补传重试。累计失败达到 Outbox 的重试上限，或遇到其他请求缺陷（如 400）时，条目进入 `dead_letter`，不再自动重放。Outbox 已满或条目超限时，该结果只尝试直接回报一次，不保留。
- **检查点结果**：暂停或断线时未获确认的工具结果合并为一条检查点条目，随下一次 `resume` 一起提交；平台接受的标志是恢复流上的第一个事件。条目内容相同则标识相同，重复提交保持幂等。未能持久化时，本次执行不再自动恢复。
- **对账**：`agent.reconcileDeadLetters()` 用平台的工具调用记录（`GET /api/v1/agents/flows/{flowId}/sessions/{sessionId}/messages/{messageId}/tool-calls`）逐条判断死信：平台已持有结果、调用已因暂停作废或已取消的条目被删除；平台状态无法确定的条目保留，不重放。
- **重启后补传**：`agent.flushResumeReports()` 只处理本 Flow 的检查点条目，为每个条目建立会话并调用 `recoverReport(entry)`；已登记会话的条目留给该会话自己处理。
- **工具挂起**：工具结果带 `suspend` 表示平台在等待外部系统的最终结果。`SuspendedToolCallClient` 提供 `submitResults`（`POST /api/v1/run/sessions/{sessionId}/tool-results`）、`listWaiting`、`get` 与 `decide`；`ExternalToolResultClient` 以结果令牌（`X-Taiyi-Result-Token`）或服务账号经 `POST /api/v1/external/agent-loop/tool-results` 回填。结果令牌不写日志、不持久化。
- **新增配置**：`AgentOptions` 增加 `stateDirectory`、`outbox`；`recoveryPolicy`、`recoveryMaxAttempts`、`recoveryMinBackoffMs`、`recoveryMaxBackoffMs`、`autoRestartOnExecutionLoss`、`resumeEstablishTimeoutMs` 自本阶段起生效。

### 4.9 Phase 6 冻结的能力、SKILL、媒体与 MCP 语义

以下语义已随 Phase 6 落地并由测试固定；后续阶段不得静默更改，确需调整时先更新本节并登记变更记录。各能力客户端、`FlowRunClient`、SKILL 类、媒体与交互插件以及 `src/mcp` 下的类均从包根导出。

- **能力客户端**：各客户端以 `RestClient` 构造（如 `new SessionClient(rest)`），因此共用 4.5 的鉴权、超时、取消、登录页防御、结构化 `ApiError` 与单操作最多一次 401 换牌重试。覆盖 `SessionClient`、`SessionGroupClient`、`ModelsClient`、`SkillClient`、`MemoryClient`、`ConfigClient`、`FileClient`、`FlowMetadataClient`、`ScheduleClient`、`CollaborationTaskClient`、`NotificationClient`、`McpServerClient`、`IntentionClient`、`PrincipalClient`、`ClientDirectoryClient`、`QuotaCreditClient`、`AgentAppClient`、`AgentPluginClient` 与 `PlatformProbeClient`；列表类接口使用 `offset`/`limit`，`NotificationClient.recent` 的 `limit` 为 1–100。待办与知会的载荷模型 `TodoCreate`、`NoticeCreate`、`NotificationPolicy` 及其上限常量一并导出。端点路径已对后端 `8006605956` 逐个核对，真实响应字段待联调。
- **FlowRun**：`FlowRunClient` 提供 `run`（同步等待）、`submitAsync`、`poll`、`cancel` 与 `awaitTask`。`submitAsync` 只在平台返回 HTTP 202 且带有 `task_id` 时视为受理成功；传输失败、其他 2xx 或响应无法解析时抛 `SubmissionUnknownError`，此时任务可能已被受理，调用方须先用 `poll` 核对，不得直接重发。非 2xx 仍抛 `ApiError`。`cancel` 要求 HTTP 202。`awaitTask` 按有界的 `overallTimeoutMs` 轮询到终态，超时或调用方取消时尽力取消平台任务，分别抛 `FlowRunTimeoutError`（带 `taskId` 与 `cancellationRequested`）和取消原因；任务本身不会被重新提交。
- **上传**：`FileClient.upload` 与 `uploadMany` 都先校验再上传，任一文件不合格时不发送任何文件。文件必须是非空、非符号链接的普通文件；单次数量与单文件大小受 `UploadLimits`（`onceMaxFileCount`、`maxFileSizeBytes`）约束，扩展名由 `allowedExtensions` 约束，未给出时不限制。上传地址为 `/api/v1/agents/upload/{flowId}`，会话标识放在查询参数 `session_id` 中。
- **SKILL**：`SkillDocumentParser` 解析 `SKILL.md` 的 front matter 与正文，`safeSkillRelativePath` 拒绝越界路径。`SkillProvider` 有三个实现：`FileSystemSkillProvider`、`BundledSkillProvider`（只读取调用方显式给出的目录）与 `PlatformSkillProvider`；`SkillRegistry` 与 `SkillSupplier` 按 `SkillSupplyPolicy` 为每次请求生成 `SkillSupplySnapshot`。`SkillManager(workspaceSkills, userSkills, client?)` 管理本地与平台技能，并提供 `installArchive`；`SkillSynchronizer(client, userSkills, mode, confirmation?)` 按 `SkillSyncMode` 把平台技能包安装到用户技能目录，覆盖前经过 `confirmation`。`SkillTools` 注册 `skill_list`、`skill_fetch`、`skill_create`、`skill_upload` 与 `skill_delete` 五个内置工具，仅在 `AgentOptions` 同时给出 `skillSupplier` 与 `skillManager` 时注册。`AgentOptions.skillSupplier` 为每次新执行的请求供应 `client_skill_packages`；attach/resume 原样重放本次 run 开始时的技能包，不重新供应。技能包上限为 64 个条目、单文件 1,000,000 字节、总量 4,000,000 字节，目录发现的默认上限见 `DEFAULT_SKILL_LIMITS`。
- **媒体**：`MediaUnderstandingPlugin` 注册 `document_unstructured`、`image_understanding`、`audio_understanding`、`video_understanding` 四个工具；文档理解同步等待结果，图片、音频与视频理解异步提交后轮询。文件必须位于会话工作区内，整批文件在上传前完成校验；平台支持的扩展名与各项 Flow 标识取自平台配置。会话选中的模型不支持图片时不传该模型，避免图片被平台静默丢弃。选中的模型被平台拒绝时清除模型后至多重试一次，其他错误不重试；受理结果未知时不重发。执行被取消时返回失败结果并尽力取消平台任务。失败结果标明失败阶段（校验、上传或理解）与已上传的文件，便于调用方判断副作用。四个工具按类型声明 29–59 分钟的执行时限，流空闲看门狗等待工具的时间相应提高到 60 分钟（与 Python 一致）。`enableMediaTools` 缺省跟随 `enableBuiltinTools`。
- **交互插件**：`ask_user`（配置了 `userInteractionHandler` 时注册）把 1–10 个结构化问题和最多 4 张图片交给处理器，`timeout_seconds` 为 1–1800 的整数，缺省 300；执行被取消时返回失败结果。`request_user_action`（`enableRequestUserAction: true` 时注册）在平台声明 `feature_flags.support_suspend` 时挂起执行并等待用户操作，否则返回「不支持」的失败结果；`title` 不超过 40 字，`timeout_seconds` 为 1–86400，缺省 1800。`session_context` 随内置工具注册，返回会话与执行的标识、请求模式、子任务能力、允许的工具名与 Flow 元数据。三者与其他工具经过同一条权限、Hook 与回报链。`agent.supportSuspend()` 读取平台的挂起开关，读取失败按 `false` 处理。
- **MCP 公共部分**：协议版本为 `2025-03-26`。`registerTools` 把服务端的每个工具注册为 `c_{serverName}_{工具名}`，由插件管理器执行，因此 HTTP MCP、stdio MCP、内置工具与自定义工具经过同一条权限、Hook、并发、取消与回报链。`callTool` 接受 `AbortSignal`，注册的处理器把执行上下文的 `signal` 传入；被取消或超时的调用不会由 SDK 重发 `tools/call`。
- **Streamable HTTP MCP**：`StreamableHttpMcpClient(serverUrl, init)` 先完成 `initialize` 与 `notifications/initialized`，之后每个请求都带上服务端颁发的 `Mcp-Session-Id`。请求同时接受 JSON 与 SSE 响应，SSE 响应取 JSON-RPC `id` 与请求一致的帧；202 或空响应体视为通知已被受理。响应体默认最多 1 MiB，超限时中断读取并释放连接。单次请求默认 30 秒超时，超时抛 `MCP HTTP request timed out`，连接失败抛 `MCP HTTP request failed`。`fetch` 与 `logger` 可注入。`close()` 幂等；持有会话时发送 DELETE 结束会话，失败只经 logger 告警。
- **stdio MCP**：`StdioMcpServerConfig.parse` 读取 `stdio://命令 参数…`（按空白切分，不解释引号与转义）或承载 JSON 对象的 `data:` URI，`fromDict` 读取配置对象。`StdioMcpPolicy` 默认拒绝全部命令与显式环境变量，只继承 `HOME`、`LOGNAME`、`PATH`、`SHELL`、`TERM`、`USER` 中已存在的变量；工作目录经解析后必须位于 workspace 内且是目录，符号链接逃逸与不存在的目录都被拒绝。默认上限为 16 个服务、64 个参数、单个参数 16384 字符、单帧 1 MiB、进程寿命 30 分钟，停止等待 2 秒。进程用 `spawn` 启动且不启用系统 shell；stdout 支持换行与 `Content-Length:` 两种分帧。帧超限、非法帧或进程退出都会结束进程并使未决请求失败；单个请求默认 30 秒超时，取消与超时只移除待答请求。`StdioMcpManager` 按配置的哈希复用实例，进程结束后移除实例；`registerTools` 把管理器登记为可关闭插件，关闭插件管理器即结束它持有的进程。配置的字符串与调试输出只包含参数个数与环境变量个数；子进程的 stderr 只排空，不保存、不记录。

本节按 Python SDK 已落地的行为登记，Phase 0 须对后端 `8006605956` 逐条复核并把差异登记到本节。

### 4.10 Phase 7 冻结的协同与 Schedule 语义

以下语义已随 Phase 7 落地并由测试固定；后续阶段不得静默更改，确需调整时先更新本节并登记变更记录。`CollaborationPlugin`、`SchedulePlugin`、`ScheduleRoute`、`ScheduleTools`、`TaskExecutor`、`PlatformTaskReporter`、`AgentSessionTaskHandler`（Phase 7 导出时名为 `ScheduleTaskHandler`）及其常量与类型均从包根导出。线上封套与端点沿用 5.5 的协议核查结论。

- **协同连接是可选项**：`new CollaborationPlugin(baseUrl, init)` 只保存配置，`await start()` 才连接；默认构造的 `TaiyiAgent` 不建立协同 WS。握手不带 register 首帧，收到 `connection.ready` 后连接才可用；握手失败以 `connection.error` 封套返回。心跳间隔 30 秒，入站静默 90 秒视为断连，重连基础延迟 5 秒、上限 60 秒，连接超时 10 秒，派发版本去重表最多保留 4096 项，均可在 `CollaborationInit` 中以毫秒为单位覆盖。`device-type` 取 `node`。
- **事件与处理器**：任务、任务取消、定时任务取消、任务快照、release push、通知、恢复请求、检查点状态与踢出都有各自的订阅方法。任务处理器签名为 `(task, signal)`：`close()` 或断开时不等待仍在运行的任务处理器，取消经 `AbortSignal` 传达。被踢出后由客户端关闭自己的连接，不再重连。重连只恢复连接，不会自行重放任务或启动执行。
- **定时回调插件**：`SchedulePlugin(collaboration)` 的 `schedule`（按周期重复）与 `scheduleOnce`（延迟一次）在协同链路上登记回调，每个回调把自己的结果或错误作为该任务的终态回报；错误文本先脱敏。`cancel` 取消尚未开始的回调并中止正在运行的回调，`close()` 取消全部回调。
- **定时任务工具**：`ScheduleTools` 注册 `schedule_list`、`schedule_create`、`schedule_update`、`schedule_delete`、`schedule_toggle`、`schedule_runs` 六个内置工具，与其他工具经过同一条权限、Hook 与回报链。创建与更新时的客户端类型、客户端与设备标识及通知发起主体取自 `ScheduleRoute`；`ScheduleRoute.worker(clientId, deviceId)` 构造 Worker 场景的路由。失败结果携带脱敏后的错误文本。
- **任务执行器**：`TaskExecutor` 先回报 `running`，回报成功后才调用任务处理器。`running` 回报失败时任务不执行：已请求取消的按取消收尾，否则进入 `REPORT_UNKNOWN`。任务状态为 `queued`、`running`、`paused`、`success`、`failed`、`timeout`、`cancelled` 或 `report_unknown`；终态回报失败一律进入 `REPORT_UNKNOWN`，之后只补传结果，绝不重新执行任务。`flushUnknownReports` 重传这些结果，`reconcile` 按平台快照把状态未知的任务对账为终态。同一任务的重复派发只执行一次，版本号更高的派发重新执行。执行登记表的容量有界（默认 1024），已满时优先淘汰终态记录。取消只对登记表内版本匹配的任务生效；取消请求早于派发到达时暂存，并在派发后生效。忽略取消信号的处理器会被放弃，其迟到的结果不再回报。
- **平台回报**：`PlatformTaskReporter(rest)` 的状态回报走 REST；定时任务（带 `run_record_id` 的派发）的 `running`、`success`、`failed`、`timeout`、`cancelled` 优先走协同 WS 的状态发送器，未接入发送器时改走 `POST /api/v1/agents/client/schedules/runs/{runRecordId}/report`，且 REST 回报同样携带 `duration_ms`。终态与平台已有终态冲突时抛 `ReportConflictError`，不覆盖平台记录。非定时任务的 `cancelled` 不直接改写状态：平台已是 `cancelled` 时直接确认，否则经 REST feedback 提交，再经协同 WS 发送取消状态；两条通道都不可用时抛 `TransportError`，由调用方稍后重试。
- **定时任务处理器**：`AgentSessionTaskHandler` 按 `request_mode` 路由。`agent`、`ask`、`plan` 以对应的请求类型发起对话，`reasoning` 与 `model` 取自派发的 `metadata`，其他取值视为未设置。`command` 把提示词作为 `shell_exec` 调用交给工具调度器，因此命令白名单、危险命令守卫、权限与 Hook 全部生效。`timeout_seconds` 是客户端预算，缺省 300 秒；预算耗尽时只中断本地执行并抛 `TaskTimeoutError`，不调用服务端取消。新会话按「定时任务标题：{名称}」命名，已有会话复用且不再命名，同一会话的定时任务串行执行。结果的 `summary` 取最后一条可见回复，去掉思考内容并截断到 100 字。
- **断连恢复**：对话中途断连且会话处于断开状态时，处理器在剩余预算内按阶梯重试（1、2、5、10、20、30 秒，之后保持 30 秒）。每轮先确认平台上的运行记录：记录已是终态时抛 `TaskDetachedError` 且不回报；被更新的运行取代或定时任务已停用时抛 `TaskCancelledError`。随后发现网络冻结的检查点并通过 `resume(checkpoint)` 续跑，不重新发送提示词。服务端已停止执行时以「连接中断，自动恢复未成功」失败；检查点发现失败只按自己的计数退避，不消耗轮次。恢复不调用服务端取消。

### 4.11 Phase 8 冻结的 Worker 语义

以下语义已随 Phase 8 落地并由测试固定；后续阶段不得静默更改，确需调整时先更新本节并登记变更记录。`DigitalWorker`、`WorkerRuntime`、`WorkerAuth`、`EncryptedFileCredentialStore`、`WorkerIdentity`、`AgentSessionTaskHandler`、`SubtaskOrchestrator`、`TaskResultReconciler`、`WorkerApprovalHook`、`HealthServer`、`WorkerHook` 与 `WorkerEvent` 均从包根导出。

- **生命周期**：`start()` 只能调用一次，顺序为解析协同客户端类型、认证、身份登记与校验、加载平台配额、建立协同连接；连接就绪后依次补传 Outbox、对账死信与状态未知的回报、恢复断线会话，然后才开始接收任务，最后触发 `onReady`。`pause()` / `resume()` 是显式的本地暂停，重连不解除暂停。`close()` 拒绝新任务并等待在途任务，等待超时抛 `RequestTimeoutError`，但不取消平台任务；在途任务被本地脱离，保持平台侧的 RUNNING，不回报终态。`recoveryPolicy` 默认 AUTO。
- **任务路由与默认 Flow**：`remote_task`、`dialogue_subtask`、`todo` 与定时任务交给 `AgentSessionTaskHandler`，配置了自定义 `taskHandler` 时优先使用它。同一 Flow 与会话的任务串行执行。派发缺少 `flow_id` 时使用配置的默认 Flow；默认值 `SERVER_DEFAULT` 表示取 `/api/v1/config` 的 `default_flow_id`；两者都没有时抛 `ConfigurationError`，任务不执行。显式的 `flow_id` 不改写。todo 的 Flow 必须与 Worker 绑定的默认 Flow 一致。
- **认证形态**：`WorkerAuth.apiKey()` 与 `.jwt()` 是静态凭证，401 不换牌也不重试。`WorkerAuth.persistentToken(token, deviceId, store)` 按 salt → 签名 → `access_token` 换牌，换牌地址取 `authBaseUrl`（未设置时用 `baseUrl`）；401 触发一次换牌并重试一次，并发的 401 共享同一次换牌。`withPrincipalCredential()` 叠加 `tyac-` 接入凭证，只经 `X-Taiyi-Principal-Credential` 头发送，不能调用 `/agents/client/principals/*`（todo 派发、知会与通知策略）。persistentToken 属于人类账号，协同握手的客户端类型默认为 `text`，不能自报 `assistant` 或 `agentbot`，该检查在任何网络请求之前完成。因接入凭证失效被踢出时，经 `onError("credential", …)` 提示操作者更换凭证并重启。
- **凭证存储**：persistentToken 的持久凭证只保存在 `EncryptedFileCredentialStore`（AES-256-GCM，32 字节密钥文件，仅所有者可读写），凭证文件与密钥文件必须位于 workspace 之外；令牌不写入 workspace、state 目录、日志或异常。
- **等待、接管与续跑**：工具挂起的会话保持平台侧的 RUNNING，本地等待外部唤醒，不回报终态。重启后收到 RUNNING 快照时，`adoptWaitingTask(task)` 只读查询等待中的工具调用并以 `attachWaiting(runId)` 被动接管，不重放任何内容。平台发来的恢复通知依次回答 `already_running`、`ignored_stale` 或在续跑流的首个事件之后回答 `accepted`；通知早于原流结束时先挂起，待会话冻结后再处理，关闭时丢弃挂起的通知。接管任务的结果经 `TaskExecutor.completeAdopted` 只回报一次，绝不重新执行。
- **审批与观测**：审批默认走平台通道；配置了本地 `approvalHandler` 时必须同时配置 `approvalAudit`，否则 ASK 失败关闭，平台已裁决的调用不再写入本地审计。`WorkerHook` 提供 `onReady`、`onStop`、`onTaskStart`、`onTaskFinish`、`onTaskWaiting`、`onNotification`、`onError`、`onEvent`；回调抛错不影响任务执行，并转为 `onError`。事件只有连接、任务、Outbox、错误四类，只含标识、状态与脱敏后的错误文本；没有配置 Hook 时不产生事件。
- **结果对账**：收到 `task_result` 通知后，`TaskResultReconciler` 只读查询平台上的任务记录：平台与本地终态一致时不动作，不一致时补报一次；查询失败按冷却时间退避。本 Worker 派发的 todo 直接记录平台回传的终态，不再查询。
- **受控子任务**：`run_subtask` 的子任务请求模式只能持平或低于父请求（`ask` < `plan` < `agent`）。能力快照冻结父请求的推理、联网、知识库、技能与工具声明；MCP 服务的连接配置不进入快照，由 `subtaskMcpResolver` 按名称解析，未配置解析器时失败关闭。目标为本 Worker 的子任务在本地执行；其余经平台投递并轮询。创建请求的响应丢失时按幂等键或子会话标识只读对账，找不到对应任务时结果为 `unknown` 且不执行。超时先在平台取消子任务再返回 `timeout`；父请求取消时取消已创建的子任务并抛出取消原因。批量结果按传入顺序的索引聚合。平台配额 `max_parallelism_subtask` 为 0 时不提供该工具。
- **配置与进程入口**：YAML 配置的键接受短横线与下划线两种写法，不认识的键直接报错。密钥字段只写环境变量的名称。扩展按 `路径#导出名` 用 `import()` 加载，类不加参数实例化，相对路径相对于工作目录。CLI `taiyiflow-worker` 的退出码为 0（正常停止）、2（用法、配置或启动失败）或 1（未归类的异常）。健康检查只响应 `GET /health`，默认不开启。

### 4.12 Phase 9 冻结的浏览器语义

以下语义已随 Phase 9 落地并由测试固定；后续阶段不得静默更改，确需调整时先更新本节并登记变更记录。浏览器能力从子路径 `taiyiflow-sdk/browser` 导出，公开 API 不出现任何 `playwright-core` 类型。

- **依赖与入口**：`playwright-core` 是可选同伴依赖，只在第一次使用浏览器工具时动态加载；未安装、未配置浏览器或模式为 `disabled` 时，核心包可正常导入与使用，且不注册任何浏览器工具。`new BrowserRuntime(disabledSettings)` 抛 `RangeError`。`TaiyiAgent` 的 `browser` 选项缺省时不注册；给出后在构造时注册，`agent.browserRuntime` 在已注册时存在。`set_browser_type` 只是固定返回「不支持」的桩，运行时只支持 Chromium。
- **会话与所有权**：工具只对当前 SDK 会话自己创建的标签页操作，会话标识只取自可信的执行上下文，不取工具参数；`tab_id` 指向其他会话的标签页时失败。每个会话一个浏览器上下文，标签页数受 `maxPagesPerSession`（默认 10，上限 50）限制。`headless` 模式启动的本地浏览器由运行时负责关闭；`remote_cdp` 模式只关闭自己创建的上下文，从不关闭远端浏览器。浏览器断开、动作超时或被取消都会使该会话失效，并在该会话下一次被使用时关闭其上下文。`close()` 幂等，会话清理关闭该会话的上下文。同一会话内的动作串行执行。
- **网络策略**：`BrowserNetworkPolicy` 只放行 `about:blank` 与不带 userinfo 的 HTTP(S) 地址；在 `allowedHosts` 内的主机跳过地址检查（精确匹配，不做后缀匹配）。其余主机的每一个解析结果都必须是公网地址，或落在 `allowedCidrs` 内，否则拒绝；解析失败、结果为空或无法解析同样拒绝。每个经路由的请求都会再校验一次，被拒绝的请求以 `blockedbyclient` 中止，导航完成后页面地址再校验一次。拒绝原因不回显地址。IPv6 字面量主机不经 IDNA 转换。
- **截图与脚本**：`screenshot` 不接受自定义路径，只写入会话 workspace 下的 `.snz1dp/browser/<uuid>.png`（独占创建，并校验真实路径仍在 workspace 内），大小与像素数受限。`execute_js` 由独立开关 `executeJsEnabled` 控制，默认关闭，结果长度有上限。两者都经过与其他工具相同的权限、Hook、并发、取消与回报链。
- **登录页探测**：`isLoginGate` 只根据地址判断，不读取 DOM。显式配置的 `loginPathPatterns` 优先并关闭回退规则；否则先匹配 `ssoLoginUrl` 的同源与规范化路径，再按路径片段 `/login`、`/signin`、`/logout` 回退。带 `ticket` 参数的 SSO 跳转不算登录页。`navigate`、`tabs_create` 与 `click` 命中时在序列化结果之后追加 `LOGIN_GATE_HINT`，提示调用 `request_user_action` 并禁止代填账号；探测关闭或探测失败时结果不变，`tabs_context` 不探测。`ssoLoginUrl` 未配置时从 `/api/v1/config` 的 `xeai_sso_login_url` 读取一次，读取失败后 30 秒内不重试；相对地址相对于平台 `baseUrl` 解析。
- **配置与凭证**：`BrowserSettings` 在构造时校验并归一化配置：时长与上限超出支持范围、非法 CIDR、含换行的请求头名或值、带 userinfo 或非 HTTP(S)/WS(S) 的远端端点都抛 `ConfigurationError`；远端端点与请求头只能在 `remote_cdp` 模式下给出。`remoteEndpoint` 与 `remoteHeaders` 不参与序列化与检查输出，`redactedRemoteHost()` 只返回协议、主机与端口，连接失败的错误信息不含端点路径、查询串或请求头的值。连接失败后 30 秒内不重试。Worker 的 `tools.browser` 段只写环境变量名称，端点与 `Authorization` 的值在构建 Worker 时才从环境变量读取，缺失或为空时报错。

### 4.13 Phase 10 冻结的可观测性语义

以下各项由测试固定。

- **接口边界**：核心代码只依赖 `Telemetry` 接口（`startSpan`、`recordDuration`、`addCount`、`observeGauge`），不导入任何遥测 SDK；`taiyiflow-sdk/otel` 是唯一接触 OpenTelemetry 的位置，缺少 `@opentelemetry/api` 时只有该子路径导入失败，核心包不受影响。
- **Span**：`session.chat`（`session_id`、`run_id`、`execution_mode`、结束时补 `session.state`）、`tool.execute`（`tool.name`、`session_id`、`run_id`、`tool.success`、挂起时 `tool.suspended`）、`ws.connect`（`flow_id`）、`mcp.call`（`mcp.method`、`mcp.transport`、`mcp.tool`）、`worker.task`（`task_id`、`task_kind`、`task.state`）。Span 互不为父子，均为独立 Span，且只结束一次。
- **指标**：`chat_duration` 与 `tool_duration` 以毫秒记录；`ws_reconnect_count` 在每次自动恢复尝试时加一；`outbox_depth` 在创建 Agent 时注册为可观测仪表，读取 Outbox 中的条目数。
- **失败与取消**：执行失败时 Span 以错误结束（`error.type` 与脱敏后的 `exception` 事件，状态为 ERROR）；用户取消记录为 `cancelled` 属性，不视为错误。
- **属性范围**：属性只携带标识符与状态，不携带令牌、凭证头、消息正文或工具结果。
- **日志**：库代码不调用 `console`；`withLogContext` 返回的 logger 为每条日志附带绑定的字段，单次调用的字段优先。

### 5.1 对话与 REST

- WS：`/api/v1/run/{flow_id_or_name}/websocket`，路径段接受 Flow ID 或名称，必须正确编码。握手鉴权只读取请求头，后端不消费 `__TOKEN__` query；经融合网关时使用 `Authorization: Bearer`，直连后端时使用 `Authorization: Bearer tyac-…` 或 `X-Taiyi-Principal-Credential` 头。
- 建连后 10 秒内发送首帧；首帧覆盖 `ChatRequest` 的全部线上字段。首帧之后服务端不再读取对话 WS，工具结果禁止经 WS 回传。
- SSE：`POST /api/v1/run/{flow_id_or_name}/stream`，支持 `event:`、多行 `data:`、封套 JSON、EOF 与错误响应，读取 `X-TaiyiFlow-Session-id`。
- `/api/v1/config` 的 `stream_protocol` 决定 AUTO 协议；显式配置优先，WS 连接失败按配置回退 SSE，不得在活跃执行中盲目切换并重复产生副作用。
- 事件常量完整覆盖 `message`、`heartbeat`、`error`、`close`、`custom`、`bytes`、`tool_call`、`file_written`、`client_tool`、`mcp_tool`、`built_in`。
- 工具结果只走 `POST /api/v1/agents/client/call/result`。
- REST 覆盖会话、技能、记忆、配置、文件上传下载、MCP server、协同任务、定时任务、主体待办/知会与执行控制；统一处理 Bearer、动态 access token、credential headers、超时、空响应和结构化错误。
- 登录页防御：2xx 非 JSON（含标量 JSON）与指向登录路径的重定向按凭证失效处理并触发一次换牌；其他 3xx 保持原状态码。
- 授权（license）到期、未生效与终端超限的拒绝识别为授权类异常或 `ApiError(403)`，不触发重试、换牌或恢复。

### 5.2 会话与 Hook

- 一个 `TaiyiAgent` 绑定一个 flow；会话拥有独立 `session_id`、连接、事件缓冲、RunContext、审批与取消状态。
- 事件缓冲有界并提供背压；慢消费者、Hook 异常、取消和 agent 关闭均不得造成无界内存增长或孤儿任务。
- 工具调用顺序固定为：`PermissionHook → before → takeover 或内置插件 → after → REST 回报`。
- `takeover` 返回结果才接管；`before` 可修改或拒绝调用；`after` 可观察或修改结果。
- 不挂 Hook 时仍可消费事件并执行默认工具链。
- `ASK` 形成会话级等待；批准后才执行，拒绝或超时形成失败结果并回报；未知或重复回执返回 `false`。超时支持 0（永不超时）或 10–6000 秒。

### 5.3 执行控制、恢复与挂起

- `pause`/`cancel` 调用服务端控制接口；`interrupt` 只做本地取消。
- `attach` 重接活跃 run；`resume` 发现并恢复可续跑检查点，均不得主动创建新执行。
- `retry` 和 `repeat` 明确创建新 run。
- 默认恢复策略为 MANUAL；AUTO 按有界指数退避执行对账，顺序为 attach、checkpoint resume、确认执行丢失后的安全 start。
- 存在 waiting/pending/uncertain 工具副作用、平台不可达或状态不明时禁止自动 start。
- 未确认工具结果只进入专用瞬态 Outbox；补传不重新执行工具。Outbox 有条目、单条字节、总字节和重试上限，损坏记录隔离并告警。
- 工具挂起（SUSPEND）：挂起回报与 ack、检查点终态三态（`tool_suspend`→SUSPENDED、`user`→PAUSED、`network`→断线恢复）、`run_snapshot` 快照恢复语义、回填/查询/投票 REST 客户端与外部系统回填入口。
- 服务端优雅停机：识别网络冻结事件，冻结后的 `close { run_finished: true }` 不判成功；关闭码 1012。

### 5.4 插件、MCP 与进程

- 对齐 File、Search、Shell 的工具名称、参数和结果结构；路径穿越、符号链接逃逸、绝对路径、命令白名单和输出上限必须有测试。
- Shell 不经过系统 shell 解释整条命令；工作目录不等于操作系统沙盒，文档必须明确部署者仍需最小权限隔离。
- `READONLY` 为只读白名单制，名单外 fail-closed；`AUTO` 高危守卫覆盖间接执行载荷（`find -exec`/`-delete`、`git -c`/`--config-env` 配置注入矩阵）。
- 后台进程使用 SDK 私有句柄，支持 list/output/stop/cleanup、stdout/stderr 独立 offset、有界尾部缓冲和进程树清理；不得把句柄当作平台 taskId 或信任旧 PID。
- 会话取消与 agent/worker 关闭清理后台进程；pause/resume 不终止进程。
- Streamable HTTP MCP 与 stdio MCP 共用权限、Hook、并发、取消和结果回报链。
- stdio 配置解析不经过 shell，不解释引号/转义；命令与环境变量默认全拒绝，cwd 必须位于 workspace，限制 server 数、参数、帧、输出和进程寿命，敏感 env 不持久化、不记录日志。

### 5.5 协同与 DigitalWorker

- 协同 WS 默认关闭；启用后连接 `/api/v1/agents/client/websocket`。服务端先 accept，握手校验失败时以 `connection.error` 封套返回后关闭。握手参数可经请求头或 query 传递：`client-id` 与 `device-id` 至少提供一个，`connection-role` 默认 `collaboration_worker`（`primary_cli` 必须提供 `instance-id`），`session-id` 缺省由服务端生成，`device-type` 默认 `web`。
- 协同封套为 `{type,event,payload}`，可附加顶层 metadata 字段；`type` 取 `collaboration` 或 `primary_cli`。客户端上报的 `task.ack`、`task.status`、`task.result`、`task.error` 必须带 `task_id`，否则按 invalid envelope 拒绝。握手无 register 首帧，等待 `connection.ready`。
- 实现心跳、入站静默检测、有界重连、任务下发/取消/快照、release push、session update 和踢出处理。
- Worker 默认把 remote/dialogue/schedule/todo 任务路由到 flow 会话，自定义 task handler 优先；同 flow + session 串行执行。
- Worker 身份、角色、能力与认证主体绑定由使用方 SPI 校验或登记，SDK 不绕过第三方身份治理。
- 任务先成功回报 running 才执行；终态回报失败进入 `REPORT_UNKNOWN`，不得通过重跑任务修复。
- 重连只自动执行平台明确为 pending 且未取消的任务；dispatched/acknowledged/running 只对账，不重放。
- 任务执行中会话断连保持 RUNNING，等待重连续跑，不误报失败。
- 审批默认平台通道；本地回调必须带平台审计。未配置必要审批适配器时写工具失败关闭。
- 持久令牌只放独立加密凭证存储；workspace、普通 state 目录、日志和异常不得保存长期凭证。
- 同一 workerId 仅单实例运行；SDK 不引入主备、选举或 fencing。
- 受控子任务保持 request mode 只能持平或降级、能力快照冻结、MCP 敏感配置不入快照、批量结果按索引聚合、创建响应丢失先查询再决定是否重试。

### 5.6 Phase 0 核查差异登记

以下为 2026-12-12 对照后端 `8006605956` 的核查结论，与 Python 清单不一致之处已同步更正到 5.1 与 5.5。

| 项                   | 核查结论                                                                                                                                                             | 处理                                                                                                      |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| 对话路由路径参数     | WS、SSE、非流式与 metadata 路由的路径参数均为 `flow_id_or_name`，接受 Flow ID 或名称                                                                                 | 已更正 5.1；SDK 按路径段编码后原样传递，不解析名称                                                        |
| 对话 WS 握手鉴权     | 只读取请求头，后端没有 `__TOKEN__` query 的消费方                                                                                                                    | 已更正 5.1                                                                                                |
| 首帧 `client_type`   | 仅接受 `web`、`device`、`cli`、`desktop`，其他取值被拒绝                                                                                                             | 已定稿：`ClientType` 仅取这四个值（Phase 1 的 `ChatRequest` 已按此校验）                                  |
| 对话 WS 关闭码       | `4000`、`4001`、`4002`、`4003`、`4004`、`4009`、`4029`（session_concurrency_exceeded）与 `1012`；Python `CloseCode` 缺 `4029`                                        | Node 关闭码模型补齐 `4029`                                                                                |
| 流式事件名           | 未定位到集中的事件名常量；`tool_type` 枚举含 `client_tool`、`mcp_tool`、`built_in`                                                                                   | 以契约 fixtures 为准，由 `EventType` 的 11 类事件定稿；WS 与 SSE 解析器统一经 `StreamEvent.fromWire` 校验 |
| 协同 WS 握手与封套   | 见 5.5                                                                                                                                                               | 已补充到 5.5                                                                                              |
| 协同接入凭证         | `X-Taiyi-Principal-Credential`（网关透传）或直连 `Authorization: Bearer tyac-…`；可用于白名单前缀内的 REST，`/run/tool-calls/` 一律拒绝                              | Phase 8 按 REST 白名单设计；工具回填不得使用接入凭证                                                      |
| 协同 REST            | 没有单条调度运行记录的查询路由；主体路由为列表、`/todos`、`/notices`、`/{id}/notification-policy`（GET、PUT）、`/{id}/credential`（GET、POST）与 `/credential/reset` | 与 Python 一致                                                                                            |
| 通知列表             | `/client/notifications/recent` 使用 `limit`（1–100，默认 100）、`offset` 与 `tab`，无游标分页                                                                        | Phase 6 按 `limit`/`offset` 实现                                                                          |
| persistentToken 换牌 | `/xeai/sso/salt` 与 `/xeai/sso` 由慧码至一统一身份认证服务提供，不在 TaiyiFlow 后端仓库内，后端代码无法核查                                                          | Phase 8 按 Python 的 salt → 签名 → `access_token` 流程实现，联调时验证                                    |

### 5.7 Phase 4 刻意偏差登记

以下为 2026-12-12 移植 Phase 4 时相对 Python SDK 的刻意偏差，均由测试固定。

| 项                         | Python 行为                        | Node 行为                                                                            | 原因                                                             |
| -------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| 自定义工具声明             | `register_tool` 可只传名称与处理器 | `registerTool(name, handler, { definition })` 传入 `definition` 后才向平台声明该工具 | 与「没有定义的工具不声明」保持一致，避免模型调用无 schema 的工具 |
| 能力快照                   | 仅用于过滤                         | 快照里没有的工具既不声明也不可执行                                                   | 平台只分发已声明的工具，提前失败可避免无效回报                   |
| 工具供应开关               | 直接读取 Flow 元数据               | 经 `GET /api/v1/run/{flowId}/metadata` 判断，结果缓存                                | 后端以此端点决定是否接受客户端工具                               |
| Big5 解码                  | Python 内置 `big5` 编解码表        | 内置与 Python 一致的生成表（`big5-table.ts`）                                        | Node 自带的 Big5 表更大，会把 GBK 文本误解码为 Big5              |
| `search_files` 的 `engine` | `"python"`                         | `"node"`                                                                             | 该字段标识执行引擎，Java SDK 同样取 `"java"`                     |
| 工作区审计测试             | 按真实时间断言扫描耗时             | 时间轴按 1/10 缩放后断言                                                             | CI 机器的文件系统耗时波动大，缩放后断言的仍是同一降级语义        |
| 持久化 Outbox 与检查点     | 随工具调度实现                     | 放到 Phase 5                                                                         | 本阶段的回报重试在内存中完成，持久化补传依赖 Phase 5 的恢复流程  |

### 5.8 Phase 5 相对 Java 的偏差登记

以下两项 Node 沿用 Python SDK 的行为，与 Java SDK 不同，均由测试固定。

| 项                                 | Java 行为                                        | Node 行为（与 Python 一致）                                                                                  | 原因                                             |
| ---------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------ |
| 新 run 的 `available_tools`        | `startFromTemplate` 重放快照里的 `c_local_` 名称 | `retry`/`repeat`/执行丢失后的重启只重放 `client_mcp_servers`，`available_tools` 按当前插件重新推导为定义对象 | 新 run 的工具目录反映当前已注册的插件            |
| attach/resume 的 `available_tools` | 重放快照里的 `c_local_` 名称                     | 原样重放本次 run 开始时的快照，其中本地工具是定义对象                                                        | 恢复时的工具绑定以 `client_mcp_servers` 快照为准 |

两项差异不影响恢复：后端在 `available_tools` 里只识别工具名称，定义对象会被忽略，本地工具的绑定来自同一请求里的 `client_mcp_servers`。真实平台上的 resume 请求以联调结果为准。

Phase 5 相对 Python SDK 没有引入新的刻意偏差。

### 5.9 Phase 6 相对 Python 的偏差登记

以下各项由测试固定。

| 项                     | Python 行为                                                                             | Node 行为                                                                                                             | 原因                                                                  |
| ---------------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| MCP 调用的取消         | `call_tool` 不接收取消信号                                                              | `callTool(toolName, args, { signal })`；注册的工具把执行上下文的 `signal` 传给 MCP 调用，取消后以中止原因拒绝且不重发 | 与 4.4 的 `AbortSignal` 取消约定一致                                  |
| MCP 客户端标识         | `clientInfo.name` 为 `taiyiflow-pythonsdk`                                              | 为 `taiyiflow-sdk`                                                                                                    | 与包名一致                                                            |
| stdio 的时长与 stderr  | 以秒计（`request_timeout`、`max_lifetime`、`stop_timeout`）；保留 64 KiB 的 stderr 尾部 | 以毫秒计并以 `Ms` 结尾；只排空 stderr，不保存                                                                         | 时长与 4.4 的约定一致；未被使用的尾部只会无谓缓存可能含敏感信息的内容 |
| SKILL 的解析与打包依赖 | 使用 Python 自身的 YAML 与 zip 实现                                                     | 新增运行时依赖 `yaml`、`adm-zip`（开发依赖 `@types/adm-zip`）                                                         | Node 不重复实现 YAML 解析与 zip 读写                                  |
| 内置技能目录           | `BundledSkillProvider` 自带默认目录                                                     | 只读取调用方显式给出的目录，不做隐式发现                                                                              | 内置技能随应用分发，由应用决定位置                                    |
| 技能安装报告           | `install_source`、`client_platform` 取 Python SDK 的标识                                | 取 `"node-sdk"`、`"node"`                                                                                             | 平台按来源区分安装渠道                                                |
| 服务通道地址           | `resolve_service_base_url` 已接入 Agent 配置                                            | `resolveServiceBaseUrl` 已导出，尚未接入 `AgentOptions`；Worker 配置拒绝 `service_base_url`                           | 基线 Python SDK 内也没有调用方；工具结果统一经 `base_url` 回报        |

### 5.10 Phase 7 相对 Python 的偏差登记

以下各项由测试固定。

| 项                      | Python 行为                                                                       | Node 行为                                                                                                                                                                | 原因                                                    |
| ----------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| 时长的单位与命名        | 以秒计（如 `heartbeat_interval`、`reconnect_delay`、`_SCHEDULE_RECOVERY_DELAYS`） | 以毫秒计并以 `Ms` 结尾（`heartbeatIntervalMs`、`inboundSilenceTimeoutMs`、`reconnectDelayMs`、`maxReconnectDelayMs`、`connectTimeoutMs`、`SCHEDULE_RECOVERY_DELAYS_MS`） | 与 4.4 的时长约定一致                                   |
| 协同连接的构造          | 位置参数与关键字参数混用                                                          | `new CollaborationPlugin(baseUrl, init)`，配置集中在 `CollaborationInit`                                                                                                 | 与 `new TaiyiAgent(options)` 的写法一致                 |
| 设备类型                | `device-type` 取 Python SDK 的标识                                                | 取 `node`                                                                                                                                                                | 平台按客户端类型区分来源                                |
| 任务处理器的签名        | 只接收 `task`                                                                     | `(task, signal)`；`close()` 不等待仍在运行的处理器                                                                                                                       | 取消经 `AbortSignal` 传达，关闭不因未结束的处理器而挂起 |
| 被踢出后的处理          | 等待服务端关闭连接                                                                | 客户端主动关闭自己的连接，不再重连                                                                                                                                       | 避免依赖对端关闭，便于幂等释放                          |
| 重连延迟与错误摘要      | `reconnect_delay(attempt)` 返回秒；错误摘要取 Python 异常类名                     | `reconnectDelay(attempt)` 返回毫秒；`connectionErrorSummary` 取 JavaScript 的错误类名                                                                                    | 单位一致；异常体系不同                                  |
| 定时回调的错误          | 原样回报                                                                          | 回报 `redact(error.message)`                                                                                                                                             | 与 4.4 的脱敏要求一致                                   |
| Schedule 工具的组织     | 模块级函数与单独的路由参数                                                        | `ScheduleTools(rest, route?)` 的实例方法与 `static register`；`ScheduleRoute` 由初始化对象构造，另有 `static worker`                                                     | 与其他内置插件的注册方式一致                            |
| Schedule 工具的失败结果 | 缺少 `flow_id` 时抛出异常；空对象响应被视为无结果                                 | `list` 返回失败结果；toggle 把空对象 `{}` 视为无结果；超时参数的数字字符串按正则识别；错误文本为 `redact(error.message)`                                                 | 工具失败以结果表达，不中断对话                          |
| 任务取消的机制          | 取消 asyncio 任务                                                                 | 每次执行一个 `AbortController`；处理器签名为 `execute(task, progress, signal)`；忽略信号的处理器被放弃，其迟到的拒绝被吞掉                                               | Node 没有可取消的任务对象                               |
| `attach()`              | `TaskExecutor.attach(task, handler, ...)` 接管已开始的任务                        | 无 `attach()`；`completeAdopted(task, result, error?)` 只补写已有执行的结果。重启后的接管由 `AgentSessionTaskHandler.adoptWaitingTask` 被动完成，见 4.11                 | 接管语义已随 Phase 8 定稿：不重放，只续跑或补写结果     |
| 无等待执行              | `execute_detached(task, ...)`                                                     | `run(task)`，返回 `{ task_id, status, result, error }` 且不抛出                                                                                                          | 与 `TaskExecutor.run` 的命名一致                        |
| 任务状态异常            | `status_code`                                                                     | `ApiError.status`                                                                                                                                                        | 与 4.3 的异常层级一致                                   |
| 回报时的认证重试        | `WorkerAuth.execute_with_retry` 包裹状态回报                                      | 回报器使用 Worker 的 `RestClient`，401 时触发一次 `WorkerAuth` 换牌并重试，不按阶段包裹回报方法                                                                          | 换牌对全部 REST 调用一致生效，无需逐个包裹              |
| 取消状态的 REST 提交    | 经身份封装器提交 feedback                                                         | `setCancelledFeedbackIdentity(clientId, deviceId)` 设置标识后提交；Worker 默认改经协同 WS 发送取消状态                                                                   | 取消确认走协同链路，REST 仅作后备                       |
| REST 定时任务回报       | REST 回报不带 `duration_ms`                                                       | REST 回报与 WS 回报一样携带 `duration_ms`                                                                                                                                | 后端对两种回报按同一口径保存时长                        |
| 处理器的范围            | `AgentSessionTaskHandler` 同时处理定时任务、普通任务路由、接管与恢复请求          | 同为 `AgentSessionTaskHandler`（Phase 7 临时名为 `ScheduleTaskHandler`），普通任务路由、接管与恢复请求随 Phase 8 补齐                                                    | 范围分阶段交付，行为与 Python 一致                      |
| 处理器依赖的 Agent 类型 | 依赖 `TaiyiAgent` 具体类                                                          | 依赖结构化的 `ScheduleAgent` 接口，`TaiyiAgent` 满足该接口                                                                                                               | 便于离线测试，不改变公开行为                            |
| 会话命名                | 直接调用会话客户端                                                                | 新增 `TaiyiAgent.renameSession(sessionId, sessionName)`                                                                                                                  | 处理器只依赖 Agent 的公开接口                           |
| command 模式的取消      | 处理器内部自行取消                                                                | 取消信号同时放入工具执行上下文与调度选项                                                                                                                                 | 与 4.7 的取消链一致                                     |
| 恢复阶梯的调整          | 测试通过替换模块常量缩短阶梯                                                      | 处理器初始化项 `recoveryDelaysMs`                                                                                                                                        | 模块常量在 Node 中不可替换                              |
| 结果中的 `run_id`       | 可能为空                                                                          | 取不到时为空字符串 `""`                                                                                                                                                  | 结果是 JSON 对象，字段保持字符串                        |
| 通知补投的过滤条件      | `unread_only` 与 `unacked_only` 同时为真                                          | 相同；`unread_only` 保留以兼容不支持 `unacked_only` 的后端                                                                                                               | 回执与已读是后端的两个独立状态                          |
| 执行器的私有上限        | 可通过替换私有属性调整                                                            | 不开放调整；构造项只有 `registryCapacity` 与 `logger`                                                                                                                    | 私有实现不承诺兼容                                      |

Phase 6 相对 Java SDK 没有引入新的偏差。

### 5.11 Phase 8 相对 Python 的偏差登记

以下各项由测试固定。

| 项                                   | Python 行为                  | Node 行为                                                                                                                     | 原因                                                   |
| ------------------------------------ | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| 时长与初始化项的命名                 | 以秒计，初始化项为下划线命名 | 以毫秒计并以 `Ms` 结尾（如 `timeoutMs`、`pollIntervalMs`、`drainTimeoutMs`）；YAML 中可用毫秒数或 ISO-8601 时长（如 `PT30S`） | 与 4.4 的时长约定一致                                  |
| 日志                                 | 模块级 `logging`             | 可注入的 `Logger`，库代码不调用 `console`，默认不输出                                                                         | 输出由调用方控制                                       |
| 健康检查                             | `http.server`                | `HealthServer(status, port = 0, { host, logger })`；请求头超限时返回 431 或直接断开                                           | Node 的 HTTP 解析器有自己的头部上限                    |
| 认证换牌的传输                       | `httpx` 客户端               | 经可注入的 `fetch` 发起 salt 与换牌请求                                                                                       | 与 4.5 的传输注入方式一致                              |
| 凭证模型                             | 明文数据类                   | `PersistentCredentials` 的令牌字段已脱敏，密文用 `node:crypto` 的 AES-256-GCM 写入                                            | 不依赖第三方加密库                                     |
| `WorkerAuth.withPrincipalCredential` | 返回新的认证对象             | 返回自身（`this`）                                                                                                            | 链式配置                                               |
| 协同连接的创建                       | 必须由调用方传入             | 未传入时 `DigitalWorker` 自行创建 `CollaborationPlugin`                                                                       | 减少最小示例的样板代码                                 |
| 默认恢复策略                         | MANUAL                       | AUTO                                                                                                                          | 常驻 Worker 需要在重启后自行对账                       |
| 排队中取消的任务                     | 保持取消状态                 | 状态为 `CANCELLED` 并正常结束，不抛出异常                                                                                     | 取消不是错误                                           |
| 扩展的引用方式                       | `module:attr`                | `路径#导出名`；类不加参数实例化                                                                                               | 与 ESM 的 `import()` 一致                              |
| 不支持的配置项                       | 忽略或留待后续               | `service_base_url`、`request.instruction-directories` 与 `request.client-type` 直接报错（`tools.browser` 已随 Phase 9 支持）  | 不对未实现的配置静默通过                               |
| `BundledSkillProvider`               | 自带默认目录                 | 只读取显式给出的目录                                                                                                          | 与 5.9 一致                                            |
| CLI 的退出码                         | 多种                         | 0（正常停止）、2（用法、配置或启动失败）或 1（未归类的异常）                                                                  | 便于编排层判断                                         |
| 日志上下文                           | 任意字段                     | 只输出白名单内的上下文字段                                                                                                    | 防止令牌进入日志                                       |
| 子任务调度器的取消                   | `AbortSignal` 中断调度器     | 调度器不被中断，改为调用取消回调；父请求取消时抛出取消原因                                                                    | 工具链把中止转为失败结果，调度器需先取消平台上的子任务 |
| 子任务的本地执行结果                 | 处理器返回字典               | 由 `TaskRunResult` 映射为不含 `undefined` 字段的普通对象                                                                      | JSON 中不能出现 `undefined`                            |
| 工具参数名                           | 线上字段名                   | 保持线上字段名（`timeout_seconds`、`wait_for_completion`）                                                                    | 工具参数由模型按平台约定填写                           |

### 5.12 Phase 9 相对 Python 的偏差登记

以下各项由测试固定。

| 项                         | Python 行为                                         | Node 行为                                                                                                                       | 原因                                                       |
| -------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| 时长与配置项的命名         | 以秒计，初始化项为下划线命名                        | 以毫秒计并以 `Ms` 结尾（`actionTimeoutMs`、`maxScreenshotBytes` 等）；Worker YAML 中可用毫秒数或 ISO-8601 时长（如 `PT15S`）    | 与 4.4 的时长约定一致                                      |
| `tabs_context` 的 `mode`   | 枚举名（`HEADLESS`）                                | 枚举值（`headless`）                                                                                                            | 与 `BrowserMode` 的线上写法一致                            |
| 非公网地址范围             | 由 `ipaddress` 判定私网，后续新增的特殊网段自动生效 | 自行维护 IPv4 与 IPv6 的特殊网段表，范围比 `ipaddress.is_private` 更宽（含 `100.64.0.0/10`、`192.0.0.0/24`、`64:ff9b::/96` 等） | Node 没有等价的内建判定；Python 日后新增的网段不会自动跟进 |
| `playwright-core` 的加载   | 直接导入                                            | 通过变量说明符动态 `import()`，不进入静态解析                                                                                   | 未安装可选依赖时核心包仍可编译与导入                       |
| 驱动的注入                 | 直接替换内部的 playwright 对象                      | 公开的注入点只有 `BrowserDriver`（`new BrowserRuntime(settings, rest, { driver })`），测试用内存桩替代，不启动进程              | 公开 API 不暴露 `playwright-core` 类型                     |
| 被放弃的操作               | 停止 playwright 实例                                | 无法中止已交给驱动的操作，只使该会话失效并在下次使用时关闭其上下文                                                              | Node 无法从外部终止进行中的驱动调用                        |
| `wait_for` 的参数校验时机  | 打开浏览器之后                                      | 在任何 `await` 之前完成                                                                                                         | 无效参数不应产生副作用                                     |
| `execute_js` 关闭时的提示  | 提及 `execute_js_enabled`                           | 提及 `executeJsEnabled=true`                                                                                                    | 与公开配置项的命名一致                                     |
| `set_browser_type` 的提示  | 提及 Python SDK                                     | 提及 Node SDK 只支持 Chromium                                                                                                   | 文案与实现一致                                             |
| 远端端点与请求头的隐藏方式 | dataclass 的 `repr=False`                           | 属性不可枚举，不参与 `JSON.stringify` 与检查输出                                                                                | Node 没有可定制的 `repr`                                   |
| 真实浏览器行为             | 集成测试覆盖                                        | 仅用内存桩验证协议与安全语义，未安装 `playwright-core`，也未启动真实 Chromium                                                   | 真实浏览器与 CDP 连接由使用方联调（见 8.3 的 #11）         |

状态取值：待实施 / 进行中 / 待联调 / 已完成。「离线完成」与「待联调」同义（离线退出条件已满足，真实平台验收项待使用方执行）。只有代码、测试和文档均达到退出条件才可标记已完成。

### 5.13 Phase 10 相对 Python 的偏差登记

以下各项由测试固定。

| 项                     | Python 行为                                                 | Node 行为                                                                                                                |
| ---------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| 遥测的接入方式         | `setup()` 对现有 `TaiyiAgent` 与 `DigitalWorker` 实例打补丁 | 通过构造选项 `telemetry` 注入，实例创建后不可更换；MCP 调用经 `registerTools` 的 `telemetry` 选项启用                    |
| 遥测依赖的提供方式     | 可选额外依赖 `taiyiflow-sdk[otel]`                          | 可选子路径 `taiyiflow-sdk/otel` 与可选同伴依赖 `@opentelemetry/api`（`^1.3.0`），核心包不加载它                          |
| 仪表名称               | `taiyiagent`                                                | `taiyiflow-sdk`                                                                                                          |
| 结构化日志的接入方式   | `setup_json_logging()` 接管 `taiyiagent` 日志命名空间       | logger 始终由调用方注入；`withLogContext` 绑定字段，`createJsonLogger` 输出 JSON 行并为异常增加脱敏后的 `exception` 字段 |
| 长期运行测试的内存信号 | `tracemalloc` 峰值                                          | Node 没有等价接口，改用 `process.getActiveResourcesInfo()` 的活动句柄数量作为泄漏信号                                    |
| 事件吞吐基准           | 以 1000 事件/秒为目标速率                                   | 固定 1 ms 间隔产生事件，延迟按事件产生到被消费计算                                                                       |
| 工具调度基准           | 只计量进程内的调度链                                        | 包含一次回环 HTTP 回报；run_id 与 call_id 唯一，假流在结果回报后才关闭，与平台行为一致                                   |
| 会话并发基准           | 无需覆盖上限                                                | 显式设置 `maxSessions`；工具调度基准显式设置 `maxSessionConcurrency`，否则受平台默认并发上限约束                         |
| 覆盖率门槛             | 以 Python 覆盖率工具配置                                    | 语句 88%、分支 82%、函数 90%、行 88%                                                                                     |
| API 参考的维护         | 手工撰写                                                    | 由 `dist` 的类型声明生成，CI 校验与代码一致                                                                              |

### Phase 0 — 协议核查与工程骨架

- 状态：已完成（离线）。
- 已按第 5 节清单对后端 `8006605956` 复核路由、请求与响应 schema、关闭码与协同封套，差异与处理登记在 5.6。
- 已建立 `package.json`、`tsconfig.json`、子路径导出、Vitest、ESLint、Prettier 配置与 CI 骨架；`npm run check` 为完整质量门禁。
- 已从 Python 仓复制契约 fixtures（`chat_request_full.json`、`stream_events/*.json` 等）到 `tests/fixtures`，作为跨 SDK 共用的协议样本；仓库内保存副本，不在测试运行时读取兄弟仓库。`tests/contract/fixtures.test.ts` 校验样本结构。
- 已准备集成测试的环境变量约定与默认跳过规则（`npm run test:integration`）。
- 退出条件：空包可安装、类型检查与测试命令可执行；空实现不伪装成功；协议差异已记录并消除歧义。

### Phase 1 — 模型、异常、配置与 Hook 契约

- 状态：已完成（离线）；依赖 Phase 0。
- 已实现（`src/models`、`src/errors.ts`、`src/hooks.ts`、`src/agent.ts` 的配置部分，均从包根导出）：
  - `ChatRequest`（出站严格，含 `REQUEST_OPTION_FIELDS`、`copyRequestOptions`）、`StreamEvent`、`ToolCall`、`ToolResult`、`ToolSuspendAck`、`SuspendedToolResultItem`、`ApprovalTally`、`WaitingToolCall`、`ToolDecisionResult`、`AgentLoopControlResult`、`ResumableCheckpoint`、`RunContext`。
  - 常量：`EventType`（11 类）、`CloseCode`、`StreamProtocol`、`RecoveryPolicy`、`SessionState`、`ClientType`、`RequestType`、`ExecutionMode`。
  - `ServiceConfig`（`/api/v1/config` 读取）、`ImageGeneration`、`resolveRequestDefaults` / `applyRequestDefaults`。
  - 异常层级与 `redact` 脱敏；四类 Hook 接口与 `decidePermission`；`AgentOptions` 与 `resolveAgentOptions`。
- 已冻结的语义登记在 4.4。
- 测试：`tests/contract`（`protocol-models`、`request-defaults`、`service-config`）以契约 fixtures 做往返与字段映射校验；`tests/unit`（`run-context`、`hooks`、`errors`、`agent-options`）移植 Python 的 `test_run_context`、`test_hooks`、`test_errors`、`test_agent` 对应场景。`npm run check` 全部通过，语句覆盖率 96.4%。
- 退出条件：契约 fixtures 往返序列化一致；未知入站字段兼容；敏感数据不会出现在模型或异常的默认字符串中。——均已满足。
- 遗留：`chat()` 的异步迭代、Hook 异常隔离与 `AbortSignal` 取消目前只冻结了契约（4.4），其运行时行为在 Phase 3 实现并由测试覆盖；`ServiceConfig` 对真实 `/api/v1/config` 的解析已于 2026-12-13 联调通过（8.3 的 #1）。

### Phase 2 — REST、WS、SSE 与协议解析

- 状态：已完成（离线）；真实平台验收项已于 2026-12-13 联调通过（见下）。依赖 Phase 1。
- 已实现（`src/transport`、`src/logger.ts`，均从包根导出）：
  - `RestClient`：动态 token、凭证头、401 换牌重试、登录页防御、错误映射、JSON/表单/流式 multipart 请求、原始字节下载、有界超时与取消。
  - `WebSocketStreamClient`：对话 WS、首帧发送、事件解析、关闭码映射、取消与连接释放。
  - `SseStreamClient` 与 `SseFrameParser`：SSE 请求与严格的帧解析。
  - `StreamProtocolResolver`：AUTO 协议读取、缓存与回退。
  - `ExecutionController`：pause、cancel 与可恢复检查点列表的请求封装（会话语义在 Phase 5 实现）。
  - 新增异常 `StreamConnectionError`、`RequestTimeoutError`；新增可注入的 `Logger` 与 `NOOP_LOGGER`。
- 已冻结的语义登记在 4.5。
- 测试：`tests/transport`（`rest`、`websocket`、`sse`）只连接本机回环地址上的临时假服务，不访问真实网络。移植 Python `test_transport.py` 与 `test_protocol_robustness.py` 的对应场景：分片 WS 文本、二进制帧、异常关闭码、握手失败、取消时连接关闭、base URL 与路径编码、SSE 的三种换行/注释/多行 data/流末尾帧/超大帧/BOM/无效 UTF-8、登录页与重定向、换牌重试、错误 detail、超时与调用方取消、multipart、令牌不出现在 URL。`npm run check` 全部通过，语句覆盖率 92.4%。
- 退出条件：传输单测无真实网络依赖；所有连接可取消且资源释放；WS 不提供工具结果回传旁路。——离线部分均已满足。
- 遗留与范围取舍：
  - WS 连接失败后回退到 SSE 的编排属于 `TaiyiAgent`（Phase 3）；本阶段只实现协议取值未知或读取失败时回退到 WebSocket。
  - Python `FlowRunClient` 中的非流式对话、Flow metadata 以及各能力客户端（文件、SKILL 等）放到 Phase 6。
  - 联调结果（对应 8.3 的 #1、#9，2026-12-13）：真实 `/api/v1/config` 的 `stream_protocol`（取值 `sse`）、显式 WS 与 SSE 两种模式的真实对话、WS 握手鉴权、真实网关的登录页与重定向特征均已通过。SSE 响应头中的会话标识随 SSE 对话得到使用，未单独断言。

### Phase 3 — TaiyiAgent、多会话与最小可用版本

- 状态：已完成（离线）；**M1：核心对话可用**已具备离线闭环，真实平台验收项已于 2026-12-13 联调通过（见下）。依赖 Phase 2。
- 已实现（`src/agent.ts`、`src/session.ts`、`src/watchdog.ts`，均从包根导出）：
  - `TaiyiAgent`：配置与资源所有权、`createSession`、`onStream`/`onLifecycle`、默认 Flow 解析、平台配置缓存、并发上限、WS→SSE 回退编排、幂等 `close()`。
  - `AgentSession` 与 `SessionManager`：状态机、`chat()`、`wait()`、`interrupt()`、`close()`、会话注册与标识重绑定。
  - `SessionStream` 与 `SessionEventQueue`：单一异步事件流、有界队列与背压。
  - `StreamIdleWatchdog` 与 `withIdleWatchdog`：流空闲超时。
- 已冻结的语义登记在 4.6。
- 示例：`examples/minimal.ts` 与 `examples/multi-session.ts` 只读取 `TAIYIFLOW_BASE_URL`、`TAIYIFLOW_API_KEY`、`TAIYIFLOW_FLOW_ID`，构建后用 `node examples/<名称>.ts` 运行（Node.js 22 需加 `--experimental-strip-types`）。
- 测试：`tests/unit/session.test.ts` 移植 Python `test_session.py` 与 `test_session_concurrency.py` 的会话场景（事件顺序与 Hook、请求定制、会话隔离、背压、流错误、缺少关闭事件、暂停与挂起检查点、授权错误、中断与关闭、AUTO 协议回退、SSE 会话标识、并发上限与占用告警），并补充 Node 特有场景：`AbortSignal` 取消、`wait` 的调用方取消、空闲看门狗、Hook 异常隔离、Agent 关闭、经本机回环地址真实 WebSocket 连接的端到端对话。`npm run check` 全部通过，语句覆盖率 93.3%。
- 退出条件：核心单测通过；最小示例只依赖三个环境变量；真实平台最小对话由使用方联调确认后才标记完成。——离线部分均已满足，联调部分见下。
- 遗留与范围取舍：
  - 本阶段不向平台声明客户端工具；工具事件只更新 RunContext，工具调度、审批与结果回报在 Phase 4 实现。
  - `pause`/`cancel`/`attach`/`resume`/`retry`/`repeat` 与自动恢复在 Phase 5 实现；在此之前，断开的执行在 AUTO 恢复策略下同样停在 `disconnected` 并记录警告，不会自动重跑。Python `test_session.py` 中依赖这些能力的用例随 Phase 5 移植。
  - 客户端身份为进程内随机标识，持久化身份与凭证存储在 Phase 8 实现。
  - 联调结果（对应 8.3 的 #1、#2，2026-12-13）：真实平台最小对话（WS 与 SSE）、多会话并行与单会话取消、平台配置的默认 Flow 均已通过；平台配置的并发上限未单独断言。

### Phase 4 — 工具调度、审批与内置插件

- 状态：已完成（离线）；真实平台验收项已于 2026-12-13 联调通过（见下）。依赖 Phase 3。
- 已实现（`src/tools`、`src/security`、`src/plugins`，均从包根导出）：
  - `PluginManager` 与 `toolDefinition`：工具注册、定义校验、会话级清理与关闭。
  - `ToolDispatcher`、`ApprovalBroker`：固定工具链、权限判定、ASK 等待与裁决、能力快照检查。
  - `ToolResultReporter`：工具结果 REST 回报、有界重试与失败分类。
  - `PermissionGate`、`PermissionSettings`、`PermissionRule`、`ToolCategory`：权限策略、规则匹配与只读白名单。
  - `shell_analysis` 与 `command_guard`：命令结构化分析、间接执行载荷与高危命令守卫。
  - `FilePlugin`、`SearchPlugin`、`ShellPlugin`、`BackgroundProcessRegistry`、`WorkspaceAudit` 与 `registerBuiltinPlugins`：内置工具、后台进程和工作区变更审计。
  - `FlowMetadata`（最小只读模型）与 `TaiyiAgent.getFlowMetadata`，用于工具供应开关。
  - `TaiyiAgent` 新增 `registerTool`、`onToolExecution`、`onPermission`、`workspaceFor`；`AgentSession` 新增 `approve`、`deny`。
- 已冻结的语义登记在 4.7，刻意偏差登记在 5.7。
- 示例：[examples/tools.ts](../examples/tools.ts) 注册一个自定义工具，用权限 Hook 决定放行或确认，并在读取事件时调用 `approve`/`deny`。
- 测试（`tests/unit`）：
  - `plugin-manager`、`tool-dispatch`、`tool-reporter`、`permission-gate`：工具链顺序、takeover、before 取消、after 替换、ASK 超时与拒绝、重复审批、能力快照、回报重试与死信、只读白名单与写操作确认。
  - `command-guard`、`shell-analysis`：移植 Python `test_command_guard` 的高危命令矩阵与间接执行载荷用例。
  - `file-plugin`、`search-plugin`、`shell-plugin`、`processes`、`workspace-audit`：移植 Python 的 `test_file_read_contract`、`test_file_edit_contract`、`test_search_files`、`test_shell_contract`、`test_shell_workspace_audit`、`test_session_process_cleanup` 与 `test_plugins` 的对应场景，覆盖路径穿越、符号链接逃逸、命令白名单、输出上限、超时、进程树清理和会话隔离。
- `npm run check` 全部通过，语句覆盖率 91.2%。
- 退出条件：Python 与 Java 的调度、审批、插件关键用例均有对照；危险默认配置失败关闭（命令白名单默认为空、只读策略名单外拒绝、写操作默认需要确认）。——离线部分均已满足；Outbox 用例按 5.7 移到 Phase 5。
- 遗留与范围取舍：
  - 持久化 Outbox、检查点与断线补传在 Phase 5 实现；本阶段的回报重试只在内存中进行，进程退出后未回报的结果会丢失。
  - `stdinPrompt` 需要用户交互运行时，在后续阶段实现；在此之前该参数失败关闭。
  - Schedule、Todo、AskUser、SessionContext 与媒体工具不在本阶段；Java SDK 的用例对照以 Python 的同名场景为准，Java 独有的用例随对应能力补充。
  - 联调结果（对应 8.3 的 #3，2026-12-13）：真实平台的工具事件下发与结果回报（接管、审批、拒绝、审批超时）已通过；能力快照与 `metadata` 端点的字段、权限策略与平台审批展示的一致性未单独断言。

### Phase 5 — 执行控制、恢复、Outbox 与挂起

- 状态：已完成（离线）；真实平台验收项部分通过（见下）。依赖 Phase 4。
- 已实现（`src/session.ts`、`src/agent.ts`、`src/tools`、`src/transport`，均从包根导出）：
  - `AgentSession` 新增 `pause`、`cancel`、`attach`、`resume`、`retry`、`repeat`、`recoverReport`、`attachWaiting`；断线对账与 MANUAL/AUTO 恢复。
  - `ExecutionController`（pause、cancel、可恢复检查点列表）、`SessionClient`（会话状态、平台分配会话标识）。
  - `InMemoryReportOutbox`、`FileReportOutbox`：有界的结果与检查点条目存储；`ToolResultReporter` 改为先入 Outbox 再回报。
  - `CheckpointToolResultsAdapter`：暂停或断线时未获确认的结果随 `resume` 提交。
  - `ToolCallRecordClient`、`PlatformResultReconciler`、`agent.reconcileDeadLetters`：用平台记录对账死信。
  - `agent.flushResumeReports`：重启后补传本 Flow 的检查点结果。
  - `ResumeLeaseRegistry`：同一检查点在同一进程内只有一个恢复者。
  - `SuspendedToolCallClient`、`ExternalToolResultClient`：挂起结果提交、查询、投票与外部回填。
- 已冻结的语义登记在 4.8，相对 Java 的偏差登记在 5.8。
- 测试（`tests/unit`、`tests/transport`）：
  - `recovery`：移植 Python `test_recovery.py`、`test_network_freeze.py`、`test_suspend_session.py`、`test_resume_lease.py` 的对应场景，覆盖暂停与恢复、attach、检查点优先于 attach、执行丢失后的安全重启与禁止重启、retry/repeat、网络冻结的各种先后顺序、服务重启关闭码、`retry_after` 退避下限、恢复次数耗尽、挂起与暂停的终态判定、恢复租约的获取、续期、过期接管与冲突重试、建立超时。
  - `outbox`、`tool-reporter`：条目上限与超限、损坏记录隔离、幂等标识、先入 Outbox 再回报、补传不重新执行工具。
  - `reconciliation`：死信对账的各判定分支，未知状态不重放。
  - `suspended`：挂起结果提交、查询、投票与外部回填客户端的请求与响应解析。
- `npm run check` 全部通过，语句覆盖率 91.7%。
- 退出条件：任何恢复路径都不会把「状态未知」当成「可安全重放」；恢复测试可证明不重复执行工具。——离线部分均已满足：状态未知时只退避重试直至以 `RecoveryError` 结束；出现过工具调用的执行不自动重启；补传只重发 Outbox 中已保存的结果。
- 遗留与范围取舍：
  - 恢复租约只在单个进程内生效，多实例之间的互斥依赖平台；与 Java、Python 一致，不新增主备或选举。
  - Outbox 默认只在内存中，需要跨进程重启补传时由调用方配置 `stateDirectory`。
  - 未提供独立的恢复示例；恢复相关方法的用法见 4.8。
  - 联调结果（对应 8.3 的 #4、#5，2026-12-13）：pause/cancel 的受理与状态迁移、检查点列表、attach、resume、retry、repeat、挂起结果的提交、外部回填与回填后的续跑均已通过，并修复了入站模型不接受 `null` 的缺陷（见 8.3）。执行丢失后的重启与网络冻结事件仍待联调。

### Phase 6 — REST 能力全集、SKILL、媒体与 MCP

- 状态：已完成（离线）；真实平台验收项部分通过（见下）。依赖 Phase 2、Phase 4。
- 已实现（`src/transport`、`src/models`、`src/skills`、`src/plugins`、`src/mcp`，均从包根导出）：
  - REST 能力客户端：会话与分组、模型、技能、记忆、配置、文件上传下载、定时任务、协同任务、通知、MCP server、意图、主体、客户端目录、额度与积分、Agent 应用与插件、平台探活；`FlowRunClient` 与完整的 `FlowMetadata`。
  - SKILL：文档解析、文件系统/内置/平台三种来源、注册表与按请求供应、本地与平台管理、安装同步、技能包的创建与检查、五个内置技能工具。
  - 媒体与交互：`MediaUnderstandingPlugin`、`ImageUnderstandingService`、`AskUserPlugin`、`RequestUserActionPlugin`、`SessionContextPlugin`。
  - MCP：`StreamableHttpMcpClient`、`StdioMcpClient`、`StdioMcpManager`、`StdioMcpPolicy`、`StdioMcpServerConfig` 与 `registerTools`。
  - `AgentOptions` 新增 `enableMediaTools`、`userInteractionHandler`、`enableRequestUserAction`、`skillSupplier`、`skillManager`；`TaiyiAgent` 新增 `supportSuspend()`。
- 已冻结的语义登记在 4.9，相对 Python 的偏差登记在 5.9。
- 测试（`tests/transport`、`tests/unit`）：
  - `capabilities`、`ecosystem`、`flow-run`：只连接本机回环地址上的临时假服务，覆盖各端点的路径与查询参数、上传校验、同步与异步 Flow 执行、受理结果未知时不重发、超时与取消时的尽力取消。
  - `skills`、`skillLifecycle`：移植 Python 的 SKILL 解析、发现、供应、同步与技能包用例，覆盖路径穿越、条目与体积上限、覆盖确认。
  - `media`：文档与图片等媒体理解、整批校验、符号链接、模型回退、超时与取消、平台不可达。
  - `interaction`：`ask_user`、`request_user_action`、`session_context` 的参数校验、取消、超时与注册条件。
  - `mcp`：移植 Python `test_mcp.py`，覆盖 HTTP 初始化与会话、SSE 响应匹配、取消不重放、远程错误与响应上限；stdio 的分帧、注册与进程归属、取消与超时、进程退出、帧上限、安全策略、符号链接逃逸与容量上限，并以 `process.execPath` 启动真实子进程验证默认的进程工厂。
- `npm run check` 全部通过。
- 遗留与范围取舍：
  - `ask_user`、`request_user_action` 与 `session_context` 在原计划的阶段划分中没有明确归属，随本阶段一并实现。
  - `resolveServiceBaseUrl` 已导出但尚未接入 `AgentOptions`，随协同或 Worker 阶段接入。
  - 联调结果（对应 8.3 的 #11，2026-12-13）：图像理解 Flow 的上传与结果、平台 `feature_flags.support_suspend` 的取值（`true`）已通过。文档理解因后端的文档解析服务不可达而受阻，真实 MCP 服务端、各能力端点的真实响应字段仍待联调。
- 退出条件：能力端点路径与后端代码核对一致；MCP 取消不隐式重放 `tools/call`；stdio 的命令与环境变量默认全拒绝，敏感配置不进入字符串输出、日志或持久化。——离线部分均已满足，联调部分见上。

### Phase 7 — 协同连接与 Schedule

- 状态：已完成（离线）；真实平台验收项部分通过（见下）。依赖 Phase 4、6。
- 已实现（`src/collaboration`、`src/plugins/schedule.ts`、`src/worker`，均从包根导出）：
  - 协同连接：`CollaborationPlugin` 提供显式 `start()` 的连接、握手、ready 后补投通知、心跳与入站静默检测、有界退避重连、任务与取消事件、通知回执和踢出处理；`SchedulePlugin` 在协同链路上运行周期与一次性回调。
  - Schedule 工具：`ScheduleRoute` 与 `ScheduleTools`，提供列表、创建、更新、删除、开关与运行记录六个内置工具。
  - 任务执行：`TaskExecutor`、`PlatformTaskReporter` 与 `ScheduleTaskHandler`，覆盖先回报 running 再执行、终态回报失败后的 `REPORT_UNKNOWN` 与补传、平台快照对账、agent/ask/plan/command 四种执行路由、timeout 预算与终态、取消、断连阶梯恢复、WS 优先的终态回报。
  - `TaiyiAgent` 新增 `renameSession`。
- 已冻结的语义登记在 4.10，相对 Python 的偏差登记在 5.10。
- 测试（`tests/unit`）：
  - `collaboration`：移植 Python 的协同连接用例，覆盖握手、ready 后补投、心跳与静默检测、重连退避、任务与取消事件、通知回执、踢出与连接错误摘要，以及 `SchedulePlugin` 的周期回调、一次性回调、取消与关闭。
  - `schedule-tools`：移植 Python 的 Schedule 工具用例，覆盖列表、创建、更新、删除、开关、运行记录的请求体与查询参数、路由字段的取值和失败结果。
  - `task-executor`：移植 Python `worker/tasks.py` 的用例，覆盖执行前回报、重复派发、取消、暂停与恢复、脱离、容量淘汰、状态补传与快照对账，以及 REST 与 WS 两条回报通道、终态冲突和取消确认。
  - `schedule-run`：移植 Python `test_schedule_execution.py` 与 `test_schedule_recovery.py`，覆盖元数据策略、请求路由、command 模式的白名单与守卫、timeout 预算、回报失败后的补传、摘要、会话命名、恢复阶梯的各类结果。command 模式的用例使用真实 `TaiyiAgent` 的工具链，只执行白名单内的 `echo`。
  - 退出条件「默认构造 Agent 不建立协同 WS」由 `schedule-run` 中的用例固定：默认构造的 Agent 只发出 REST 请求。
- `npm run check` 全部通过。
- 遗留与范围取舍：
  - 任务处理器的取消由每次执行的 `AbortController` 承担，没有对应 Python 的 `attach()`；接管与恢复请求随 Phase 8 的 Worker 恢复对账实现。
  - 回报器暂不接入 `WorkerAuth` 的认证重试，身份 SPI 与换牌策略随 Phase 8 引入。
  - 联调结果（对应 8.3 的 #6、#8，2026-12-13）：协同握手、任务下发与取消事件的真实封套、command 模式的真实执行、timeout 与取消终态的落库结果均已通过。通知补投见 #13；定时任务经工具的创建与更新、断线重连后的对账未单独断言。
- 退出条件：Python 与 Java 的协同协议、协同插件、Schedule 插件关键用例均有对照；默认构造 Agent 不建立协同 WS。——离线部分均已满足，联调部分见上。

### Phase 8 — DigitalWorker、认证与受控子任务

- 状态：已完成（离线）；真实平台验收项部分通过（见下）。依赖 Phase 5–7。
- 已实现（`src/worker`、`deploy/`、`examples/worker*.ts`，公共入口均从包根导出）：
  - Worker 运行时：`DigitalWorker` 与 `WorkerRuntime` 提供身份校验与登记、协同连接、任务路由与串行调度、显式暂停与恢复、排空关闭、恢复对账和观测 Hook（`WorkerHook`、`WorkerEvent`）。
  - 任务处理器：`AgentSessionTaskHandler` 取代 Phase 7 的 `ScheduleTaskHandler`，在定时任务之外补齐普通任务路由、默认 Flow、挂起等待、重启后的被动接管、平台驱动的检查点续跑与 `completeAdopted`。
  - 认证与凭证：`WorkerAuth` 的 API Key、JWT、persistentToken 三种形态，401 换牌，`tyac-` 接入凭证叠加，`EncryptedFileCredentialStore` 独立加密凭证存储。
  - 审批、对账与健康：`WorkerApprovalHook`（平台通道优先，本地裁决必须写入平台审计）、`TaskResultReconciler`（任务结果只读对账）、`HealthServer`。
  - 受控子任务：`SubtaskOrchestrator` 注册 `run_subtask`，含 `SubtaskCapabilitySnapshot`、MCP resolver、本地与远程投递、取消、超时与创建不确定性下的只读对账。
  - 主体能力：todo 派发、知会发送与通知策略的 REST 入口，接入凭证无权调用。
  - 配置与入口：`WorkerConfig`（YAML）、`loadWorkerExtensions`、`buildWorker`、`runWorker`、CLI `taiyiflow-worker`、`createJsonLogger`；部署模板 `deploy/worker.yml` 与 `deploy/worker-extensions.mjs`；示例 `examples/worker.ts`、`examples/worker-with-tasks.ts`。
- 已冻结的语义登记在 4.11，相对 Python 的偏差登记在 5.11；5.10 中标注「随 Phase 8」的四项已在该表内更新结论。
- 测试（`tests/unit`）：
  - `worker-auth`：对照 Python `test_worker_auth.py` 与 `test_worker_principal_auth.py`，覆盖换牌、令牌轮换、并发 401 共享换牌、静态凭证不重试、接入凭证的叠加与校验、换牌地址、加密凭证文件的读写与访问权限。
  - `worker-config`：对照 `test_worker_cli.py`、`test_worker_request_config.py`、`test_worker_permission_config.py` 与 `test_worker_quotas.py` 的配置项，覆盖键名写法、默认值、环境变量引用、扩展加载、各配置段到 Worker 的装配、部署模板本身、健康检查、CLI 入口、日志与启动中断。
  - `worker-runtime`：对照 `test_worker_runtime.py`，覆盖自定义处理器路由、身份先于连接就绪、动态凭证刷新、取消确认走协同 WS、暂停跨重连保持、关闭时拒绝新任务与排空超时、人类账号自报限制、接入凭证的 REST 白名单、排队中取消。
  - `worker-support`：覆盖审批通道与审计、任务结果对账、健康检查、事件模型与身份模型校验。
  - `worker-subtasks`：对照 `test_worker_subtasks.py`，覆盖子任务载荷与能力快照、参数校验、创建结果不确定时的对账、远程轮询、失败与超时、父请求取消、脱离等待、本地投递、并行度，以及对话子任务的请求装配。
  - `worker-session-tasks`：对照 `test_worker_default_flow.py`、`test_worker_events.py`、`test_worker_suspend_adopt.py` 与 `test_worker_principal.py`，覆盖默认 Flow 的三种来源、等待任务的被动接管、恢复通知的四种回答、早到通知的挂起、接管结果只回报一次、脱离不取消冻结的运行、观测 Hook 与事件、平台配额、许可证到期提示、接入凭证失效提示与主体 REST 调用。
- `npm run check` 全部通过。
- 遗留与范围取舍：
  - `resolveServiceBaseUrl` 仍未接入任何配置（见 5.9）。
  - 联调结果（对应 8.3 的 #7、#9、#10，2026-12-13）：协同握手与身份登记、真实任务的接收与回报、persistentToken 的换牌、接入凭证的白名单范围、审批审计记录、重启后的任务恢复、todo 派发与通知回调均已通过。恢复通知，以及 `run_subtask` 在真实平台上的创建、对账与取消仍待联调。
- 退出条件：Python 与 Java 的 Worker 运行时、任务执行、认证、子任务关键用例均有对照；真实平台任务、审批、恢复由使用方联调确认。——离线部分均已满足，联调部分见上。

### Phase 9 — 浏览器（可选能力）

- 状态：已完成（离线）；真实浏览器验收项待联调（见下）。依赖 Phase 4。
- 已实现（`src/browser`，从子路径 `taiyiflow-sdk/browser` 导出；`TaiyiAgent` 与 Worker 从包根配置）：
  - 运行时：`BrowserRuntime` 注册 18 个 `taiyiflow-in-chrome__` 工具（标签页、导航、视口、等待、点击、输入、悬停、滚动、下拉、按键、元素信息与引用、截图、读取文本与控制台、脚本、`set_browser_type` 桩），`registerBrowserTools(plugins, rest, settings)` 供自行组装时使用。支持 `headless` 与 `remote_cdp` 两种模式，动作串行并受超时与取消约束。
  - 安全：`BrowserNetworkPolicy` 限制导航目标并复查每个路由请求，`ip.ts` 提供地址与网段判定，截图只写入会话 workspace，`execute_js` 由独立开关控制。
  - 登录页探测：`isLoginGate` 与 `LOGIN_GATE_HINT`；SSO 登录地址可显式配置或从 `/config` 读取一次。
  - 配置：`BrowserSettings` 与 `BrowserMode`；`AgentOptions.browser`、`DigitalWorkerInit.browserSettings`、Worker YAML 的 `tools.browser` 段（端点与 `Authorization` 只引用环境变量名称）及 `permission-mode`。
  - 示例与模板：`examples/browser.ts`、`deploy/worker.yml` 的 `tools.browser` 注释块。
- 已冻结的语义登记在 4.12，相对 Python 的偏差登记在 5.12；5.11 中「非 `disabled` 的 `tools.browser.mode` 报错」一项已随本阶段支持。
- 测试（`tests/unit`，驱动由 `tests/support/browser.ts` 的内存桩提供，不启动进程、不访问网络）：
  - `browser-runtime`：对照 `test_browser.py`，覆盖注册清单与禁用时的行为、会话标识只取自上下文、远端浏览器的所有权、路由请求的网络策略、本地启动参数、连接退避与端点脱敏、断开后失效、标签页上限、会话清理、元素引用与 DOM 代次、控制台缓冲、Electron 参数别名、截图路径与大小限制、脚本开关、超时与取消后的失效、`TaiyiAgent` 的 `browser` 选项。
  - `browser-network`：对照 `test_browser.py` 的网络策略与远端配置用例，覆盖被拒绝的协议、userinfo 与本地地址（含 IPv6 字面量与 IPv4 映射地址）、`about:blank`、主机与网段白名单、解析结果混杂或失败、地址不回显、配置归一化与上限、地址与网段解析及非公网判定。
  - `browser-login-gate`：对照 `test_browser_login_gate.py`，覆盖回退规则与 `ticket` 豁免、显式规则优先、SSO 登录地址的同源与规范化路径、配置归一化、提示文本的位置与非 ASCII 不转义、探测关闭或失败不影响结果、`/config` 只读一次与失败退避、显式地址优先且不读配置、`navigate` / `tabs_create` / `click` 返回提示、`tabs_context` 不探测。
  - `worker-config` 补充 `tools.browser` 段的解析、环境变量引用的延迟解析、浏览器权限模式的装配。
- `npm run check` 全部通过，打包冒烟同时验证核心入口与 `taiyiflow-sdk/browser` 在未安装 `playwright-core` 时可导入。
- 遗留与范围取舍：
  - 未把 `playwright-core` 加入开发依赖，自动化测试不启动真实 Chromium；真实浏览器下的选择器、截图、脚本执行、登录页识别效果与 CDP 连接待联调（8.3 的 #11）。
  - 非公网地址范围为自行维护的列表，Python `ipaddress` 后续新增的特殊网段不会自动跟进（见 5.12）。
  - 浏览器工具权限沿用现有权限门控的 `browserPermissionMode`，未新增浏览器专用的审批界面。
- 退出条件：未安装浏览器依赖时核心包可正常导入与使用；网络策略与登录页探测有对照测试。——均已满足，真实浏览器部分待联调。

### Phase 10 — 发布质量与验收

- 状态：**已完成（离线）**；依赖 Phase 3–9。以下各项均已落地，例外项单独标注。
- 文档：`docs/` 为 VitePress 文档站点（结构与 Python SDK 的文档一致，在 `docs/` 内单独安装依赖），分为入门、核心能力、数字员工与协同、集成与部署、参考五个分组，共 20 篇页面：首页、快速开始、智能体与会话、示例、Hook 体系与权限审批、内置工具插件、技能配置与供应、MCP 接入、执行控制与恢复、浏览器工具、数字员工、协同与定时任务、部署与发布、可观测性、故障排查、验证与验收、版本策略、传输协议参考、API 索引与从 Python 或 Java SDK 迁移。API 参考 `docs/api-reference.md` 由 `scripts/gen-api-docs.mjs` 从 `dist` 的类型声明生成，不手工维护；`docs:check` 与 CI 校验其与代码一致。文档契约测试覆盖全部页面：代码块只引用真实存在的导出，页面间链接与锚点有效，每个页面列入侧栏或导航。`.github/workflows/docs.yml` 在推送到 GitHub 仓库的 `main` 后构建并发布到 GitHub Pages。**GitHub Pages 发布待使用方推送并启用 Pages 后验证。** 仓库根目录的 `Makefile` 为 npm 脚本提供同名入口（目标名与 Python SDK 的 Makefile 一致），并新增独立的 `make sbom`。文档站点的默认上下文目录为 `/taiyi/nodesdk/docs/`（与 Python、Java SDK 同一风格），GitHub Pages 构建使用 `/taiyiflow-nodesdk/`。
- 工程：`Dockerfile` 与 `.dockerignore`（多阶段构建、非 root 用户）、`.github/workflows/ci.yml`（Linux/macOS × Node.js 22/24 执行质量门禁与覆盖率门槛，另有依赖审计与密钥扫描 gitleaks、镜像构建作业）、`scripts/audit-dependencies.mjs`（存在 critical 漏洞时失败）、`scripts/release.sh`（演练、`--tag`、`--publish`，从不推送）。发布凭证只来自 CI 密钥或环境，不写入仓库。**Dockerfile 构建、gitleaks 扫描与 CI 矩阵只能在 CI 环境验证，本地未执行。**
- 质量：覆盖率门槛为语句 88%、分支 82%、函数 90%、行 88%（当前 91.14% / 86.15% / 93.45% / 91.43%）；`tests/stress/long-running.test.ts` 移植 Python 的长期运行用例（1000 次会话周期、100 次 WS 重连、100 次连接拒绝、Outbox 10000 条写入与补传、虚拟 30 分钟事件流、慢消费者背压），以进程的活动句柄作为泄漏信号；离线基准 `benchmarks/` 覆盖事件吞吐、工具调度、会话并发与 Outbox，说明与结果记录在 `benchmarks/README.md` 与 `RESULTS.md`，只作趋势参考。
- 可观测性：核心只依赖 `Telemetry` 接口（`src/instrumentation.ts`），不引入遥测 SDK；可选子路径 `taiyiflow-sdk/otel` 的 `createOtelTelemetry` 适配 OpenTelemetry，`@opentelemetry/api` 为可选同伴依赖。`AgentOptions` 与 `DigitalWorkerInit` 增加 `telemetry`，`registerTools` 为 MCP 调用增加 `telemetry` 选项。结构化日志辅助：`withLogContext` 从包根导出，`createJsonLogger` 为异常增加脱敏后的 `exception` 字段。
- 打包冒烟：`scripts/smoke-pack.mjs` 在临时目录安装 `npm pack` 产物并运行最小离线冒烟，同时断言核心包未安装 `@opentelemetry/api`、缺少该依赖时导入 `taiyiflow-sdk/otel` 会失败。
- 基准排查结论：文件 Outbox 写入 10000 条在本机耗时约 54 秒，经逐项计时确认单条写入成本不随条目数增长，耗时集中在 Node 在 macOS 上的 `fsyncSync`（约 4.4 ms/次，Python 与 Perl 的 `fsync` 为 0.02–0.3 ms）；落盘并 fsync 与 Python 一致，属于「先保存再回报」的可靠性保证，未作修改，详见 `benchmarks/RESULTS.md`。
- 待使用方完成：在目标部署平台安装打包产物并运行；真实后端与第三方系统验收（见 8.3）；发布演练 `scripts/release.sh <version>`。
- 退出条件：发布物可全新安装（打包冒烟通过）；公开 API、文档、测试和实际行为一致（API 参考由代码生成并经 CI 校验，文档站各页的导入、链接与导航经契约测试核对）；已知限制在文档站的故障排查与验证页面中明确列出。

## 7. 里程碑与优先级

| 里程碑          | 包含阶段 | 可交付能力                                                         |
| --------------- | -------- | ------------------------------------------------------------------ |
| M1 核心对话     | 0–3      | 可安装的包、WS/SSE 流式对话、多会话、Hook 观察、资源管理           |
| M2 工具化 Agent | 4–7      | 工具、审批、插件、执行恢复与挂起、REST 全集、技能、媒体、MCP、协同 |
| M3 数字员工     | 8–9      | Worker、认证、任务对账、受控子任务、CLI、可选浏览器                |
| M4 发布候选     | 10       | 全量质量门禁、文档、部署、真实联调记录、可安装发布物               |

实施顺序默认 M1 → M2 → M3 → M4。每个里程碑先交付可验证闭环，再扩展下一层；不在核心会话尚未稳定时并行堆叠 Worker 功能。Phase 9 可在 Phase 4 之后与 Phase 5–8 并行，但不得先于 M3 验收发布。

## 8. 测试与验收策略

### 8.1 自动化测试

- **模型契约**：使用与 Python、Java 相同的 JSON fixture，逐字段检查线上字段名、未定义字段的剔除、事件字符串和关闭码。
- **传输**：本地假 REST/WS/SSE 服务，覆盖分片、乱序关闭、超时、取消、401、非 2xx、空响应、登录页响应与错误详情。
- **并发**：并发多个会话，验证事件不串流、独立取消、缓冲有界、关闭后无遗留定时器与句柄。
- **Hook**：默认路径、执行顺序、takeover、before/after 修改、deny/ask、Hook 异常与超时。
- **安全**：workspace 逃逸、shell 白名单、命令守卫矩阵、MCP 命令与环境变量默认拒绝、日志与异常脱敏、进程树清理。
- **可靠性**：断线恢复、幂等回报、Outbox 上限与损坏隔离、任务状态对账，不允许重放副作用。
- **发布**：`npm pack` 产物在干净目录安装、导入并运行最小离线冒烟。

### 8.2 用例移植

- 按 Python 的测试文件组织对照，逐个文件登记移植状态；Python 用例本身的来源（Java 对照或后端契约）一并保留。
- Python 已通过真实平台验证的行为（执行控制、工具挂起回填等）在移植时优先保持一致，差异必须写入本计划。
- 对照测试的名称或描述中注明来源，便于追溯。

### 8.3 真实环境联调

真实后端和第三方系统联调由使用方执行，SDK 仓库不额外搭建持久测试服务。集成测试通过 `TAIYIFLOW_BASE_URL`、`TAIYIFLOW_API_KEY`、`TAIYIFLOW_FLOW_ID` 等环境变量显式启用，默认跳过，不提交真实凭证。联调检查项与 Python 仓计划第 7.2 节的记录表对应，初始清单如下：

| #   | 检查项                                          | 对应 Python 联调项        |
| --- | ----------------------------------------------- | ------------------------- |
| 1   | 最小 WS 对话与 SSE 模式                         | #1                        |
| 2   | 多会话并行和单会话取消                          | #2                        |
| 3   | 工具接管、写操作审批、拒绝和超时                | #3                        |
| 4   | pause/attach/resume/retry/repeat                | #4                        |
| 5   | 工具挂起回填与恢复续跑                          | #15                       |
| 6   | 协同任务接收、回报、断线重连与对账              | #5                        |
| 7   | Worker 身份、认证换牌、审批审计与重启恢复       | #6                        |
| 8   | Schedule 路由、command 模式、timeout 终态与取消 | #16、#20                  |
| 9   | 网关登录页与重定向触发的凭证失效重试            | #21、#27                  |
| 10  | 接入凭证、todo 派发、通知回调与结果对账         | #22、#23、#28、#29        |
| 11  | 媒体 Flow、Streamable HTTP MCP、浏览器工具      | #12–#14                   |
| 12  | 授权拒绝的识别与不重试                          | #11                       |
| 13  | 重连后通知补投只返回未回执的通知                | 新增（后端 `522a57cf6d`） |

#### 2026-12-13 本机真实平台验收记录

环境：本机后端 `7e1c7b1af7`（工作区干净，比第 2 节的基线 `58b3d6b66` 新 5 个提交），全程只访问 localhost。对话类用例经本机网关以单点登录令牌访问；Worker 类用例以专用机器人的 `tyac-` 接入凭证直连后端。平台配置为 `stream_protocol = sse`、`feature_flags.support_suspend = true`。集成用例位于 `tests/integration/`，运行方式见文档站「质量验证与验收」页。

下表的「通过」只指集成用例断言覆盖的行为，未断言的部分列在表后。

| #   | 结果     | 已验证的内容                                                                                                                               |
| --- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | 通过 3/3 | 显式 WS 与 SSE 两种模式的最小对话；平台默认 Flow 与 `stream_protocol` 的解析                                                               |
| 2   | 通过 2/2 | 多会话并行且事件流互不串扰；取消一个会话不影响另一个                                                                                       |
| 3   | 通过 4/4 | Hook 接管结果经 REST 回报；写操作批准后执行；拒绝回报为失败；审批不应答按超时失败回报                                                      |
| 4   | 通过 3/3 | attach 为纯重放且不执行工具；同一 run 上 resume；retry 与 repeat 新建 run；拒绝同一检查点的并行 resume                                     |
| 5   | 通过 2/2 | 挂起结果回填后续跑且不重新执行该工具；拒绝挂起必须填写意见                                                                                 |
| 6   | 通过 1/1 | 先回报 running 再执行；使用同一状态目录重启不重放已完成的任务                                                                              |
| 7   | 通过 4/4 | 身份登记后连接；重启恢复；persistentToken 至多换牌两次；本地审批必须且会写入平台审计记录                                                   |
| 8   | 通过 7/7 | command 模式的白名单与命令守卫；超时；重复取消只生效一次；平台路由到本机；success、timeout、cancelled 终态落库                             |
| 9   | 通过 2/2 | 无效凭证返回脱敏的 401 且不触发换牌；换牌一次后请求成功                                                                                    |
| 10  | 通过 6/6 | 接入凭证只走专用请求头；白名单外的路径被拒绝且错误中不含凭证；助手主体连接；通知转发给 WorkerHook；todo 在平台签发的子会话中执行并回报终态 |
| 11  | 部分通过 | 图像理解通过（1/1）；文档理解受阻，MCP 与浏览器用例跳过，原因见下                                                                          |
| 12  | 部分通过 | 未过期授权的授权摘要通过（1/1）；过期授权与终态授权的用例跳过                                                                              |
| 13  | 部分通过 | 重连时只请求未回执的通知且平台接受（1/1）；已回执通知不再下发的用例跳过                                                                    |

跳过与受阻的原因：

- #11 文档理解：失败。SDK 已完成上传并提交文档 Flow，但本机后端的文档解析服务（MineRu，配置在 `ad.snz1.cn:8000`）提交任务超时，文档 Flow 返回 500。失败发生在平台一侧，用例已保留，解析服务可用后重跑。
- #11 MCP：未配置 `TAIYIFLOW_IT_MCP_URL`。浏览器：仓库未安装可选依赖 `playwright-core`，也未配置 `TAIYIFLOW_IT_BROWSER_HOST`。
- #12：未配置授权已过期与已到终态的平台凭证。
- #13：专用机器人名下没有未回执的历史通知，无法构造补投场景。

2026-12-14 增补：Python 仓联调（FINDINGS V.2）证实网关对 `/health` 与 `/api/health_check` 的匿名访问返回 302/401，三端 `PlatformProbeClient` 探针已统一改为鉴权调用（行为变更，见各仓 CHANGELOG）；Node 仓 `tests/transport/ecosystem.test.ts` 断言同步翻转，全仓 1684 tests 通过。

联调中发现的问题：

- SDK 缺陷，已修复：平台把缺省的可选文本序列化为 `null`，入站模型原先只接受字符串或缺省。`AgentLoopControlResult.checkpoint_id`、`ResumableCheckpoint` 的可选文本（`src/models/run.ts`）和 `ToolSuspendAck` 的 `deadline`、`todo_url`（`src/models/tool.ts`）现在接受 `null` 并映射为 `undefined`，公开类型不变。后一处曾使平台已受理的挂起回报被判定为失败，并产生一条多余的流错误事件。契约断言已补充，共用 fixtures 未改动。
- 平台与后端的发现，SDK 未改动，待使用方决定：
  - `POST /api/v1/sessions/clean-executing` 被 `POST /{session_id}` 的路由遮蔽，恒返回 404。
  - 本机后端的文档解析服务指向 `ad.snz1.cn:8000`，该地址不可达，文档理解因此失败。文档理解用例和工具审批用例（模型可能选择文档理解工具）运行时，会让后端请求该地址。
  - command 模式的 Schedule 超时经协同 WS 回报时不带实测时长和错误文本，Python SDK 相同，因此平台执行记录的 `duration_ms` 与 `error_message` 为空；agent 模式的预算超时带有实测时长。
  - `tyac-` 机器人凭证只被允许访问 REST 路径白名单，通知收件箱不在其中（返回 403），所以通知补投的验证改为读取 WS 重连帧。
- 集成测试夹具的调整：被跳过的用例在标题中标明缺失的环境变量；`spyReporter` 同时记录被平台拒绝的回报；会话对话请求改为在 `AgentSession.chat` 入口记录，因为平台配置为 SSE，不会出现对话 WS 帧。

本次未覆盖、仍待联调的内容：

- #11 的文档理解、Streamable HTTP MCP 与真实浏览器行为。
- #12 的授权过期与终态拒绝，#13 的已回执通知不再补投。
- #4 与 #5 中执行丢失后的重启、网络冻结事件。
- #7 的恢复通知，#10 的 `run_subtask` 在真实平台上的创建、对账与取消。
- 能力快照与 `metadata` 端点的字段、各能力客户端的真实响应字段、SKILL 的真实上传与同步。
- 可观测性在真实收集端的导出，以及容器镜像的构建与启动。

联调通过前，对应阶段标记「待联调」，不得仅凭单元测试宣称完整兼容。

## 9. 风险与控制

| 风险                                             | 控制措施                                                               |
| ------------------------------------------------ | ---------------------------------------------------------------------- |
| 参考实现与后端协议漂移                           | Phase 0 核查后端；端点或 schema 改动同步契约 fixtures 与本计划         |
| 上游 SDK 在实施期间继续演进                      | 以基线提交为界，之后的增量单独登记为新 Phase                           |
| 事件流同时支持回调和迭代导致竞争消费             | 单一事件分发源，Hook 为观察者；Phase 1 冻结所有权与背压语义            |
| 断线重试重复执行工具或任务                       | 平台状态为权威；不确定状态失败关闭；补偿只重传结果                     |
| 文件、Shell、MCP 形成安全旁路                    | 统一权限链；默认拒绝；路径、命令、环境变量测试；不依赖工作目录充当沙盒 |
| Node 进程模型差异（单线程、无 `asyncio` 任务组） | 定时器、socket、子进程全部登记所有者并在关闭时清理；测试断言无遗留句柄 |
| Windows 进程树清理差异                           | 定位为实验性支持，文档标注差异，不进 CI 必过矩阵                       |
| 凭证写入 URL、日志或普通状态目录                 | 统一脱敏；独立加密凭证存储；测试扫描异常和日志输出                     |
| 一次移植范围过大                                 | 按 M1–M4 闭环；各阶段独立验收，不以文件数量判断完成度                  |
| 文档宣称超过实际能力                             | README 标注当前状态；阶段完成后按实证更新，不预先勾选                  |
| 发布流水线涉及 npm 凭证                          | 使用 CI 密钥与发布环境保护，不写入仓库                                 |

## 10. 决策点（2026-12-12 定案：D1–D9 均为 A）

2026-12-12 用户确认 D1–D9 全部按建议定案为 A。每项的选项与代价保留作为决策记录，结论标注在各条目标题。

### D1 包名（已拍板：A）

- **A（建议）**：npm 包名 `taiyiflow-sdk`，与 Python 分发名一致，且不与 `taiyiflow-jssdk` 已占用的 `taiyiflow` 冲突。
- B：作用域包名 `@taiyiflow/sdk`，需要组织在 npm 上拥有该作用域。
- C：包名 `taiyiagent`，与 Python 导入名一致，但与「TaiyiFlow」品牌不一致。

### D2 运行时版本与模块格式（已拍板：A）

- **A（建议）**：Node.js 22 及以上，仅 ESM。实现最简单，类型与产物单一；Node.js 22 起可按需 `require` ESM。
- B：同时产出 CommonJS，需维护双产物与类型声明，复杂度明显上升。

### D3 包结构（已拍板：A）

- **A（建议）**：单包加子路径导出，可选能力（浏览器、Worker 加密、OpenTelemetry）按子路径或可选依赖拆分。
- B：workspaces 多包（对应 Java 的多模块），边界更硬但发布与版本管理成本更高。

### D4 模型属性命名与校验（已拍板：A）

- **A（建议）**：TypeScript 属性用 `camelCase`，用 `zod` 定义线上 schema 并自动转换字段名。API 更符合 TypeScript 惯例，出站字段拼写可被校验；代价是每个模型维护一份 schema，且多一层运行时转换。
- B：属性与线上字段同名（`snake_case`），手写类型与校验。映射出错的风险最低、移植最直接，但 API 风格与 TypeScript 生态不一致。

### D5 WebSocket 实现（已拍板：A）

- **A（建议）**：`ws`。支持自定义握手头，行为稳定，需引入一个运行时依赖。
- B：Node 内置 WebSocket。无额外依赖，但自定义握手头属于非标准扩展，取消与超时控制较弱。

### D6 MCP 客户端（已拍板：A）

- **A（建议）**：自行实现 Streamable HTTP 与 stdio 客户端。分帧、容量限制、安全策略与取消行为可与 Python、Java 逐项对照。
- B：使用官方 `@modelcontextprotocol/sdk`。开发量小，但其传输、重试与进程管理行为不在本仓库控制范围内，难以与参考 SDK 做行为对照。

### D7 浏览器实现（已拍板：A）

- **A（建议）**：`playwright-core` 作为可选同伴依赖。与 Python SDK 同构，登录页探测等行为可直接对照。
- B：直接对接 Chrome DevTools Protocol（与 Java SDK 同构），依赖更少但实现与测试成本更高。

### D8 测试与静态检查工具（已拍板：A）

- **A（建议）**：Vitest、ESLint、Prettier、`tsc --noEmit`。与 `taiyiflow-jssdk` 的工具链一致。
- B：Node 内置测试运行器，依赖少，但本地假服务、覆盖率与监视模式需要更多自行搭建。

### D9 与 `taiyiflow-jssdk` 的关系（已拍板：A）

- **A（建议）**：独立实现，仅复用契约 fixtures，不共享运行时代码。jssdk 面向浏览器，运行环境与安全边界不同。
- B：从 jssdk 抽取共享核心包。可减少重复，但需要先改造 jssdk 并协调其发布节奏。

## 11. 变更记录

| 日期       | 内容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-12-13 | 在本机后端（`7e1c7b1af7`）执行真实平台验收，补齐 `tests/integration/` 的 13 个集成测试文件，覆盖 8.3 的全部检查项，结果登记在 8.3：#1–#10 通过，#11–#13 部分通过或跳过。修复入站模型不接受平台 `null` 可选文本的缺陷（`src/models/run.ts`、`src/models/tool.ts`），并补充契约测试。发现并登记四项平台与后端问题：`clean-executing` 路由被遮蔽、文档解析服务指向外部地址、command 模式 Schedule 超时回报不带时长与错误文本、机器人凭证的 REST 白名单不含通知收件箱。文档站「质量验证与验收」页补充集成测试的运行方式与本次验收记录                                                                                                                                                                                                                                                                                                                                                                                     |
| 2026-12-12 | 文档改为 VitePress 站点，结构对齐 Python SDK 的文档：`docs/handbook.md` 拆分为五个分组的 20 篇页面（内容按 Node 的实际 API 重写，接口名、配置键与默认值对照源码核实），新增本地搜索、导航折叠与图表放大预览；文档契约测试改为覆盖全部页面（导入、链接与锚点、侧栏或导航登记）；新增 `docs:site:dev`、`docs:site:build` 与 `.github/workflows/docs.yml`（推送 GitHub 仓库的 `main` 后发布到 GitHub Pages）。新增根目录 `Makefile`：npm 脚本的同名入口，目标名与 Python SDK 的 Makefile 一致，另有独立的 `make sbom`。页面内容未经真实平台验证，GitHub Pages 发布待使用方推送并启用后验证                                                                                                                                                                                                                                                                                                                               |
| 日期       | 内容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-12-12 | 更新基线为 Python `9bc5dfd`、Java `23d92aa`、后端 `58b3d6b66`（原为 `2fa0d24`、`8ec6e70`、`8006605956`），新增 2.2 登记基线增量的核对结论：文件搜索默认排除目录、重连通知补投只拉未回执、恢复时跳过用户手动暂停的检查点三项 Node 已具备；后端新增的会话列表字段 `paused_session_ids` 随响应原样透传，Python 与 Java 同样未建模。结论来自代码阅读，未重跑测试                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 2026-12-12 | Phase 10 完成（离线）：覆盖率门槛（语句 88%、分支 82%、函数 90%、行 88%）、长期运行测试（`tests/stress`，移植 Python 的 7 个用例）、离线基准（`benchmarks/`，含 `README.md` 与 `RESULTS.md`）、`Dockerfile`、CI 矩阵（Linux/macOS × Node.js 22/24）、依赖审计与密钥扫描、发布脚本 `scripts/release.sh` 落地；新增 `Telemetry` 接口与可选子路径 `taiyiflow-sdk/otel`（`createOtelTelemetry`），`AgentOptions` 与 `DigitalWorkerInit` 增加 `telemetry`，`registerTools` 支持 MCP 调用 Span，新增 `withLogContext` 与 `createJsonLogger` 的异常字段；新增开发手册 `docs/handbook.md` 与由代码生成的 API 参考 `docs/api-reference.md`（`docs:api`、`docs:check`，契约测试核对手册导入）。新增 4.13 登记冻结的可观测性语义、5.13 登记相对 Python 的偏差。基准排查确认文件 Outbox 的写入成本集中在 Node 在 macOS 上的 fsync，不属于算法缺陷。镜像构建、密钥扫描与 CI 矩阵待 CI 环境验证；发布演练与真实平台验收待使用方执行 |
| 2026-12-12 | Phase 9 完成：可选 Chromium 浏览器工具落地，`BrowserRuntime` 注册 18 个 `taiyiflow-in-chrome__` 工具，`BrowserNetworkPolicy`、截图路径限制、`execute_js` 独立开关、登录页探测与 `BrowserSettings` 就位；浏览器能力从子路径 `taiyiflow-sdk/browser` 导出，`playwright-core` 为可选同伴依赖；`TaiyiAgent` 新增 `browser` 选项，Worker YAML 支持 `tools.browser` 段与 `permission-mode`。新增 4.12 登记冻结的语义、5.12 登记相对 Python 的偏差，4.2 补充浏览器入口；修复 IPv6 字面量主机一律被网络策略拒绝的问题，并使远端端点与请求头不再出现在序列化输出中。真实浏览器行为待联调                                                                                                                                                                                                                                                                                                                                       |
| 2026-12-12 | 登记重连通知补投的缺口（**已于同日实施，见下一行**）：后端 `522a57cf6d` 为 `notification.fetch_recent` 新增可选的 `unacked_only`，Java `8ab0c75` 与 Python `1bb3115` 已跟进，Node 的 `requestNotificationPage` 仍只带 `unread_only: true`。回执与已读是后端的两个独立状态，数字人处理通知后只回执、不调用 `markNotificationRead`，因此已处理的通知会在每次重连时被重复补投，积压超过页数上限时最新的通知取不到。待办：请求补 `unacked_only: true` 并保留 `unread_only: true` 兼容不支持该字段的后端，同步断言请求内容的单测，并在 8.3 登记真实平台验证项；Electron 收到通知即回执，无需跟进                                                                                                                                                                                                                                                                                                                           |
| 2026-12-12 | 实施重连通知补投只拉未回执的缺口：`notification.fetch_recent` 在 `unread_only` 之外同时带 `unacked_only: true`，已处理的通知不再在重连时重复补投；保留 `unread_only` 以兼容不支持该字段的后端。真实平台上该字段的过滤效果待联调（8.3 的 #13）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 2026-12-12 | Phase 8 完成：常驻数字员工 `DigitalWorker`、API Key / JWT / persistentToken 认证与加密凭证存储、完整的 `AgentSessionTaskHandler`（取代 `ScheduleTaskHandler`）、`run_subtask` 受控子任务、任务结果对账、审批审计、观测 Hook、YAML 配置、扩展加载、Worker CLI、部署模板与示例落地；新增 4.11 登记冻结的语义、5.11 登记相对 Python 的偏差，4.2 补充 Worker 入口，5.10 中四项「随 Phase 8」的结论已更新；修复 Worker 以空 Flow 构造 Agent 时被拒绝、导致 `SERVER_DEFAULT` 默认 Flow 不可用的问题                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 2026-12-12 | Phase 7 完成：可选协同连接、Schedule 回调插件与工具、任务执行器、平台回报与 Schedule 任务处理器落地；新增 4.10 登记冻结的语义、5.10 登记相对 Python 的偏差，4.2 补充协同与 Schedule 的入口；`TaiyiAgent` 新增 `renameSession`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 2026-12-12 | Phase 6 完成：REST 能力客户端、FlowRun、SKILL、媒体与交互插件、Streamable HTTP 与 stdio MCP 落地；新增 4.9 登记冻结的语义、5.9 登记相对 Python 的偏差，4.2 补充能力客户端、SKILL 与 MCP 的入口；新增运行时依赖 `yaml`、`adm-zip`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 2026-12-12 | Phase 5 完成：执行控制、attach/resume/retry/repeat、断线对账、MANUAL/AUTO 恢复、网络冻结识别、恢复租约、有界 Outbox、死信对账与挂起结果客户端落地；新增 4.8 登记冻结的恢复语义、5.8 登记相对 Java 的偏差，4.2 补充 `recoverReport`、`attachWaiting` 等方法                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 2026-12-12 | Phase 4 完成：插件管理器、工具调度、审批、结果回报、权限门控、命令守卫与 File/Search/Shell 插件落地；新增 4.7 登记冻结的工具链语义、5.7 登记刻意偏差，4.2 补充 `registerTool`；Outbox 移到 Phase 5                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 2026-12-12 | 制定计划，登记基线、协议清单、Phase 0–10 与决策点 D1–D9；落地 AGENTS.md、README.md、LICENSE 等基础文件                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 2026-12-12 | D1–D9 按建议定案（均为 A）；同步第 3、4、10 节与 AGENTS.md                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 2026-12-12 | Phase 3 完成：`TaiyiAgent`、多会话、状态机、有界事件缓冲、Hook 分发与空闲看门狗落地，形成 M1 离线闭环；新增 4.6 登记冻结的会话语义，4.2 的 `createSession` 补充会话级 Hook 参数                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 2026-12-12 | Phase 2 完成：REST、对话 WS、SSE 与 AUTO 协议解析落地；新增 4.5 登记冻结的传输语义与 Node 偏差，5.6 的 `client_type` 与流式事件名定稿                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 2026-12-12 | Phase 1 完成：协议模型、异常层级、配置与 Hook 契约落地；新增 4.4 登记冻结的语义与范围取舍                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 2026-12-12 | Phase 0 完成：工程骨架、契约 fixtures 与 CI 落地；新增 5.6 登记协议核查差异，更正 5.1、5.5；换牌端点归属已由使用方确认                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
