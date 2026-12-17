# 智能体与会话

`TaiyiAgent` 是 SDK 的主入口：一个实例绑定一个平台 Flow，持有连接、凭证、工具与权限配置，并负责所有会话的生命周期。`AgentSession` 表示一个独立的对话会话，提供流式对话、执行控制与审批裁决。SDK 只提供 Promise 与 `AsyncIterable` 原生 API，取消通过 `AbortSignal` 表达。

适用场景：后台服务或 CLI 需要用 Node.js 驱动平台上的智能体，流式读取回答，让模型调用本地工具（文件、搜索、Shell、自定义工具），并在断线、暂停或工具结果未送达时以可对账的方式恢复。如果你的需求是常驻接单的「数字员工」，请直接看[数字员工](digital-worker.md)；本页讲的是主动调用型的 Agent/Session API。

## 概念模型

```mermaid
flowchart LR
    A["TaiyiAgent<br/>一个实例 = 一个 Flow"] --> S1["AgentSession<br/>独立会话与状态机"]
    A --> S2["AgentSession<br/>..."]
    S1 --> Q["有界事件队列<br/>容量 eventQueueSize"]
    S1 --> R["RunContext<br/>runId / checkpointId / 请求快照"]
    S1 --> P["审批等待<br/>approve / deny"]
    Q --> C["调用方<br/>for await (const event of stream)"]
    S1 -->|"首帧请求"| T["平台<br/>WS 或 SSE"]
    T -->|"message / client_tool / close"| Q
    S1 -->|"工具结果 REST 回报"| T
```

| 对象                   | 作用                 | 关键事实                                                                                              |
| ---------------------- | -------------------- | ----------------------------------------------------------------------------------------------------- |
| `TaiyiAgent`           | 配置与资源所有者     | 绑定一个 Flow；`createSession()` 创建会话；`close()` 中断全部会话并关闭插件与 REST 客户端             |
| `AgentSession`         | 一个会话的状态机     | 持有 `sessionId`、`state`、`runContext`、事件队列与审批登记；同一时刻只承载一个活跃 run               |
| run                    | 平台上的一次执行     | 由 `runId` 标识。`chat()`/`retry()`/`repeat()` 创建新 run；`attach()`/`resume()` 只是重新接回已有 run |
| 事件流 `SessionStream` | 单一异步迭代器       | 由会话的后台生产任务填充；Hook 只是观察者，不与 `for await` 竞争消费                                  |
| 检查点 checkpoint      | 平台持久化的可续跑点 | 由平台在暂停、工具挂起、网络冻结时创建；`resume(checkpoint)` 从它续跑而不重发输入                     |
| `RunContext`           | 会话内的运行上下文   | 记录 `runId`、`checkpointId`、最近一次输入与请求选项快照，供恢复与 retry/repeat 复用                  |

理解这些对象的关系后，下面两件事最容易被误解，先说明：

- **会话状态由 SDK 与平台共同决定**。本地 `session.state` 是 SDK 对「本地连接 + 平台已确认事实」的综合判断；流结束不等于执行完成（见[会话状态](#会话状态)）。
- **工具在你的进程里执行，结果经 REST 回报平台**。模型决定调用什么工具，SDK 负责权限检查、执行、回报；回报失败不会重跑工具，而是进入 Outbox 补传（见[执行控制与恢复](execution-control.md#工具结果-outbox)）。

## 创建 TaiyiAgent

```ts
import { TaiyiAgent } from "taiyiflow-sdk";

const agent = new TaiyiAgent({
  baseUrl: process.env["TAIYIFLOW_BASE_URL"]!,
  apiKey: process.env["TAIYIFLOW_API_KEY"]!,
  flowId: process.env["TAIYIFLOW_FLOW_ID"], // 省略时用服务端默认 Flow
});

try {
  const session = agent.createSession();
  for await (const event of session.chat("用三句话介绍这个 Flow 能做什么")) {
    if (event.messageText !== undefined) {
      process.stdout.write(event.messageText);
    }
  }
  process.stdout.write("\n");
} finally {
  await agent.close();
}
```

推荐用 `try/finally` 保证 `await agent.close()` 一定被调用，否则在途会话、工具子进程与连接不会被清理。`close()` 的顺序是：中断全部已登记会话 → 等待后台的检查点补传任务结束 → 关闭插件 → 关闭 REST 客户端。重复调用是幂等的；关闭后再调用 `agent.createSession()` 抛出 `ConfigurationError`。

### 连接与身份

| 参数                | 类型                                      | 默认值          | 说明                                                                                                                |
| ------------------- | ----------------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------- |
| `baseUrl`           | `string`                                  | 必填            | 平台地址，必须是绝对的 http(s) URL，末尾的 `/` 会被去掉                                                             |
| `apiKey`            | `string \| undefined`                     | 无              | 静态 API Key                                                                                                        |
| `accessToken`       | `() => string \| Promise<string>`         | 使用 `apiKey`   | 动态令牌函数，每次 REST 请求、每次 WS 握手都会重新调用以取得最新值；提供时优先于 `apiKey`                           |
| `credentialHeaders` | `Record<string, string>`                  | 无              | 附加到每个请求与 WS 握手的凭证头；日志与异常输出中会被脱敏                                                          |
| `flowId`            | `string \| undefined`                     | 服务端默认 Flow | 显式值优先；省略时在首次执行前读取 `/api/v1/config` 的 `default_flow_id`。空白字符串直接抛出 `ConfigurationError`   |
| `clientId`          | `string`                                  | 随机 UUID       | 客户端标识，写入首帧与执行控制请求；只在当前进程内有效，不写入磁盘                                                  |
| `deviceId`          | `string`                                  | 回退为 clientId | 设备标识                                                                                                            |
| `clientType`        | `"web" \| "device" \| "cli" \| "desktop"` | `"device"`      | 首帧客户端类型；请求里显式给出的 `clientType` 优先于该值                                                            |
| `timeoutMs`         | `number`                                  | `30000`         | REST 请求超时                                                                                                       |
| `connectTimeoutMs`  | `number`                                  | `10000`         | WebSocket 握手超时                                                                                                  |
| `onUnauthorized`    | `() => Promise<void>`                     | 无              | REST 收到 401 或网关登录页时触发一次，回调应刷新 `accessToken` 的来源；之后最多重试一次，仍是 401 则抛出 `ApiError` |
| `logger`            | `Logger`                                  | 不输出          | 接收 SDK 日志，库代码不调用 `console`                                                                               |
| `telemetry`         | `Telemetry`                               | 无              | 接收追踪与指标；`taiyiflow-sdk/otel` 子路径把它适配到 OpenTelemetry，见[可观测性](observability.md#opentelemetry)   |

### 会话与流

| 参数                        | 类型                                      | 默认值     | 说明                                                                                                                  |
| --------------------------- | ----------------------------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------- |
| `maxSessions`               | `number`                                  | `100`      | 同时登记在 Agent 上的会话上限；会话落终态或进入 `paused`/`suspended`/`disconnected` 后从登记表移除并释放名额          |
| `maxSessionConcurrency`     | `number \| undefined`                     | 服务端配额 | 显式并发执行上限，`>= 0`；`0` 阻止新对话。未设置时使用 `/api/v1/config` 的 `client_max_session_concurrency`（缺省 3） |
| `eventQueueSize`            | `number`                                  | `256`      | 单会话有界事件队列容量，必须为正                                                                                      |
| `streamProtocol`            | `"auto" \| "sse" \| "websocket"`          | `"auto"`   | 流式协议                                                                                                              |
| `streamIdleTimeoutMs`       | `number`                                  | `1200000`  | 流空闲看门狗，单位毫秒；`0` 关闭空闲检查                                                                              |
| `toolExecutionTimeoutMs`    | `number \| undefined`                     | 自动推导   | 工具执行期；仅在大于推导值时生效                                                                                      |
| `recoveryPolicy` 等恢复参数 | 见[断线恢复与 Outbox](#断线恢复与-outbox) |            |                                                                                                                       |

**协议选择**：`"auto"` 读取服务端 `/api/v1/config` 的 `stream_protocol`，解析结果缓存在 Agent 内；读取失败或值未知时回落 WebSocket。auto 模式下 WebSocket **建连失败**会回退到 SSE；回退只发生在流尚未建立时，已建立的执行不会在活跃流中切换协议并重复启动。显式配置 `"sse"` 或 `"websocket"` 时不读取服务端配置，也不回退。

**流空闲看门狗**：每个流建立时启动一个超时计时，默认 1200000 毫秒（20 分钟）内没有任何入站事件（含心跳）即以 `StreamIdleTimeoutError` 结束本次执行。工具事件到达后，计时切换为工具执行期，派发结束后切回空闲期。工具执行期按 `max(31 分钟, 已注册工具最大时长 + 60 秒)` 推导；`registerTool(name, handler, { maxExecutionTimeMs })` 用于声明自定义工具时长。超时后：`"manual"` 恢复策略下会话置为 `error`，`"auto"` 走正常恢复链路。

**会话并发守卫**：只在 `chat()` 入口计数处于执行态的会话（`connecting`、`streaming`、`tool_calling`、`pausing`、`paused`、`resuming`、`restarting`），达到上限抛出 `SessionConflictError`。`resume()`、`attach()`、`retry()`、`repeat()` 与自动恢复不计入。上限取显式 `maxSessionConcurrency`，否则取已缓存的 `/api/v1/config` 配额。由于 `chat()` 是同步方法，不能为了拉取配置而阻塞，冷启动（配置尚未读取）的第一个会话先放行；配置读取后，从第二个并发会话起在流建立前复核（读取失败回落为不限）。另外，多个执行态会话同时运行时 SDK 只记录一条告警，不阻止执行：并行会话写同一工作区可能互相覆盖文件。

**`/api/v1/config` 缓存**：成功结果永久缓存；失败进入 30 秒的负缓存，期间重复请求直接抛出同一异常，之后重试。`await agent.getServiceConfig({ refresh: true })` 强制刷新。返回的 `ServiceConfig` 常用访问器：

| 访问器                        | 返回                                                                          |
| ----------------------------- | ----------------------------------------------------------------------------- |
| `clientMaxSessionConcurrency` | 缺失或非法时为 `3`；显式 `0` 与负值原样返回，守卫把负值视为不限               |
| `maxParallelismSubtask`       | 缺失或非法为 `undefined`；`0` 表示禁用 `run_subtask`                          |
| `agentAutoLoopMaxRounds`      | 非负整数，`0` 是有效值                                                        |
| `maxInputTokens`              | 正整数；服务端权威，仅作访问器不下发                                          |
| `supportSuspend`              | 仅当 `feature_flags.support_suspend` 为 `true` 时为 `true`                    |
| `license`                     | 授权摘要；预检用法见[执行控制与恢复](execution-control.md#license-授权硬限制) |

### 权限与工具

| 参数                                                   | 类型                                           | 默认值                | 说明                                                                                     |
| ------------------------------------------------------ | ---------------------------------------------- | --------------------- | ---------------------------------------------------------------------------------------- |
| `permissionPolicy`                                     | `"confirm" \| "auto" \| "readonly"`            | `"confirm"`           | 三档权限策略，见[钩子体系与权限审批](hooks.md#三档策略)                                  |
| `permissionSettings`                                   | `PermissionSettings \| PermissionSettingsInit` | 按策略生成            | 细粒度规则与写确认；未传时按 `permissionPolicy` 生成                                     |
| `permissionHook`                                       | `PermissionHook`                               | 内置 `PermissionGate` | 替换默认的策略入口；此时 `permissionPolicy` 只决定哪些工具进入工具目录                   |
| `permissionHooks`                                      | `readonly PermissionHook[]`                    | 空                    | 默认策略之后追加的权限 Hook                                                              |
| `permissionTimeoutMs`                                  | `number`                                       | `300000`              | 本地 ASK 等待超时，必须非负；`0` 表示永不超时                                            |
| `workspace`                                            | `string`                                       | 当前工作目录          | File/Search/Shell 的工作区根目录，支持 `~`                                               |
| `allowedShellCommands`                                 | `readonly string[]`                            | 空                    | Shell 可执行命令白名单，默认拒绝一切命令                                                 |
| `shellCommandTimeoutMs`                                | `number`                                       | `30000`               | 前台 Shell 命令超时，必须为正                                                            |
| `enableBuiltinTools`                                   | `boolean`                                      | `true`                | 注册内置 Shell、File、Search 等工具                                                      |
| `enableMediaTools`                                     | `boolean`                                      | 跟随内置工具          | 独立控制媒体理解工具                                                                     |
| `userInteractionHandler`                               | `UserInteractionHandler`                       | 无                    | 传入后注册 `ask_user`，见[插件](plugins.md)                                              |
| `enableRequestUserAction`                              | `boolean`                                      | `false`               | 注册 `request_user_action`，见[插件](plugins.md#request-user-action)                     |
| `toolHooks`                                            | `readonly ToolExecutionHook[]`                 | 空                    | 全局工具 Hook                                                                            |
| `skillSupplier` / `skillManager` / `defaultSkillNames` | 见[技能](skills.md)                            | 无 / 无 / 空          | 技能供应与默认发送全文的技能；`skillSupplier` 需与 `skillManager` 同时给出才注册技能工具 |
| `browser`                                              | `BrowserSettingsInput`                         | 禁用                  | 可选 Chromium 配置，见[浏览器](browser.md)                                               |

自定义工具用 `agent.registerTool(name, handler, { definition, maxExecutionTimeMs })` 注册，返回 Agent 自身以便链式调用。只有传入 `definition` 的工具才会声明给平台：

```ts
import {
  TaiyiAgent,
  toolDefinition,
  type ToolExecutionContext,
  type ToolResult,
} from "taiyiflow-sdk";

const agent = new TaiyiAgent({
  baseUrl: process.env["TAIYIFLOW_BASE_URL"]!,
  apiKey: process.env["TAIYIFLOW_API_KEY"]!,
  flowId: process.env["TAIYIFLOW_FLOW_ID"],
  enableBuiltinTools: false,
});

function businessLookup(_context: ToolExecutionContext, call: { id: string }): ToolResult {
  return { toolCallId: call.id, success: true, result: { source: "local" } };
}

agent.registerTool("business_lookup", businessLookup, {
  definition: toolDefinition("business_lookup", "查询本地业务数据", {
    keyword: { type: "string" },
  }),
  maxExecutionTimeMs: 120_000,
});
```

处理器的第二个参数是 `ToolCall`，结果用 `ToolResult` 表达：成功为 `{ toolCallId, success: true, result }`，失败为 `{ toolCallId, success: false, error }`。工具执行链、三档策略的差异与本地 ASK 的行为见[钩子体系与权限审批](hooks.md)。

### 断线恢复与 Outbox

| 参数                         | 类型                   | 默认值      | 说明                                                                        |
| ---------------------------- | ---------------------- | ----------- | --------------------------------------------------------------------------- |
| `recoveryPolicy`             | `"manual" \| "auto"`   | `"manual"`  | 断线后由调用方处理，或由 SDK 自动对账                                       |
| `recoveryMaxAttempts`        | `number`               | `2`         | 自动恢复最大尝试次数，必须为正                                              |
| `recoveryMinBackoffMs`       | `number`               | `500`       | 恢复退避下限                                                                |
| `recoveryMaxBackoffMs`       | `number`               | `5000`      | 恢复退避上限，不得小于下限                                                  |
| `autoRestartOnExecutionLoss` | `boolean`              | `true`      | 仅在确认执行丢失、本次 run 未出现过工具调用且无副作用不确定时允许安全 start |
| `resumeEstablishTimeoutMs`   | `number`               | `60000`     | resume/attach 建流后等待首个流事件的超时，`0` 禁用；超时按可恢复错误退避    |
| `stateDirectory`             | `string`               | 未设置      | 启用文件 Outbox（写入 `<stateDirectory>/report-outbox`）；与 `outbox` 互斥  |
| `outbox`                     | `InMemoryReportOutbox` | 内存 Outbox | 注入自定义的有界结果 Outbox                                                 |

恢复决策顺序、检查点与补传细节见[执行控制与恢复](execution-control.md)。

### 请求默认值与 flowAdapter

| 参数              | 类型                                                 | 默认值     | 说明                                           |
| ----------------- | ---------------------------------------------------- | ---------- | ---------------------------------------------- |
| `requestDefaults` | `RequestDefaultsInput`                               | 全部未设置 | Agent 级首帧请求默认值，只填充请求中为空的字段 |
| `flowAdapter`     | `(request: ChatRequest) => ChatRequest \| undefined` | 无（关闭） | 新执行请求的定制回调，见下文                   |

`requestDefaults` 可覆盖 `requestType`、`inputType`/`outputType`（默认 `"chat"`）、`model`、`reasoning`、`internetSearch`、`knowledgeScopes`/`knowledgeDocs`、`autoLoopEnabled`（默认 `false`）、`autoLoopMaxRounds`、`imageGeneration`（默认 `"auto"`）、`groupId`、`relationSessions`、`agentAppId`/`agentAppOwnerId`、`clientContextDir`、`longTermMemoryEnabled` 与 `crossSessionMemoryEnabled`：

```ts
import { ImageGeneration, TaiyiAgent } from "taiyiflow-sdk";

const agent = new TaiyiAgent({
  baseUrl: process.env["TAIYIFLOW_BASE_URL"]!,
  apiKey: process.env["TAIYIFLOW_API_KEY"]!,
  flowId: process.env["TAIYIFLOW_FLOW_ID"],
  requestDefaults: {
    model: process.env["TAIYIFLOW_MODEL"],
    reasoning: true,
    imageGeneration: ImageGeneration.OFF,
    relationSessions: ["session-a", "session-b"],
  },
});
```

- 默认值只填充未设置的字段，调用方显式传入的值始终优先。
- `imageGeneration` 为 `"auto"` 时不发送字段（由服务端决定）；`"on"`/`"off"` 发送显式布尔值。
- `relationSessions` 在配置层校验：空白条目或去重后超过 5 个直接抛出 `ConfigurationError`；请求层再去空白、按序去重并截断到 5 个。
- `retry()`、`repeat()` 与执行丢失后的安全 restart 复用首轮请求的选项快照，之后修改默认值不会导致重发漂移；`attach()`/`resume()` 不重发请求选项。
- `autoLoopEnabled: true` 且未显式指定 `autoLoopMaxRounds` 时，首帧装配回落服务端 `/api/v1/config` 的 `agent_auto_loop_max_rounds`；配置不可用时保持未指定，不阻断对话。
- SDK 不自动加载项目指令文件；需要时在请求对象的 `clientInstructions` 字段中直接给出，该字段会随选项快照被 retry/repeat 复用。
- 每次新发起对话时，SDK 以 `tweaks.taiyiflow_environment` 随首帧发送「客户端环境」（操作系统、CPU 架构、会话工作目录、`执行目标: client`，以及进程内探测一次的 PATH 上的 node、python3、rg、uv 版本），格式与桌面端一致；`clientKind` 选项（`assistant` / `agentbot` / `text`）给出时追加 `客户端类型` 一行，后台 Worker 按凭证形态自动传入（主体凭证为 `assistant`，人类账号为 `text`，其余为 `agentbot`，可用 `collaboration_client_type` 覆盖）。调用方自带的同名键会被覆盖，`attach`/`resume` 不发送。

#### flowAdapter 请求定制

`flowAdapter` 是可选的同步回调，在每次**新执行**请求出站前调用：`chat()`、`retry()`、`repeat()` 与执行丢失后的安全 restart。`attach()`/`resume()` 的恢复请求不经过定制。

```ts
import type { ChatRequest } from "taiyiflow-sdk";

function adapter(request: ChatRequest): void {
  // 就地修改：此时 requestDefaults 已应用，定制值优先于默认值。
  request.groupId = process.env["TAIYIFLOW_GROUP_ID"];
}
```

- 调用时序：`requestDefaults` 应用之后、客户端身份与 `executionMode = "start"` 装配之前；回调内看到的 `executionMode` 尚未赋值。
- 返回 `undefined`（或无返回值）保留原请求，就地修改生效；返回 `ChatRequest` 则替换请求，其 `sessionId` 会被重新固定为当前会话；返回其他类型抛出 `ConfigurationError`。
- 回调异常直接向调用方传播，请求不会发出。回调应保持轻量同步，不做阻塞 IO。
- 定制只改首帧请求字段，不改变工具权限、审批与回报链。

## 一次对话的内部时序

`session.chat()` 是同步方法，它只完成请求装配并返回 `SessionStream`；执行立即开始，连接、读取与状态迁移在 SDK 的后台任务里进行，调用方通过 `for await` 从队列取事件。

```mermaid
sequenceDiagram
    participant C as 调用方
    participant S as AgentSession
    participant P as SDK 后台任务
    participant T as 平台
    participant D as 工具派发
    C->>S: session.chat("...")
    S-->>C: SessionStream
    S->>P: 启动后台任务
    P->>T: 建立 WS 或 SSE，发送首帧
    T-->>P: message / heartbeat / client_tool / close
    P->>S: 更新 RunContext，调用流 Hook
    P->>S: 事件放入有界队列
    S-->>C: for await 取出事件
    P->>D: 工具事件并发派发（不阻塞读流）
    D->>T: 权限检查、执行工具、REST 回报结果
    T-->>P: close
    S-->>C: 事件流结束，状态落 done / paused / suspended / disconnected
```

首帧请求由以下步骤装配：填入 `sessionId` → 应用 `requestDefaults` → 调用 `flowAdapter` → 写入 `clientId`/`deviceId`/`clientType` → 设 `executionMode = "start"` → 解析 Flow 并装配本地工具绑定（`availableTools` 与 `clientMcpServers`）与技能包 → 建立连接。首帧之后服务端不再读取对话 WebSocket，所有后续交互（工具结果、暂停、取消）都走 REST。

## AgentSession API

### 创建会话与对话

```ts
const session = agent.createSession(); // 本地生成随机 sessionId
const named = agent.createSession({ sessionId: "session-1" }); // 重复登记同一 id 抛出 SessionConflictError

// 字符串消息，可附带请求参数
const stream = named.chat("总结附件", {
  tweaks: { temperature: 0.2 },
  files: ["/server/upload/report.pdf"],
  requestType: "agent",
});

// 或者传入完整的请求对象（属性使用 camelCase）
const stream2 = named.chat({ inputValue: "生成摘要", requestType: "ask" });

for await (const event of stream2) {
  // 消费事件
}
```

`chat(message, options?)` 的 `message` 也可以是一个 `ChatRequest` 对象；此时不能再传 `tweaks`、`files` 或 `requestType`，否则抛出 `ConfigurationError`。传入的请求对象会被复制，`sessionId` 固定为当前会话；属性名拼错或含有未知属性同样抛出 `ConfigurationError`。

`chat()` 只允许在 `idle`、`done`、`cancelled`、`interrupted`、`error`、`disconnected` 状态下调用；会话正在执行时再次调用抛出 `SessionConflictError`。需要续接已有执行请用 `attach()`/`resume()`，需要重做请用 `retry()`/`repeat()`（见[执行控制与恢复](execution-control.md)）。

同一会话多轮 `chat()` 会复用 `sessionId`，平台侧以此保留对话历史；`agent.createSession()` 新建的会话彼此隔离。

### 读取事件流

`StreamEvent` 有三个字段：`event`（事件名字符串）、`data`（负载）与 `extra`（未识别的字段）。常用判断属性：

| 属性 / 方法                                                          | 含义                                                                                                                       |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `messageText`                                                        | 文本型 `message` 事件的文本片段，否则为 `undefined`；只应从这里提取回答文本                                                |
| `isMessage` / `isHeartbeat` / `isError` / `isClose`                  | 事件类型判断                                                                                                               |
| `isSplitAssistantMessage`                                            | `message` 事件且 `data.split_assistant_message == true`：上一条 AI 消息到此结束，后续 chunk 属于新消息；该事件本身不带文本 |
| `isTool`                                                             | `tool_call`、`client_tool`、`mcp_tool`、`built_in` 四类之一                                                                |
| `errorMessage` / `errorType`                                         | `error` 事件的 `data.error` 与 `data.type`                                                                                 |
| `messageName`                                                        | 命名控制消息的 `data.name`，如 `run_snapshot`、`agent_loop_waiting`                                                        |
| `isCheckpointCreated` / `checkpointPauseReason` / `checkpointStatus` | 检查点创建消息的识别与字段                                                                                                 |
| `isType(eventType)`                                                  | 与 `EventType` 常量比较事件类型                                                                                            |

事件名共 11 个（`message`、`heartbeat`、`error`、`close`、`custom`、`bytes`、`tool_call`、`file_written`、`client_tool`、`mcp_tool`、`built_in`），完整说明见[传输协议参考](protocol.md#事件封套与-11-类事件)。其中只有 `client_tool`、`mcp_tool`、`built_in` 会由 SDK 在本地派发执行；`tool_call` 是平台侧工具调用的通知，SDK 只透出。

**队列与背压**。每个会话有一个容量为 `eventQueueSize`（默认 256）的有界队列：

- 队列满时，入队会先丢弃队列中的一条心跳给新事件腾位；`session.droppedHeartbeats` 记录被丢弃的心跳数。心跳可丢，业务事件不丢。
- 没有心跳可丢时，生产者等待，不再从网络读取——这就是背压。消费者读得慢，平台侧的事件会在连接缓冲里等待，不会在本地无限堆积。
- 中断需要投递结束标记时，若队列已满且没有心跳可丢，会替换掉队列中最旧的一条事件并记录一条告警，以保证结束标记一定送达。

**错误如何到达调用方**。`error` 事件会被正常放入队列供读取，同时会话记住它作为终态错误；流随后结束时，会话置为 `error` 并把异常从事件流抛出：`data.type = "license_expired"` 抛出 `LicenseExpiredError`，其他抛出 `ProtocolError`。如果服务端在 `error` 之后直接以错误关闭码断开，调用方看到的会是 `StreamClosedError`。流 Hook 的 `onError` 总会先于异常收到通知。

**中途退出的后果**。在 `for await` 中 `break` 不会停止任何东西：后台任务继续读流、工具继续执行、结果继续回报，直到队列填满后生产者等待。`stream.close()` 等价于 `session.interrupt()`，只中断本地资源，平台上的 run 不会被取消。要真正停止执行，必须显式调用 `await session.cancel()`；只想停下来稍后续跑，调用 `await session.pause()`。

### 执行控制

| 方法                            | 作用范围      | 语义                                                                                                      |
| ------------------------------- | ------------- | --------------------------------------------------------------------------------------------------------- |
| `pause()`                       | 服务端 + 本地 | 请求服务端暂停当前 run，会话进入 `pausing`，服务端确认后落为 `paused`；确认后停止在途工具并丢弃其迟到结果 |
| `cancel()`                      | 服务端 + 本地 | 请求服务端取消当前 run 并清理本地流资源，落为 `cancelled`                                                 |
| `attach()`                      | 服务端        | 重接原 run 的事件流，不创建新执行，也不重放已经发出的事件                                                 |
| `resume(checkpoint?)`           | 服务端        | 从可续跑 checkpoint 续跑，不创建新执行；省略参数时自动查找可用检查点，找不到抛出 `RecoveryError`          |
| `retry()`                       | 服务端        | 创建新 run：平台已持久化时发送「请继续完成上面的任务」，否则重发上一条输入                                |
| `repeat()`                      | 服务端        | 创建新 run，复用上一轮输入重做一遍；会话处于 `paused` 或 `suspended` 时先取消旧 run                       |
| `interrupt()`                   | 仅本地        | 取消本地执行与流资源，落为 `interrupted`；对 `paused`/`suspended` 会话不改变状态                          |
| `attachWaiting(runId)`          | 服务端        | 重启后被动接管平台确认处于等待状态的 run，不打开事件流；之后仍可 `cancel()`                               |
| `recoverReport(entry)`          | 服务端        | 仅重交已保存的检查点结果，不重新执行工具；只允许 `idle` 会话调用                                          |
| `wait({ timeoutMs?, signal? })` | 本地          | 等待当前流结束；超时返回 `false`，结束返回 `true`，没有活跃流时直接返回 `true`                            |
| `close()`                       | 本地          | 中断会话、停止该会话的后台进程、触发会话 Hook 的 `onClose`；幂等                                          |

`chat()`、`attach()`、`retry()` 同步返回 `SessionStream`；`resume()`、`repeat()`、`pause()`、`cancel()` 返回 Promise。`pause()` 与 `cancel()` 的返回值是平台回执，包含 `sessionId`、`runId`、`status` 与 `checkpointId`。各操作的前置状态、时序与恢复决策见[执行控制与恢复](execution-control.md)。

### 审批、状态与等待

```ts
import { EventType, TaiyiAgent, type AgentSession, type StreamEvent } from "taiyiflow-sdk";

const LOCAL_TOOL_EVENTS: ReadonlySet<string> = new Set([
  EventType.CLIENT_TOOL,
  EventType.MCP_TOOL,
  EventType.BUILT_IN,
]);

async function consume(session: AgentSession): Promise<void> {
  for await (const event of session.chat("把当前目录的文件整理成一份清单并保存为 list.md")) {
    if (event.messageText !== undefined) {
      process.stdout.write(event.messageText);
    } else if (LOCAL_TOOL_EVENTS.has(event.event)) {
      const callId = callIdOf(event);
      if (callId !== undefined) {
        session.approve(callId); // 或 session.deny(callId, "not allowed")
      }
    }
  }
  process.stdout.write(`${session.sessionId} ${session.state} ${session.runContext.runId}\n`);
}

function callIdOf(event: StreamEvent): string | undefined {
  const fn = (event.data as { function?: { id?: unknown } }).function;
  return typeof fn?.id === "string" ? fn.id : undefined;
}

const agent = new TaiyiAgent({
  baseUrl: process.env["TAIYIFLOW_BASE_URL"]!,
  apiKey: process.env["TAIYIFLOW_API_KEY"]!,
  flowId: process.env["TAIYIFLOW_FLOW_ID"],
});
const session = agent.createSession();
try {
  await consume(session);
  // 等价于流上的等待：结束返回 true，超过 30 秒返回 false。
  const finished = await session.wait({ timeoutMs: 30_000 });
  process.stdout.write(`finished=${finished}\n`);
} finally {
  await agent.close();
}
```

`approve(callId)` 与 `deny(callId, reason?)` 是同步方法，返回 `boolean`：未知或已经裁决过的调用 ID 返回 `false`，`false` 不表示「拒绝成功」。审批请求在工具事件对消费者可见之前就已登记，因此读到工具事件后可以立即裁决。等待超时（`permissionTimeoutMs`）不是拒绝：工具收到一条带超时说明的失败结果并回报平台，模型可据此换方案。

`wait()` 传入 `signal` 时，中止会以运行时的 `AbortError` 拒绝，不转换为 SDK 异常。

### 会话级 Hook

```ts
import { TaiyiAgent, type AgentSession, type SessionHook } from "taiyiflow-sdk";

const lifecycle: SessionHook = {
  onClose: (sessionId) => process.stdout.write(`${sessionId} closed\n`),
};

const agent = new TaiyiAgent({
  baseUrl: process.env["TAIYIFLOW_BASE_URL"]!,
  apiKey: process.env["TAIYIFLOW_API_KEY"]!,
  flowId: process.env["TAIYIFLOW_FLOW_ID"],
});

const session: AgentSession = agent.createSession({
  sessionId: "session-1",
  streamHooks: [{ onChunk: (_sessionId, chunk) => void process.stdout.write(chunk) }],
  toolHooks: [],
  permissionHooks: [],
  sessionHooks: [lifecycle],
});
```

会话级 Hook 只对该会话生效，并与 Agent 级 Hook 合并执行（Agent 级在前）。全局 Hook 通过 `agent.onStream()`、`agent.onLifecycle()`、`agent.onToolExecution()`、`agent.onPermission()` 注册。观察类 Hook（流 Hook 与会话 Hook）的异常被记录而不影响事件流；参与执行的 Hook（工具 Hook 与权限 Hook）抛出的异常会使对应的工具调用失败。Hook 定义与工具执行链见[钩子体系与权限审批](hooks.md)。

## 会话状态

`session.state` 的取值是 `SessionState` 常量对象中的小写字符串。下面的图只画主要迁移，完整条件见表格。

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> connecting: chat() / retry() / repeat()
    connecting --> streaming: 流建立
    streaming --> tool_calling: 收到工具事件
    tool_calling --> streaming: 工具派发结束
    streaming --> pausing: pause()
    tool_calling --> pausing: pause()
    connecting --> pausing: pause()
    pausing --> paused: 服务端暂停检查点或 close
    streaming --> done: close 且执行完成
    streaming --> suspended: 工具挂起检查点
    streaming --> disconnected: 连接在 close 前中断
    paused --> resuming: attach() / resume()
    suspended --> resuming: attach() / resume()
    disconnected --> resuming: attach() / resume()
    error --> resuming: attach() / resume()
    resuming --> streaming: 首个流事件
    disconnected --> restarting: AUTO 确认执行丢失后的安全 start
    restarting --> streaming: 新流建立
    streaming --> cancelled: cancel() 或服务端取消
    streaming --> interrupted: interrupt()
    streaming --> error: 不可恢复错误
```

| 状态           | 含义                                 | 能做什么                                                                                                      |
| -------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `idle`         | 新建、尚未执行                       | `chat()`；`resume(checkpoint)` 接管平台检查点；`recoverReport()`；`attachWaiting()`                           |
| `connecting`   | 新执行已发起，流未建立               | `pause()`、`cancel()`、`interrupt()`                                                                          |
| `streaming`    | 流已建立，正在接收事件               | 同上                                                                                                          |
| `tool_calling` | 至少一个本地工具正在执行             | 同上；工具结束自动回到 `streaming`                                                                            |
| `pausing`      | `pause()` 已被服务端受理，等待检查点 | `cancel()`、`interrupt()`；通常很快进入 `paused`                                                              |
| `paused`       | run 在平台侧暂停，存在用户检查点     | `resume()`/`resume(checkpoint)`、`attach()`、`retry()`、`repeat()`、`cancel()`；`interrupt()` 不改变状态      |
| `suspended`    | run 等待外部工具最终结果（工具挂起） | `cancel()`、`attach()`、`resume()`、`retry()`、`repeat()`；结果齐备后由平台驱动恢复；`interrupt()` 不改变状态 |
| `resuming`     | attach/resume 已发起，等待首个流事件 | `cancel()`、`interrupt()`                                                                                     |
| `disconnected` | 连接中断且由调用方决定下一步         | `attach()`、`resume()`、`retry()`、`repeat()`、`chat()`                                                       |
| `restarting`   | 自动恢复确认执行丢失，正在安全重启   | 自动进入新流；`cancel()`                                                                                      |
| `done`         | 执行完成                             | `chat()`、`retry()`、`repeat()`                                                                               |
| `cancelled`    | 已取消                               | `chat()`、`retry()`、`repeat()`                                                                               |
| `interrupted`  | 本地已中断                           | `chat()`、`retry()`、`repeat()`                                                                               |
| `error`        | 不可恢复错误，异常已抛给消费者       | `chat()`、`retry()`、`repeat()`、`attach()`、`resume()`                                                       |

几个容易误判的点：

- `done` 只在服务端 `close` 且没有更高优先级的冻结事实时才落。用户暂停检查点、工具挂起检查点、attach 冻结快照、网络冻结都会优先于「close 即完成」的判断。
- 会话落终态或进入 `paused`/`suspended`/`disconnected` 后从 Agent 登记表移除，`agent.sessions.get(sessionId)` 不再返回它，但会话对象本身仍可调用 `chat()` 等入口继续使用。
- 会话关闭（`close()`）后再调用任何入口都抛出 `SessionClosedError`。

## 多会话并行

```ts
import { TaiyiAgent, type AgentSession } from "taiyiflow-sdk";

async function consume(session: AgentSession, message: string): Promise<void> {
  for await (const event of session.chat(message)) {
    if (event.messageText !== undefined) {
      process.stdout.write(`[${session.sessionId}] ${event.messageText}`);
    }
  }
}

const agent = new TaiyiAgent({
  baseUrl: process.env["TAIYIFLOW_BASE_URL"]!,
  apiKey: process.env["TAIYIFLOW_API_KEY"]!,
  flowId: process.env["TAIYIFLOW_FLOW_ID"],
});

try {
  const sessions = [0, 1, 2].map((index) => agent.createSession({ sessionId: `session-${index}` }));
  await Promise.all(sessions.map((session, index) => consume(session, `任务 ${index}`)));
} finally {
  await agent.close();
}
```

每个会话拥有独立连接、有界队列、`RunContext`、审批和取消状态；一个会话的慢消费只会在它自己的队列上产生背压，不影响其他会话。并发数受 `maxSessionConcurrency` 或服务端配额约束；多个会话共享同一个 `workspace` 根目录（各自的会话子目录不同），需要完全隔离时为每个 Agent 配置不同的 `workspace`。

## REST 能力面

除对话外，`TaiyiAgent` 暴露以下 REST 客户端属性，全部返回 Promise、共用同一个鉴权与超时配置：

| 属性                               | 用途                                                                                               |
| ---------------------------------- | -------------------------------------------------------------------------------------------------- |
| `rest`                             | 底层 REST 客户端（`get`/`post`/`patch`/`delete` 等）                                               |
| `execution`                        | run 执行控制（`pause`/`cancel`）与可恢复 checkpoint 查询（`listResumable({ flowId, sessionId })`） |
| `sessionGroups`                    | 会话分组查询、创建、更新、删除与移动会话                                                           |
| `models`                           | Flow 可用模型列表                                                                                  |
| `skills` / `memories` / `config`   | 技能、记忆与服务端配置                                                                             |
| `files`                            | 文件上传与下载                                                                                     |
| `flowMetadataApi`                  | Flow Metadata；带缓存的入口是 `agent.getFlowMetadata(flowId)`                                      |
| `mcpServers`                       | 平台 MCP server 配置                                                                               |
| `schedules` / `collaborationTasks` | 定时任务与协同任务，见[协同插件](collaboration.md)                                                 |
| `suspendedTools`                   | 挂起工具调用的查询、投票与登录态回填                                                               |
| `toolCallRecords`                  | 平台工具调用记录查询（死信对账依据）                                                               |
| `notifications()`                  | 平台通知 REST 兜底（方法，每次调用返回新的客户端）                                                 |
| `intentions`                       | run/message 意图记录；404 返回 `undefined`，403 等抛出                                             |
| `clientDirectory`                  | 远程派发目录：在线客户端与主体列表                                                                 |
| `quotaCredits`                     | 配额与积分预检                                                                                     |
| `probes`                           | 健康检查与版本探测                                                                                 |
| `agentApps` / `agentPlugins`       | 只读应用与插件目录                                                                                 |

REST 错误统一抛出 `ApiError`，保留 `status`、`detail`、`detailCode`、`method`、`path`，以及响应头 `x-taiyiflow-error-code` 对应的 `errorCode`；判断失败原因时使用这些结构化字段，不要匹配错误文案。异常层级与网关登录页的处理见[传输协议参考](protocol.md#错误结构)。

## 常见误区

- **把 `break` 或 `stream.close()` 当成停止执行**。两者都只影响本地消费；平台上的 run 会继续。要停止必须 `cancel()`，要稍后续跑用 `pause()`。
- **对同一会话并发调用控制方法**。`pause()` 只接受 `connecting`/`streaming`/`tool_calling`，`cancel()` 不接受已结束的状态，`chat()` 不接受执行中状态；状态不符抛出 `SessionConflictError`，不是排队等待。
- **把 `approve()` 返回 `false` 当作拒绝成功**。`false` 表示回执无效（未知或重复的 `callId`、等待已结束）。
- **手动调用 `retry()` 来「修复」一次结果回报失败**。工具已执行但结果未送达时，正确做法是 Outbox 补传与死信对账；`retry()` 会创建新 run 并可能重复副作用。
- **注册了工具却看不到模型调用它**。只有传入 `definition` 的工具才会声明给平台；`ask`/`plan` 模式下写操作类工具不会进入工具目录，`readonly` 策略下只提供白名单内的只读工具。
- **多个进程共用同一个 `sessionId`**。平台限制同一会话同时只有一个活跃 run；对话 WS 关闭码 `4009` 表示会话执行冲突，并行任务应使用不同的 `sessionId`。
- **在 `agent.close()` 之后继续使用会话**。Agent 关闭时会中断所有会话并关闭 REST 客户端，之后再使用会话会得到 `SessionClosedError` 或传输错误。

遇到具体报错时，按[故障排查](troubleshooting.md)中的症状索引定位。
