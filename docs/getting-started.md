# 快速开始

本页帮助你在十分钟内跑通第一个程序，并解释运行过程中 SDK 实际做了什么。读完你应当能够：安装 SDK、发起一次流式对话、知道本地工具为什么默认会被拦下等待审批，以及如何用 `AbortSignal` 取消、如何在不读取事件流的情况下等待执行结束。

适用于两类开发者：想用 Node.js 脚本或后端服务驱动平台智能体的调用方，以及准备进一步部署常驻数字员工的开发者（后者请继续阅读[数字员工](digital-worker.md)）。SDK 的功能已通过离线测试，尚未在真实平台联调，涉及平台行为的部分请在目标环境验证。

## SDK 在链路中的位置

TaiyiFlow 平台负责大模型编排、会话历史、检查点与审批审计；SDK 运行在你的进程里，负责建立流式连接、把平台下发的事件交给你，并在本地执行平台请求的客户端工具。

```mermaid
sequenceDiagram
    participant App as "你的 Node.js 代码"
    participant SDK as "TaiyiAgent / AgentSession"
    participant Platform as "TaiyiFlow 平台"
    App->>SDK: "session.chat(消息)"
    SDK-->>App: "返回 SessionStream（AsyncIterable）"
    SDK->>Platform: "建立 WS 或 SSE 连接并发送首帧"
    Platform-->>SDK: "message / client_tool / close 事件"
    SDK-->>App: "for await 逐个产出 StreamEvent"
    SDK->>Platform: "POST 工具结果（如有客户端工具调用）"
    Platform-->>SDK: "后续消息与 close"
```

三个对象构成最小模型：

| 对象                                                    | 作用                                                                                                      | 生命周期                                                                 |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| [`TaiyiAgent`](agent-and-session.md#创建-taiyiagent)    | 门面。持有一个 Flow 的配置、REST 客户端、权限策略、插件与结果 Outbox；一个实例绑定一个 Flow               | `await agent.close()` 关闭，幂等；关闭后不能再创建会话                   |
| [`AgentSession`](agent-and-session.md#agentsession-api) | 一个会话。拥有独立连接、有界事件队列、运行上下文、审批与取消状态                                          | `agent.createSession()` 创建，可多轮 `chat()`，用 `session.close()` 关闭 |
| `SessionStream`                                         | `chat()`、`retry()`、`attach()` 等入口的返回值，实现 `AsyncIterable<StreamEvent>`，是本次执行唯一的事件流 | 消费到结束，或调用 `stream.close()`（等价于 `session.interrupt()`）      |

与 Python SDK 不同，`chat()` 返回的事件流在创建时执行就已经开始，不需要等第一次迭代；读取事件流只是在消费会话的有界队列。SDK 只提供 Promise 与 `AsyncIterable` 原生 API。

## 环境要求

| 项       | 要求                                                                   |
| -------- | ---------------------------------------------------------------------- |
| Node.js  | 22 或更高版本                                                          |
| 模块格式 | 仅 ESM。脚本使用 `.mjs`，或在 `package.json` 中声明 `"type": "module"` |
| 后端     | 可访问的 TaiyiFlow 平台服务，以及有效 API Key（或可返回令牌的函数）    |
| Flow     | 可显式指定；省略时在首次执行前读取 `/api/v1/config` 的服务端默认 Flow  |

核心运行时只依赖 `ws`、`zod`、`yaml` 与 `adm-zip`。分发名与导入名都是 `taiyiflow-sdk`。

## 安装

```bash
npm install taiyiflow-sdk
```

确认你的包是 ESM：

```json
{
  "type": "module"
}
```

可选能力按需安装，核心包不依赖它们：

| 能力          | 安装命令                         | 带来的依赖与能力                                                                              |
| ------------- | -------------------------------- | --------------------------------------------------------------------------------------------- |
| OpenTelemetry | `npm install @opentelemetry/api` | 启用子路径 `taiyiflow-sdk/otel` 的 `createOtelTelemetry`，把追踪与指标上报给你配置的 provider |
| 浏览器工具    | `npm install playwright-core`    | 启用 `taiyiflow-sdk/browser` 子路径与 Agent 的 `browser` 配置。Chromium 本体需调用方另行安装  |

未安装这两个依赖时，核心包仍可正常导入与使用。

## 配置环境变量

示例与集成测试统一从环境变量读取配置：

```bash
export TAIYIFLOW_BASE_URL=https://your-platform.example.com
export TAIYIFLOW_API_KEY=your-api-key
export TAIYIFLOW_FLOW_ID=your-flow-id  # 可选
```

这三个变量不是 SDK 本身读取的：`TaiyiAgent` 没有隐式的环境变量或配置文件入口，所有配置都通过构造参数显式传入。不要把真实密钥写入源码、示例、配置仓库或日志。

## 最简示例

```ts
import { TaiyiAgent } from "taiyiflow-sdk";

const agent = new TaiyiAgent({
  baseUrl: process.env["TAIYIFLOW_BASE_URL"]!,
  apiKey: process.env["TAIYIFLOW_API_KEY"]!,
  flowId: process.env["TAIYIFLOW_FLOW_ID"],
});

try {
  const session = agent.createSession();
  for await (const event of session.chat("你好，请介绍一下你自己")) {
    if (event.messageText !== undefined) {
      process.stdout.write(event.messageText);
    }
  }
  process.stdout.write("\n");
  process.stdout.write(`state=${session.state}\n`); // 正常结束时为 "done"
} finally {
  await agent.close();
}
```

这段代码对应仓库的 `examples/minimal.ts`。下面是它运行时依次发生的事情。

### 第一次对话的执行过程

1. **创建 Agent**。构造函数同步完成，不发起网络请求。它校验参数、建立 REST 客户端、注册内置工具插件、按 `permissionPolicy` 生成权限门，并决定结果 Outbox 放在内存还是 `stateDirectory` 下。未传 `clientId` 时生成一个随机 UUID 作为本次进程的客户端标识，`deviceId` 缺省与它相同；SDK 不向用户目录写入任何文件。
2. **创建会话**。`agent.createSession()` 生成一个随机 `sessionId`，此时状态为 `idle`。
3. **调用 `chat()`**。`chat()` 同步完成请求装配：应用 `requestDefaults`、调用 `flowAdapter`、填入客户端身份、把 `executionMode` 设为 `start`，然后把会话置为 `connecting` 并返回事件流。后续工作在 SDK 的后台任务中进行，不需要等待第一次迭代。
4. **解析 Flow 与协议**。未指定 `flowId` 时读取 `/api/v1/config` 取默认 Flow，成功的结果会被缓存，读取失败后 30 秒内不再重试；`streamProtocol: "auto"`（默认）时从同一端点读取 `stream_protocol`，读不到或值未知时回落 WebSocket。
5. **装配工具目录**。把已注册插件中适配当前请求的工具定义整理进首帧的 `client_mcp_servers`，供模型选择。
6. **建连并发送首帧**。WebSocket 握手携带 `Authorization: Bearer` 头，令牌在每次请求时动态获取；连接建立后立即发送首帧（服务端要求首帧在连接后 10 秒内到达）。此后服务端不再读取这条连接，工具结果一律走 REST。
7. **消费事件**。状态转为 `streaming`，每条入站事件先更新运行上下文并通知 Hook，再进入会话的有界队列，由你的 `for await` 取出。工具事件会另外并发派发执行，不阻塞读流。
8. **结束**。收到服务端 `close` 且没有待处理的暂停、挂起或错误时，会话落为 `done`，`for await` 正常结束。

### 读取事件流

`messageText` 只从文本型 `message` 事件中提取，这是拼接回复文本的推荐方式。`StreamEvent` 的其余便捷属性：

| 属性                                                                 | 含义                                                                                      |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `event` / `data` / `extra`                                           | 原始事件名、负载，以及模型未识别的字段（保留在 `extra` 中，SDK 不会因平台新增字段而失败） |
| `isMessage` / `isHeartbeat` / `isError` / `isClose`                  | 按事件类型判断                                                                            |
| `isTool`                                                             | 是否为 `tool_call`、`client_tool`、`mcp_tool` 或 `built_in`                               |
| `errorType` / `errorMessage`                                         | `error` 事件的 `data.type` 与 `data.error`                                                |
| `isSplitAssistantMessage`                                            | 平台分段信号：上一条 AI 消息到此结束，后续 chunk 属于新消息                               |
| `messageName`                                                        | 命名控制消息的 `data.name`，如 `run_snapshot`、`agent_loop_waiting`                       |
| `isCheckpointCreated` / `checkpointPauseReason` / `checkpointStatus` | 检查点创建消息的识别与字段                                                                |

事件名共 11 个，见[传输协议参考](protocol.md#事件封套与-11-类事件)。每个事件都是 `StreamEvent` 的实例，SDK 在 WS 与 SSE 解析时统一经 `StreamEvent.fromWire` 校验入站帧。

会话队列容量为 `eventQueueSize`（默认 256）。队列满时，生产端会丢弃已排队的心跳并计数到 `session.droppedHeartbeats`；非心跳事件不会被丢弃，而是让生产端等待，形成背压。因此消费循环里不要做长时间阻塞操作，否则平台事件会在本地积压，直到流空闲看门狗以 `StreamIdleTimeoutError` 结束本次执行。

## 本地工具与权限默认

`TaiyiAgent` 默认注册 Shell、File、Search、媒体理解与会话上下文等内置插件。三项默认值直接影响第一次运行：

- **Shell 命令白名单默认为空**。未通过 `allowedShellCommands` 显式允许的命令会被拒绝，这与权限策略无关。
- **权限策略默认为 `confirm`**。只读工具直接放行；写文件、编辑文件、Shell 等写操作会暂停并等待审批，最长等待 `permissionTimeoutMs`（默认 300000 毫秒，即 5 分钟；设为 `0` 表示一直等待）。等待超时等同于拒绝：工具不会执行，一条带有超时说明的失败结果会回报给平台，模型据此继续或改道，调用方的 `for await` 不会因此抛出异常。
- **`ask_user` 只在传入 `userInteractionHandler` 时注册**，`request_user_action` 只在 `enableRequestUserAction: true` 时注册；没有对应配置时模型看不到这些工具。

审批在消费循环中处理。审批请求在工具事件对消费者可见之前就已登记，因此读到工具事件后可以立即用事件中的调用 ID 裁决：

```ts
import { EventType, TaiyiAgent, type StreamEvent } from "taiyiflow-sdk";

const LOCAL_TOOL_EVENTS: ReadonlySet<string> = new Set([
  EventType.CLIENT_TOOL,
  EventType.MCP_TOOL,
  EventType.BUILT_IN,
]);

/** 打印回复文本；本地写操作一律拒绝并说明原因。 */
async function chatWithApproval(
  session: ReturnType<TaiyiAgent["createSession"]>,
  message: string,
): Promise<void> {
  for await (const event of session.chat(message)) {
    if (event.messageText !== undefined) {
      process.stdout.write(event.messageText);
      continue;
    }
    if (!LOCAL_TOOL_EVENTS.has(event.event) || typeof event.data !== "object") {
      continue;
    }
    const callId = callIdOf(event);
    if (callId !== undefined) {
      // 按业务规则决定；这里演示拒绝并给出原因。
      const accepted = session.deny(callId, "此环境不允许本地写操作");
      if (!accepted) {
        process.stdout.write("\n审批回执未被接受（未知或重复的调用 ID）\n");
      }
    }
  }
}

function callIdOf(event: StreamEvent): string | undefined {
  const fn = (event.data as { function?: { id?: unknown } }).function;
  return typeof fn?.id === "string" ? fn.id : undefined;
}
```

`approve(callId)` 与 `deny(callId, reason?)` 都是同步方法，返回 `boolean`。想让写操作自动放行可改用 `permissionPolicy: "auto"`，但 Shell 白名单仍然生效；三种策略的完整语义见[钩子体系与权限审批](hooks.md#三档策略)。

```ts
import { TaiyiAgent } from "taiyiflow-sdk";

const agent = new TaiyiAgent({
  baseUrl: process.env["TAIYIFLOW_BASE_URL"]!,
  apiKey: process.env["TAIYIFLOW_API_KEY"]!,
  flowId: process.env["TAIYIFLOW_FLOW_ID"],
  workspace: "./workspace",
  allowedShellCommands: ["ls", "cat"],
  permissionPolicy: "confirm",
});
```

安全边界需要如实理解：File/Search 工具的 workspace 限制和 Shell 的工作目录只是 SDK 自身做的路径校验，不是操作系统沙盒。部署时仍需最小系统权限与进程隔离。

## 常用构造参数

完整列表见[智能体与会话](agent-and-session.md#创建-taiyiagent)。首次接入最常改动的几项：

| 参数                   | 类型                                | 默认值          | 说明                                                                            |
| ---------------------- | ----------------------------------- | --------------- | ------------------------------------------------------------------------------- |
| `baseUrl`              | `string`                            | 必填            | 平台地址，必须是绝对的 http(s) URL，末尾的 `/` 会被去掉                         |
| `apiKey`               | `string \| undefined`               | 无              | 静态 API Key                                                                    |
| `accessToken`          | `() => string \| Promise<string>`   | 使用 `apiKey`   | 令牌供给函数，每次请求和每次连接时调用，适合会过期的令牌；提供时优先于 `apiKey` |
| `flowId`               | `string \| undefined`               | 服务端默认 Flow | 绑定的 Flow；省略时用服务端默认 Flow。空白字符串会抛 `ConfigurationError`       |
| `workspace`            | `string`                            | 当前工作目录    | File/Search/Shell 的工作区根目录，支持 `~`                                      |
| `permissionPolicy`     | `"confirm" \| "auto" \| "readonly"` | `"confirm"`     | 三档权限策略                                                                    |
| `allowedShellCommands` | `readonly string[]`                 | 空              | Shell 可执行命令白名单                                                          |
| `streamProtocol`       | `"auto" \| "sse" \| "websocket"`    | `"auto"`        | 流式协议；`auto` 读取平台配置，WebSocket 建连失败时回退 SSE                     |
| `recoveryPolicy`       | `"manual" \| "auto"`                | `"manual"`      | 断线后由调用方处理，或由 SDK 自动对账                                           |
| `stateDirectory`       | `string`                            | 未设置          | 指定后工具结果写入文件 Outbox，进程重启后可继续补传；与 `outbox` 互斥           |
| `timeoutMs`            | `number`                            | `30000`         | REST 请求超时，单位毫秒                                                         |
| `connectTimeoutMs`     | `number`                            | `10000`         | WebSocket 建连超时，单位毫秒                                                    |
| `onUnauthorized`       | `() => Promise<void>`               | 无              | REST 请求收到 401 或登录页响应时调用一次，回调后重试一次原请求，用于刷新令牌    |
| `logger`               | `Logger`                            | 不输出          | 接收 SDK 日志；库代码不调用 `console`                                           |

所有时长都以毫秒计并以 `Ms` 结尾。参数非法时构造函数抛出 `ConfigurationError`，例如 `baseUrl` 不是 http(s) URL、`flowId` 为空白、`maxSessions <= 0`、`stateDirectory` 与 `outbox` 同时给出。

## 断线时会发生什么

默认的 `recoveryPolicy: "manual"` 下，SDK 不替你做恢复决定。流在服务端 `close` 之前结束时，按中断原因分为两种结果：

- **可恢复的断开**：连接在没有 `close` 事件的情况下结束（EOF），或服务端为重启而主动断开（关闭码 `1012`）。会话进入 `disconnected`，事件流正常结束，不抛异常。
- **其他错误**：建连失败、空闲超时、错误关闭码（大于等于 `4000`，以 `StreamClosedError` 抛出，`code` 保留关闭码）等。会话进入 `error`，`for await` 以对应异常结束（通常是 `TransportError` 的子类）。

此后可以：

- `session.attach()`：平台确认原 run 仍在执行时重新接入，不创建新执行；
- `await session.resume()` 或 `resume(checkpoint)`：从可恢复检查点续跑；
- `session.retry()`：明确创建新的 run。

`auto` 策略下 SDK 按「检查点 resume → attach 仍在执行的 run → 确认执行丢失后的安全 start」顺序自行对账，状态无法确认时以 `RecoveryError` 结束，不会贸然重新开始。详见[执行控制与恢复](execution-control.md)。

## 取消、中断与等待

提前跳出 `for await` 不会停止执行：SDK 的后台任务继续读流，工具继续执行并回报，直到队列填满后产生背压。真正要停下来，有三种方式：

- **`signal`**：`session.chat(message, { signal })`。触发 `AbortSignal` 时 SDK 在本地中断执行，事件流直接结束，不抛出异常，也不会转换为 SDK 异常；平台上的 run 不会被告知停止。
- **`session.interrupt()`**：只释放本地资源，会话落为 `interrupted`，平台上的 run 继续。`stream.close()` 与它等价。
- **`session.pause()` / `session.cancel()`**：请求平台暂停或取消当前 run。

不读取事件流也能等待执行结束：

```ts
import { TaiyiAgent } from "taiyiflow-sdk";

const agent = new TaiyiAgent({
  baseUrl: process.env["TAIYIFLOW_BASE_URL"]!,
  apiKey: process.env["TAIYIFLOW_API_KEY"]!,
  flowId: process.env["TAIYIFLOW_FLOW_ID"],
});

try {
  const session = agent.createSession();
  session.chat("生成一份目录清单");
  // 结束返回 true，超过 5 秒返回 false；传入 signal 时中止会以运行时的 AbortError 拒绝。
  const finished = await session.wait({ timeoutMs: 5_000 });
  process.stdout.write(`finished=${finished} state=${session.state}\n`);
} finally {
  await agent.close();
}
```

## 在常驻服务中使用

一个 `TaiyiAgent` 可以在进程生命周期内长期持有，为每个请求创建独立的会话；它绑定的 Flow、权限与插件在创建后保持不变。需要注意三点：

- **在进程退出前调用 `agent.close()`**。它会中断全部会话、等待后台的检查点补传任务、关闭插件与 REST 客户端；重复调用是幂等的。关闭后调用 `agent.createSession()` 会抛出 `ConfigurationError`。
- **会话用完就关闭**。`session.close()` 幂等，会中断该会话、停止它的后台进程并触发会话 Hook 的 `onClose`；已登记的会话数达到 `maxSessions`（默认 100）时，再创建会话会抛出 `SessionConflictError`。
- **并发执行有上限**。同时处于执行态的会话数受 `maxSessionConcurrency` 或服务端配额（缺省 3）约束，超出时 `chat()` 抛出 `SessionConflictError`，不是排队等待。

```ts
process.once("SIGTERM", () => void agent.close());
```

## 运行仓库示例

```bash
npm install
npm run build
node examples/minimal.ts        # Node.js 22 需加 --experimental-strip-types
node examples/multi-session.ts
```

`examples/` 下的脚本都只从环境变量读取配置。每个示例的用途、所需变量和运行方式见[示例程序](examples.md)。

## 常见误区

| 现象                                                                   | 原因                                                                                                    | 处理                                                            |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| 对话有回复，但模型的写操作没有执行，回复里提到等待确认超时             | 默认 `confirm` 策略下模型发起了写操作，没有人在 `permissionTimeoutMs` 内审批                            | 在消费循环里 `approve`/`deny`，注册权限 Hook，或按需改用 `auto` |
| Shell 命令直接被拒绝                                                   | 命令不在白名单                                                                                          | 通过 `allowedShellCommands` 显式允许                            |
| 看不到回复文本                                                         | 自行解析 `event.data`，而文本由 `messageText` 提取                                                      | 使用 `event.messageText`                                        |
| `chat()` 一调用就抛 `ConfigurationError`                               | `baseUrl` 不是绝对的 http(s) URL，或传入的请求对象含有未知属性                                          | 修正地址；请求对象的属性使用 camelCase，拼错的属性名会被拒绝    |
| 触发 `AbortSignal` 后 `for await` 没有报错，但会话状态是 `interrupted` | 取消只中断本地资源，这是预期行为                                                                        | 需要平台也停止时调用 `session.cancel()`                         |
| 想在 `paused` 的会话上直接再次 `chat()`                                | `chat()` 只允许从 `idle`、`done`、`cancelled`、`interrupted`、`error`、`disconnected` 发起新 run        | 暂停的会话先 `resume()` 或 `cancel()`                           |
| 多个会话并发时报 `SessionConflictError`                                | 达到并发执行上限（显式 `maxSessionConcurrency` 或服务端配额，缺省 3），或登记的会话数达到 `maxSessions` | 降低并发或显式配置上限                                          |
| 事件流长时间没有输出后以 `StreamIdleTimeoutError` 结束                 | 默认空闲超时为 20 分钟                                                                                  | 后台任务较久时调大 `streamIdleTimeoutMs`，设为 `0` 关闭该检查   |
| 关闭 Agent 后再调用 `createSession()` 报 `ConfigurationError`          | `close()` 之后的 Agent 拒绝新请求                                                                       | 为新的工作创建新的 Agent，或推迟到工作结束后再关闭              |

更多现象与定位方法见[故障排查](troubleshooting.md)。

## 下一步

- 多会话与完整配置：[智能体与会话](agent-and-session.md)
- 工具接管与审批：[钩子体系与权限审批](hooks.md)
- 内置工具清单：[内置工具插件](plugins.md)
- 断线恢复与结果补传：[执行控制与恢复](execution-control.md)
- 常驻任务执行：[数字员工](digital-worker.md)
- 日志、事件与追踪：[可观测性](observability.md)
- 从 Python 或 Java 迁移：[迁移指南](migration.md)
- 遇到问题：[故障排查](troubleshooting.md)
