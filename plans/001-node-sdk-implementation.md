# TaiyiFlow Node SDK 实施计划

> 状态：**D1–D9 已于 2026-12-12 按建议定案（均为 A）**；Phase 0 已完成（离线），Phase 1 待实施。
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

| 仓库                  | 基线提交     | 角色         | 说明                                                                     |
| --------------------- | ------------ | ------------ | ------------------------------------------------------------------------ |
| `taiyiflow-pythonsdk` | `2fa0d24`    | 主要移植来源 | 工作区干净；计划 Phase 0–28 全部离线完成，最近一次门禁记录为 1490 passed |
| `taiyiflow-javasdk`   | `8ec6e70`    | 语义仲裁     | 多模块（core/worker/collaboration/plugins/browser/spring-boot-starter）  |
| `taiyiflow-dev`       | `8006605956` | 协议权威     | 路由、schema、事件、关闭码、执行控制与协同封套以此为准                   |
| `taiyiflow-jssdk`     | `5f2c36a`    | 边界参照     | 浏览器前端 SDK（npm 包名 `taiyiflow`，UMD/ESM），与本仓库定位不同，见 D9 |
| `taiyiflow-electron`  | —            | 语义参照     | 执行控制与工具运行时语义的仲裁方，不能越过后端协议                       |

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

## 3. 技术选型与包结构

D1–D9 已于 2026-12-12 按建议定案，下表为定案后的技术选型；决策依据与被否选项见第 10 节。

| 项目       | 定案                                                                        | 决策点 |
| ---------- | --------------------------------------------------------------------------- | ------ |
| 运行时     | Node.js 22 及以上（当前维护中的 LTS）                                       | D2     |
| 语言       | TypeScript，`strict` 全开；源码 ESM，使用 `node:` 协议前缀导入内置模块      | —      |
| 分发       | npm 包，版本从 `0.1.0` 起，0.x 阶段 minor 可含破坏性变更                    | D1     |
| 模块格式   | 仅 ESM（`"type": "module"`），带类型声明的双入口条件导出                    | D2     |
| 包结构     | 单包，按子路径导出可选能力（`/worker`、`/browser`、`/otel`）                | D3     |
| HTTP / SSE | Node 内置 `fetch` 流式读取，自行严格解析 SSE 帧；不引入 HTTP 框架           | —      |
| WebSocket  | `ws`（握手需要自定义 `Authorization` 头）                                   | D5     |
| 数据模型   | `zod` 定义线上 schema，出站字段拼写校验、入站前向兼容                       | D4     |
| 取消与清理 | `AbortSignal` 贯穿取消与超时；资源提供幂等 `close()`，不依赖隐式全局状态    | —      |
| 进程       | `child_process.spawn`，`shell: false`；POSIX 进程组与进程树清理             | —      |
| 凭证加密   | Node 内置 `crypto` 的 AES-256-GCM；主密钥来自环境变量或权限 0600 的密钥文件 | —      |
| 浏览器     | `playwright-core` 作为可选同伴依赖，使用方自备 Chromium                     | D7     |
| MCP        | 自行实现 Streamable HTTP 与 stdio 客户端                                    | D6     |
| 测试       | Vitest；本地假 WS/SSE/REST 服务；`@types/ws` 等类型齐全                     | D8     |
| 静态检查   | `tsc --noEmit`、ESLint（含 `@typescript-eslint` 推荐规则）、Prettier        | D8     |
| 可观测性   | 可注入 logger；OpenTelemetry 作为可选子路径，核心包不依赖                   | —      |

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

| Python / Java                              | Node 目标 API                         | 语义                                           |
| ------------------------------------------ | ------------------------------------- | ---------------------------------------------- |
| `TaiyiAgent(...)` / `TaiyiAgent.builder()` | `new TaiyiAgent(options)`             | 构造时校验必填配置                             |
| `agent.session()` / `newSession()`         | `agent.createSession({ sessionId? })` | 新建隔离会话，可指定 `sessionId`               |
| `chat(...)`                                | `chat(input, options?)`               | 返回 `AsyncIterable<StreamEvent>`              |
| `on_stream()` / `onStream()`               | `onStream()`                          | 注册流 Hook                                    |
| `on_tool()` / `onToolExecution()`          | `onToolExecution()`                   | 注册工具 Hook                                  |
| `on_permission()` / `onPermission()`       | `onPermission()`                      | 注册权限 Hook                                  |
| `on_session()` / `onLifecycle()`           | `onLifecycle()`                       | 注册会话 Hook                                  |
| `pause()` / `cancel()`                     | 同名异步方法                          | 服务端执行控制                                 |
| `attach()` / `resume()`                    | 同名方法，返回事件流                  | 重接原执行或检查点，不主动新建 run             |
| `retry()` / `repeat()`                     | 同名方法，返回事件流                  | 明确创建新 run                                 |
| `approve()` / `deny()`                     | 同名同步方法，返回 `boolean`          | 裁决本地待审批工具；未知或重复回执返回 `false` |
| `interrupt()`                              | 同名方法                              | 仅取消本地执行与流资源                         |
| `wait(timeout=None)`                       | `wait({ timeoutMs?, signal? })`       | 等待会话结束                                   |
| `aclose()` / `shutdown()`                  | `close()`                             | 幂等释放资源                                   |
| `worker.start()` / `aclose()`              | `start()` / `stop()`                  | 明确生命周期与资源所有权                       |
| `flow_adapter=`                            | `flowAdapter`                         | 定制新执行首帧的回调，attach/resume 不经过     |

类名 `TaiyiAgent`、`DigitalWorker`、`AgentSession` 与两份参考 SDK 保持一致，便于跨语言对照。

### 4.3 模型与异常

- 模型至少覆盖 `ChatRequest`、`StreamEvent`、`ToolCall`、`ToolResult`、`RunContext`、`ResumableCheckpoint`、`AgentLoopControlResult`、Worker 任务与身份模型。
- 线上 JSON 严格使用 `input_value`、`session_id`、`run_id` 等后端字段名；未知入站字段保留前向兼容性，出站请求不得静默拼错字段。TypeScript 属性使用 `camelCase`（D4=A），由 `zod` schema 负责与线上字段名的双向映射。
- `StreamEvent.messageText` 只读取文本型 `data.chunk`；错误信息读取 `data.error`。
- 异常层级为 `TaiyiFlowError` 下的 `ConfigurationError`、`TransportError`（含 `AuthenticationError`、`ApiError`、`LicenseError` 及其子类、`StreamClosedError`）、`ProtocolError`、`SessionClosedError`、`SessionConflictError`、`ToolExecutionError`（含 `ApprovalTimeoutError`）、`RecoveryError`（含 `OutboxError`、`ReportConflictError`）。
- `ApiError` 保留 HTTP 状态码及结构化 `detail`/`code`；异常字符串默认不包含 Authorization、凭证头或敏感环境变量。
- 用户取消通过 `AbortSignal` 表达，不转换为 SDK 异常；SDK 内部的超时与协议关闭使用专用异常类，二者不得混淆。

## 5. 协议与行为对齐清单

本节按 Python SDK 已落地的行为登记，Phase 0 须对后端 `8006605956` 逐条复核并把差异登记到本节。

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

| 项                   | 核查结论                                                                                                                                                             | 处理                                                                   |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| 对话路由路径参数     | WS、SSE、非流式与 metadata 路由的路径参数均为 `flow_id_or_name`，接受 Flow ID 或名称                                                                                 | 已更正 5.1；SDK 按路径段编码后原样传递，不解析名称                     |
| 对话 WS 握手鉴权     | 只读取请求头，后端没有 `__TOKEN__` query 的消费方                                                                                                                    | 已更正 5.1                                                             |
| 首帧 `client_type`   | 仅接受 `web`、`device`、`cli`、`desktop`，其他取值被拒绝                                                                                                             | Phase 2 对照 Python 实际取值后定稿                                     |
| 对话 WS 关闭码       | `4000`、`4001`、`4002`、`4003`、`4004`、`4009`、`4029`（session_concurrency_exceeded）与 `1012`；Python `CloseCode` 缺 `4029`                                        | Node 关闭码模型补齐 `4029`                                             |
| 流式事件名           | 未定位到集中的事件名常量；`tool_type` 枚举含 `client_tool`、`mcp_tool`、`built_in`                                                                                   | 以契约 fixtures 为准，Phase 2 实现解析器前逐项定位后端发送点           |
| 协同 WS 握手与封套   | 见 5.5                                                                                                                                                               | 已补充到 5.5                                                           |
| 协同接入凭证         | `X-Taiyi-Principal-Credential`（网关透传）或直连 `Authorization: Bearer tyac-…`；可用于白名单前缀内的 REST，`/run/tool-calls/` 一律拒绝                              | Phase 8 按 REST 白名单设计；工具回填不得使用接入凭证                   |
| 协同 REST            | 没有单条调度运行记录的查询路由；主体路由为列表、`/todos`、`/notices`、`/{id}/notification-policy`（GET、PUT）、`/{id}/credential`（GET、POST）与 `/credential/reset` | 与 Python 一致                                                         |
| 通知列表             | `/client/notifications/recent` 使用 `limit`（1–100，默认 100）、`offset` 与 `tab`，无游标分页                                                                        | Phase 6 按 `limit`/`offset` 实现                                       |
| persistentToken 换牌 | `/xeai/sso/salt` 与 `/xeai/sso` 由慧码至一统一身份认证服务提供，不在 TaiyiFlow 后端仓库内，后端代码无法核查                                                          | Phase 8 按 Python 的 salt → 签名 → `access_token` 流程实现，联调时验证 |

## 6. 分阶段实施

状态取值：待实施 / 进行中 / 待联调 / 已完成。「离线完成」与「待联调」同义（离线退出条件已满足，真实平台验收项待使用方执行）。只有代码、测试和文档均达到退出条件才可标记已完成。

### Phase 0 — 协议核查与工程骨架

- 状态：已完成（离线）。
- 已按第 5 节清单对后端 `8006605956` 复核路由、请求与响应 schema、关闭码与协同封套，差异与处理登记在 5.6。
- 已建立 `package.json`、`tsconfig.json`、子路径导出、Vitest、ESLint、Prettier 配置与 CI 骨架；`npm run check` 为完整质量门禁。
- 已从 Python 仓复制契约 fixtures（`chat_request_full.json`、`stream_events/*.json` 等）到 `tests/fixtures`，作为跨 SDK 共用的协议样本；仓库内保存副本，不在测试运行时读取兄弟仓库。`tests/contract/fixtures.test.ts` 校验样本结构。
- 已准备集成测试的环境变量约定与默认跳过规则（`npm run test:integration`）。
- 退出条件：空包可安装、类型检查与测试命令可执行；空实现不伪装成功；协议差异已记录并消除歧义。

### Phase 1 — 模型、异常、配置与 Hook 契约

- 状态：待实施；依赖 Phase 0。
- 实现协议模型、线上字段映射、事件便捷属性、异常层级与脱敏、Agent 配置校验和四类 Hook。
- 以 Python 与 Java 的 `ChatRequest`、`StreamEvent`、`ToolCall`、`ToolResult`、事件常量、关闭码、Builder 对照测试为样本。
- 冻结 `chat()` 异步迭代语义、Hook 的同步与异步约束、`AbortSignal` 取消语义及会话关闭行为。
- 退出条件：契约 fixtures 往返序列化一致；未知入站字段兼容；敏感数据不会出现在模型或异常的默认字符串中。

### Phase 2 — REST、WS、SSE 与协议解析

- 状态：待实施；依赖 Phase 1。
- 实现 REST 基础客户端、动态 token、401 换牌重试、登录页防御、错误映射、上传下载、对话 WS、SSE、AUTO 协议解析及有界超时。
- 覆盖分片 WS 文本、错误 JSON、SSE 多行 data、连接失败回退、取消时连接关闭、base URL 与路径编码、令牌脱敏。
- 退出条件：传输单测无真实网络依赖；所有连接可取消且资源释放；WS 不提供工具结果回传旁路。

### Phase 3 — TaiyiAgent、多会话与最小可用版本

- 状态：待实施；依赖 Phase 2。
- 实现 `TaiyiAgent`、`AgentSession`、会话管理器、RunContext、状态机、事件缓冲、Hook 分发、等待与幂等关闭。
- 完成 `minimal` 与 `multi-session` 示例，验证多会话并行、会话隔离、独立取消、慢消费者与 agent 关闭。
- 形成 **M1：核心对话可用**，只声明此里程碑已覆盖的能力。
- 退出条件：核心单测通过；最小示例只依赖三个环境变量；真实平台最小对话由使用方联调确认后才标记完成。

### Phase 4 — 工具调度、审批与内置插件

- 状态：待实施；依赖 Phase 3。
- 实现插件管理器、工具调度器、执行上下文、权限策略、审批代理与工具结果 REST 回报。
- 移植 File、Search、Shell、后台进程管理、高危命令守卫与权限门控，完成 workspace 限制、白名单、输出限制、取消和清理测试。
- 完成工具接管、拒绝、ASK 超时、Hook 修改、重复审批、回报失败等测试及示例。
- 退出条件：Python 与 Java 的调度、审批、插件、Outbox 关键用例均有对照；危险默认配置失败关闭。

### Phase 5 — 执行控制、恢复、Outbox 与挂起

- 状态：待实施；依赖 Phase 4。
- 实现 pause/cancel/attach/resume/retry/repeat、检查点发现、断线对账、MANUAL/AUTO 恢复、网络冻结识别与有界 Outbox。
- 实现工具挂起链路：挂起回报、检查点终态三态、`run_snapshot` 恢复语义、回填/查询/投票客户端、外部系统回填入口。
- 覆盖多轮会话、断线、重连、执行丢失、不确定工具副作用、补偿重报、损坏记录隔离和重启补传。
- 退出条件：任何恢复路径都不会把「状态未知」当成「可安全重放」；恢复测试可证明不重复执行工具。

### Phase 6 — REST 能力全集、SKILL、媒体与 MCP

- 状态：待实施；依赖 Phase 2、4。
- 完成会话、技能、记忆、配置、文件、定时任务、协同任务、MCP server、Flow 元数据与 FlowRun、通知、主体等客户端，统一鉴权、结构化错误与单操作最多一次 401 换牌重试。
- 实现 SKILL 来源、供应、解析、同步与平台技能包；媒体理解与文档、图片工具。
- 实现 Streamable HTTP MCP 与 stdio MCP 的生命周期、分帧、JSON-RPC 关联、工具注册、安全策略、容量限制和取消清理；注册后统一进入插件管理与工具调度链。
- 退出条件：能力端点与后端核查一致；MCP 取消不隐式重放 `tools/call`，敏感配置不持久化。

### Phase 7 — 协同连接与 Schedule

- 状态：待实施；依赖 Phase 4、6。
- 实现显式 `start()` 的可选协同连接、握手、ready 后补投、心跳与静默检测、有界退避重连、任务与取消事件、通知回执、Schedule 插件与工具。
- 覆盖 schedule 创建与更新链路、执行侧路由（prompt/command）、timeout 预算与终态、断连阶梯恢复、取消与取消补投、WS 优先的终态回报。
- 退出条件：Python 与 Java 的协同协议、协同插件、Schedule 插件关键用例均有对照；默认构造 Agent 不建立协同 WS。

### Phase 8 — DigitalWorker、认证与受控子任务

- 状态：待实施；依赖 Phase 5–7。
- 实现 Worker SPI、身份校验与登记、任务路由与串行调度、状态回报、审批审计、恢复对账、观测 Hook、显式暂停与恢复。
- 实现 API Key、JWT、persistentToken 认证，401 换牌，独立加密凭证存储，instance、state 与 workspace 隔离。
- 实现受控子任务、能力快照、MCP resolver、本地与远程投递、取消与超时、创建不确定性下的只读对账。
- 实现接入凭证（`tyac-`）、主体身份注入、todo 派发、通知回调与任务结果只读对账。
- 提供 YAML 配置、扩展动态加载、Worker CLI、Worker 示例与最小部署说明；配置只引用环境变量名称，不写入真实密钥。
- 形成 **M3：数字员工能力对齐候选版**。
- 退出条件：Python 与 Java 的 Worker 运行时、任务执行、认证、子任务关键用例均有对照；真实平台任务、审批、恢复由使用方联调确认。

### Phase 9 — 浏览器（可选能力）

- 状态：待实施；依赖 Phase 4。
- 实现 Chromium 运行时、网络策略、文件安全、登录页探测与设置；作为可选子路径单独导出。
- 退出条件：未安装浏览器依赖时核心包可正常导入与使用；网络策略与登录页探测有对照测试。

### Phase 10 — 发布质量与验收

- 状态：待实施；依赖 Phase 3–9。
- 文档：中文开发手册（快速开始、会话、Hook、插件、技能、MCP、执行控制、数字员工、协同、部署、协议参考、故障排查、从 Java/Python 迁移）与 API 参考。
- 工程：Dockerfile 与部署样例、CI 矩阵（Linux/macOS，Node.js 22 与 24）、密钥扫描与依赖审计、发布脚本；发布流水线凭证使用 CI 密钥，不写入仓库。
- 质量：覆盖率门槛、长期运行测试、离线基准（事件吞吐、工具调度、会话并发、Outbox）。
- 可观测性：结构化日志辅助与可选 OpenTelemetry。
- 在干净目录安装打包产物（`npm pack`）并运行最小离线冒烟。
- 由使用方在目标部署平台安装运行，并完成真实后端和第三方系统验收。
- 退出条件：发布物可全新安装；公开 API、文档、测试和实际行为一致；已知限制明确列出。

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

| #   | 检查项                                          | 对应 Python 联调项 |
| --- | ----------------------------------------------- | ------------------ |
| 1   | 最小 WS 对话与 SSE 模式                         | #1                 |
| 2   | 多会话并行和单会话取消                          | #2                 |
| 3   | 工具接管、写操作审批、拒绝和超时                | #3                 |
| 4   | pause/attach/resume/retry/repeat                | #4                 |
| 5   | 工具挂起回填与恢复续跑                          | #15                |
| 6   | 协同任务接收、回报、断线重连与对账              | #5                 |
| 7   | Worker 身份、认证换牌、审批审计与重启恢复       | #6                 |
| 8   | Schedule 路由、command 模式、timeout 终态与取消 | #16、#20           |
| 9   | 网关登录页与重定向触发的凭证失效重试            | #21、#27           |
| 10  | 接入凭证、todo 派发、通知回调与结果对账         | #22、#23、#28、#29 |
| 11  | 媒体 Flow、Streamable HTTP MCP、浏览器工具      | #12–#14            |
| 12  | 授权拒绝的识别与不重试                          | #11                |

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

| 日期       | 内容                                                                                                                   |
| ---------- | ---------------------------------------------------------------------------------------------------------------------- |
| 2026-12-12 | 制定计划，登记基线、协议清单、Phase 0–10 与决策点 D1–D9；落地 AGENTS.md、README.md、LICENSE 等基础文件                 |
| 2026-12-12 | D1–D9 按建议定案（均为 A）；同步第 3、4、10 节与 AGENTS.md                                                             |
| 2026-12-12 | Phase 0 完成：工程骨架、契约 fixtures 与 CI 落地；新增 5.6 登记协议核查差异，更正 5.1、5.5；换牌端点归属已由使用方确认 |
