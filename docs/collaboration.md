# 协同连接与定时任务

协同连接是一条由你的 Node.js 进程主动建立、随后被动接收平台指令的 WebSocket 长连接。平台通过它把三样东西推到你的进程里：**协同任务**（其他用户或智能体指派给本终端的 `remote_task`、`dialogue_subtask`、`todo`）、**通知**（任务结果、知会、提醒等投递），以及**恢复请求**（平台要求某个挂起的会话从检查点继续）。任务的状态与结果原路沿这条连接回报。

常驻的数字员工 [`DigitalWorker`](digital-worker.md) 会在启动时自动创建并管理这条连接，任务状态机、重连对账、终态回报都已接好。只有在你需要**自己处理协议的每一帧**时才直接使用 `CollaborationPlugin`：例如你的进程不是「执行任务的员工」，而是一个只需要订阅通知或恢复请求的观察端；或者你要用自定义的状态机替换数字员工的受理、并发与回报逻辑。直接使用插件意味着派单去重之外的版本管理、状态回报、断连补报都要由你负责。

本页说明插件的握手、事件分发、通知补投、恢复回执与定时运行回报的机制。

## 概念模型

```mermaid
flowchart LR
    S["平台协同服务"] -- "协同 WS（被动连接）" --> C["CollaborationPlugin"]
    C --> W["DigitalWorker"]
    W --> E["任务状态机与执行（Flow 会话 / 自定义 handler）"]
    E -- "REST：工具结果、状态更新" --> R["平台 REST API"]
    W -- "task.status / task.result / task.error" --> C
    A["TaiyiAgent 会话内的 schedule_* 工具"] -- "REST 创建/更新" --> K["平台 Schedule API"]
    K --> S
    S -- "schedule_task.dispatch / schedule_task.cancel" --> C
    C -- "task.*（task_type=schedule）" --> S
    U["其他用户与智能体"] --> S
```

几个角色的分工：

- **平台协同服务**持有任务与通知的权威状态。终端离线期间产生的派单、取消和通知不会丢失，而是等终端重连后补投。
- **协同插件**（`CollaborationPlugin`）只做连接与协议层的事：握手、心跳、重连、按 `task_id + version` 与 `delivery_id` 去重、自动发送协议要求必须回应的帧（`task.ack`、`notification.ack`、`connection.pong`）。它不理解任务状态机。
- **数字员工**在插件之上实现受理、串行、执行与回报；**任务执行器**（`TaskExecutor`）把无法送达的终态记为 `report_unknown`，等连接就绪后补传。
- **平台定时任务**由 REST 创建和修改；到点后的运行通过同一条协同 WS 派发，其确认与终态也沿这条 WS 回报。

## 建立连接

### 完整示例

下面的例子可以直接运行，需要环境变量 `TAIYIFLOW_BASE_URL`、`TAIYIFLOW_API_KEY`、`TAIYIFLOW_CLIENT_ID`：

```ts
import {
  CollaborationPlugin,
  TaskDispatch,
  TransportError,
  redact,
  type TaskCancel,
} from "taiyiflow-sdk";

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing environment variable: ${name}`);
  }
  return value;
}

let stop: () => void = () => undefined;
const stopped = new Promise<void>((resolve) => {
  stop = resolve;
});
process.once("SIGINT", () => stop());
process.once("SIGTERM", () => stop());

const collaboration = new CollaborationPlugin(required("TAIYIFLOW_BASE_URL"), {
  apiKey: required("TAIYIFLOW_API_KEY"),
  clientId: required("TAIYIFLOW_CLIENT_ID"),
});

collaboration
  .onTask(async (task: TaskDispatch) => {
    await collaboration.sendTaskStatus(task.taskId, "running");
    await collaboration.sendTaskResult(task.taskId, {
      task_id: task.taskId,
      input_value: task.inputValue,
    });
  })
  .onTaskCancel(async (cancel: TaskCancel) => {
    process.stdout.write(`任务 ${cancel.taskId} 已被取消\n`);
  })
  .onKicked(async (reason) => {
    process.stdout.write(`被平台踢下线：${reason}\n`);
    stop();
  })
  .onConnectionError(async (error: TransportError) => {
    process.stdout.write(`协同连接被拒绝：${redact(error)}\n`);
  });

await collaboration.start();
process.stdout.write("协同连接已建立，等待平台任务；Ctrl+C 退出\n");
try {
  await stopped;
} finally {
  await collaboration.close();
}
```

插件构造时不会发起任何网络请求。`await collaboration.start()` 只是把连接循环与心跳循环作为后台任务启动；`collaboration.isConnected` 要等平台回 `connection.ready` 之后才为 `true`。`close()` 可重复调用，会关闭套接字、取消连接循环与心跳循环，并通过 `AbortSignal` 通知仍在运行的 `onTask` 处理器；它不等待这些处理器结束。

生产代码应从环境变量或安全配置读取密钥，不要把密钥写进源码或日志。

### 构造参数

构造签名是 `new CollaborationPlugin(baseUrl, init)`，`init` 的类型为 `CollaborationInit`：

| 参数                      | 类型                               | 默认值                   | 说明                                                                                                                                      |
| ------------------------- | ---------------------------------- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `baseUrl`                 | `string`                           | 必填                     | 平台地址。`http`/`https` 分别映射为 `ws`/`wss`，也可以直接给 `ws`/`wss` 地址；不带协议时按 `wss://` 处理，其他协议抛 `ConfigurationError` |
| `apiKey`                  | `string`                           | 无                       | 静态凭证。与 `accessToken` 至少提供一个                                                                                                   |
| `accessToken`             | `TokenProvider`                    | 无                       | 每次建立连接（含重连）时调用的取令牌函数，适合会过期的凭证；返回空串时不发送 `Authorization` 头                                           |
| `role`                    | `CollaborationRole`                | `"collaboration_worker"` | 另一个合法值是 `"primary_cli"`，此时必须提供 `instanceId`                                                                                 |
| `clientId`                | `string`                           | `""`                     | 终端标识，进入握手 query。与 `deviceId` 至少一个非空                                                                                      |
| `deviceId`                | `string`                           | `""`                     | 设备标识，进入握手 query                                                                                                                  |
| `instanceId`              | `string`                           | `""`                     | 实例标识，进入握手 query；`primary_cli` 角色必填                                                                                          |
| `credentialHeaders`       | `Readonly<Record<string, string>>` | 无                       | 随握手与内置 REST 请求一并发送的额外请求头，例如接入凭证头                                                                                |
| `clientType`              | `CollaborationClientType`          | `"text"`                 | 握手自报的终端类型，取 `text`/`agentbot`/`assistant`，其他值抛 `ConfigurationError`                                                       |
| `deviceName`              | `string`                           | `""`                     | 握手 `device-name`；留空则不发送该字段，给了空白字符串抛 `ConfigurationError`                                                             |
| `heartbeatIntervalMs`     | `number`                           | `30000`                  | 心跳间隔（毫秒），必须大于 0 且小于 `inboundSilenceTimeoutMs`                                                                             |
| `inboundSilenceTimeoutMs` | `number`                           | `90000`                  | 入站静默判定阈值（毫秒）                                                                                                                  |
| `reconnectDelayMs`        | `number`                           | `5000`                   | 首次重连的基准延迟（毫秒）                                                                                                                |
| `maxReconnectDelayMs`     | `number`                           | `60000`                  | 重连延迟上限（毫秒）                                                                                                                      |
| `connectTimeoutMs`        | `number`                           | `10000`                  | WebSocket 握手超时（毫秒）                                                                                                                |
| `maxDispatchVersions`     | `number`                           | `4096`                   | 派单版本去重表的容量（条）                                                                                                                |
| `restPoster`              | `RestPoster`                       | 无                       | 恢复通知回执的 REST 发送函数；未提供时插件用自身凭证创建一个 REST 客户端                                                                  |
| `logger`                  | `Logger`                           | 无                       | 日志接口；不传时不输出任何日志                                                                                                            |

数字员工创建自己的插件时，`connectTimeoutMs` 取 Worker 配置 `execution.connect-timeout`（默认 15 秒），`clientType` 按认证形态推导，其余参数沿用上表默认值；传入自己的 `collaboration` 时，Worker 只在它上面注册回调。

### 握手

插件连接的地址是 `{baseUrl}/api/v1/agents/client/websocket`。鉴权只使用握手请求头 `Authorization: Bearer <token>`，令牌在每次连接时重新获取，URL 中不携带凭证。`credentialHeaders` 中若已显式给出 `Authorization`，以显式值为准。

握手 query 字段如下（值为空的字段不发送）：

| 字段                                    | 取值                                                                                                                                                        |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `client-id`、`device-id`、`instance-id` | 构造参数原样                                                                                                                                                |
| `connection-role`                       | `collaboration_worker` 或 `primary_cli`                                                                                                                     |
| `device-type`                           | 固定为 `node`                                                                                                                                               |
| `client-type`                           | 构造参数 `clientType`                                                                                                                                       |
| `device-name`                           | 构造参数 `deviceName`                                                                                                                                       |
| `capabilities`                          | 仅 `collaboration_worker` 角色发送，固定为 `notification.v1,task.remote_task.v1,task.dialogue_subtask.v1,task.todo.v1,coordination.v1,agent_loop.resume.v1` |

握手没有额外的上行首帧：连接后由服务端回 `connection.ready`，插件据此把连接标记为就绪。

`client-type` 决定平台把这条连接登记成哪一类主体，进而影响能否收到某类任务和通知：

| 取值        | 含义                                                                  |
| ----------- | --------------------------------------------------------------------- |
| `text`      | 通用文本终端。直接构造插件时的默认值                                  |
| `agentbot`  | 服务账号形态的智能体主体。数字员工使用 API Key 或 JWT 时的默认值      |
| `assistant` | 助理主体，需要叠加 `tyac-` 接入凭证。数字员工检测到接入凭证时的默认值 |

`tyac-` 接入凭证是叠加在账号凭证之上的主体凭证，只通过请求头 `X-Taiyi-Principal-Credential` 发送。数字员工会自动把它放进 `credentialHeaders`；手动使用插件且需要 `assistant` 类型时，由你自行通过 `credentialHeaders` 传入该头，并把 `clientType` 设为 `"assistant"`。该凭证的值不得出现在 URL、日志与异常文本中。数字员工完整的推导规则（含 persistentToken 人账号不得自报 `assistant`/`agentbot` 的限制）见[握手类型与接入凭证](digital-worker.md#握手类型与接入凭证)。

就绪回包 `connection.ready` 可携带 `principal_id`，表示平台为这条连接解析出的主体。插件把它保存在只读属性 `collaboration.principalId`；回包不带该字段时保留上一次的值。

### 心跳、静默检测与重连

连接循环的行为如下：

- **心跳**：后台循环每隔 `heartbeatIntervalMs`（默认 30 秒）醒来；连接已就绪且未超出静默阈值时发送 `connection.ping`。平台发来 `connection.ping` 时插件自动回 `connection.pong`。
- **入站静默**：任何入站帧都会刷新静默计时。超过 `inboundSilenceTimeoutMs`（默认 90 秒）没有任何入站帧时，插件以关闭码 1012（原因 `inbound silence`）主动关闭套接字并进入重连。
- **重连**：连接失败或断开后，延迟按 `reconnectDelayMs × 2^n` 增长（默认 5、10、20、40、60 秒，`n` 最大取 4），到达 `maxReconnectDelayMs` 后保持不变，并在该值的一半到全值之间随机抖动。`connection.ready` 后尝试计数归零。
- **放弃条件**：重连没有次数上限，也没有总时长上限。只有三种情况会停止：你调用 `close()`；平台下发 `connection.kicked`；平台下发 `connection.error` 且 `error_code` 为 `license_terminal_limit`。后两种会把插件置为关闭状态，需要新建插件实例才能再次连接。

每次连接失败，插件把一条不含凭证的摘要写入 `lastConnectionError`：只含最外层错误类名和沿 `cause` 链找到的第一个三位 HTTP 状态码（如 `TransportError (HTTP 401)`），不含异常消息、URL 与请求头。数字员工就绪超时时的异常文案为 `Collaboration connection was not ready before timeout`，期间发生过连接失败时追加 `(last connection error: <摘要>; check worker credentials)`。

## 事件封套与分发

### 封套

出入站帧都是 JSON 文本，结构为 `{ type, event, payload }`。插件发出的帧 `type` 在 `collaboration_worker` 角色下为 `"collaboration"`，在 `primary_cli` 角色下为 `"primary_cli"`。无法解析为该结构的帧记一条告警后丢弃，不影响连接。

### 入站事件

插件严格按到达顺序处理入站帧，并按 `event` 分发。下表以外的未知事件只记调试日志。

| 事件                                                                                   | 传给回调的对象                                                                         | 插件的附加处理                                                                      |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `connection.ready`                                                                     | `payload`（只读对象）                                                                  | 标记就绪、保存 `principal_id`、重发会话标识、发起任务与定时运行补投，最后才调用回调 |
| `connection.error`                                                                     | `TransportError`；`error_code=license_terminal_limit` 时为 `LicenseTerminalLimitError` | 后者同时停止重连                                                                    |
| `connection.kicked`                                                                    | `reason`（字符串，缺省 `Kicked by platform`）                                          | 客户端主动关闭自己的套接字，不再重连                                                |
| `connection.ping`                                                                      | 无                                                                                     | 自动回 `connection.pong`                                                            |
| `task.dispatch`                                                                        | `TaskDispatch`（`taskType` 为 `"task"`）                                               | 版本去重；受理后自动发 `task.ack`                                                   |
| `primary_task.dispatch`                                                                | `TaskDispatch`（`taskType` 为 `"primary"`）                                            | 同 `task.dispatch`                                                                  |
| `schedule_task.dispatch`                                                               | `TaskDispatch`（`taskType` 为 `"schedule"`）                                           | 按 `run_record_id` 去重；受理后自动发定时运行的 `task.ack`                          |
| `task.cancel`                                                                          | `TaskCancel`                                                                           | 无，由你决定如何收尾与确认                                                          |
| `schedule_task.cancel`                                                                 | `ScheduleCancel`                                                                       | 缺 `run_record_id` 时丢弃并告警                                                     |
| `tasks.recent`                                                                         | 每条任务快照（只读对象）经 `onTaskSnapshot`                                            | `pending` 且未请求取消的任务重新走派单逻辑                                          |
| `schedule_runs.recent`                                                                 | 取消项经 `onScheduleCancel`                                                            | 只回放带 `cancel_request_id` 的未完成取消                                           |
| `release.push`                                                                         | `ReleasePush`                                                                          | 不回应；未注册回调时静默忽略                                                        |
| `notification.deliver`                                                                 | `payload`（只读对象）                                                                  | 去重后分发，随后无条件回 `notification.ack`                                         |
| `notification.recent`                                                                  | 每条投递（只读对象）                                                                   | 去重后分发，仅对未确认的投递补 ack，并沿游标续取                                    |
| `agent_loop.resume_requested`                                                          | `ResumeRequest`                                                                        | 校验字段、按通知去重、判定过期与陈旧，见[平台驱动恢复](#平台驱动恢复)               |
| `agent_loop.checkpoint_state`                                                          | `payload`（只读对象）                                                                  | 合并该检查点的最大已知版本                                                          |
| `agent_loop.origin_available`                                                          | `payload`（只读对象）                                                                  | 纯透传                                                                              |
| `notification.read_sync`                                                               | 无                                                                                     | 显式忽略：不消费、不回应、不暴露回调（首次记 INFO，之后记 DEBUG）                   |
| `agent_loop.persistence_activate`、`agent_loop.persistence_active`、`agent_loop.event` | 无                                                                                     | 显式忽略                                                                            |

`release.push` 是平台的版本发布通知。SDK 不实现自我升级，收到后只把 `ReleasePush` 交给回调；版本升级由部署发布流程负责。

### 回调注册

每个回调只能有一个处理函数，后注册的覆盖先注册的。所有注册方法返回插件自身，可以链式调用。回调可以返回普通值或 Promise。

| 方法                | 回调签名                                                | 说明                                                                         |
| ------------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `onTask`            | `(task: TaskDispatch, signal: AbortSignal) => void`     | 收到派单后立即在后台执行；`signal` 在插件 `close()` 时中止                   |
| `onTaskDispatch`    | `(task: TaskDispatch) => boolean`                       | 在接收循环内等待返回；返回 `true` 表示受理。与 `onTask` 二选一，后设置的生效 |
| `onTaskCancel`      | `(cancel: TaskCancel) => void`                          | 任务取消                                                                     |
| `onScheduleCancel`  | `(cancel: ScheduleCancel) => void`                      | 定时运行取消                                                                 |
| `onTaskSnapshot`    | `(snapshot: Readonly<Record<string, unknown>>) => void` | 重连补投中的每条任务快照，只读观察                                           |
| `onRelease`         | `(push: ReleasePush) => void`                           | 版本发布通知                                                                 |
| `onNotification`    | `(delivery: Readonly<Record<string, unknown>>) => void` | 每条通知投递，载荷原样                                                       |
| `onResumeRequested` | `(request: ResumeRequest) => void`                      | 平台驱动的恢复请求                                                           |
| `onCheckpointState` | `(payload: Readonly<Record<string, unknown>>) => void`  | 检查点版本状态，只读观察                                                     |
| `onOriginAvailable` | `(payload: Readonly<Record<string, unknown>>) => void`  | 源执行可用，只读观察                                                         |
| `onConnectionReady` | `(payload: Readonly<Record<string, unknown>>) => void`  | 连接就绪，参数为 `connection.ready` 的载荷                                   |
| `onConnectionLost`  | `() => void`                                            | 已建立的连接断开（套接字结束或入站静默），每次断开触发一次                   |
| `onKicked`          | `(reason: string) => void`                              | 被平台踢出，参数为原因                                                       |
| `onConnectionError` | `(error: TransportError) => void`                       | 平台拒绝连接                                                                 |

`onTaskSnapshot`、`onCheckpointState`、`onOriginAvailable`、`onConnectionLost` 是纯观察回调，回调里的任何返回值都不会影响分发。`onNotification` 同样是观察性质，但它执行完毕之前 ack 不会发出；回调抛出的异常被隔离并记日志。

### 派单的去重与受理

`TaskDispatch` 从 `payload` 解析，找不到的字段为空串（`files` 为 `undefined`），`payload` 属性保留原始载荷。常用字段如下：

| 字段                                                            | 说明                                                                                                             |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `taskId`、`version`                                             | 任务标识与版本，用于去重                                                                                         |
| `taskKind`、`taskType`                                          | `taskKind` 为 `remote_task`、`dialogue_subtask` 或 `todo`；`taskType` 为 `task`、`primary` 或 `schedule`         |
| `flowId`、`inputValue`                                          | 执行用的 flow 与输入；`inputValue` 依次取 `input_value`、`input`、`prompt`                                       |
| `sessionId`、`childSessionId`、`childRunId`                     | 会话与子运行标识；`dialogue_subtask` 带 `child_session_id` 时它同时作为 `sessionId`                              |
| `sourceSessionId`、`sourceRunId`、`sourceMessageId`             | 来源执行的标识                                                                                                   |
| `scheduleId`、`runRecordId`                                     | 仅定时运行有值                                                                                                   |
| `requestMode`                                                   | 请求模式，空串表示沿用默认                                                                                       |
| `instanceId`                                                    | 目标实例，`primary_cli` 角色用                                                                                   |
| `targetPrincipalId`、`sourcePrincipalType`、`sourcePrincipalId` | 目标主体与来源身份。`sourcePrincipalType` 不是 `agent` 时 `sourcePrincipalId` 是原始用户标识，不能当主体 ID 使用 |
| `files`                                                         | 派单附件列表，`undefined` 表示没有                                                                               |

收到 `task.dispatch` 时的处理顺序：

1. 没有注册任何任务回调，直接忽略。
2. 载荷没有 `task_id` 但同时有 `schedule_id` 与 `run_record_id`，按定时运行派发处理。
3. 按 `task_id` 去重：同一任务只接受比已知版本更高的派单；同一 `task_id` 再次收到 `version` 为 0 的派单一律拒绝。表容量默认 4096 条，超出后淘汰最旧的记录。
4. 调用任务回调。`onTaskDispatch` 返回 `false` 或抛异常时，视为未受理，并恢复该任务之前的版本记录，使平台重投仍能到达。
5. 受理成功后发送 `task.ack`。来源类型缺省或为 `user` 时不带 `expected_version`，其他来源类型带上派单版本。

去重只在单个插件实例的内存中生效，进程重启后不保留。数字员工在它之上还有平台快照对账，见[重连对账](digital-worker.md#重连对账)。

`TaskCancel` 包含 `taskId`、`taskKind`、`version`、`sourcePrincipalType`、`correlationId`、`cancelRequestId`、`cancelRequestedAt` 与原始 `payload`。插件只负责把取消交给回调，是否停止执行、如何确认终态由调用方决定；确认通道见[取消终态确认](#取消终态确认-rest-feedback-优先-ws-兜底)。

### 发送方法

| 方法                                                                                     | 发送的事件                                          | 返回值与异常                                                                 |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------- | ---------------------------------------------------------------------------- |
| `sendTaskAck(taskId, expectedVersion?)`                                                  | `task.ack`                                          | `Promise<boolean>`                                                           |
| `sendTaskStatus(taskId, status, expectedVersion?, statusPayload?)`                       | `task.status`                                       | `Promise<boolean>`；套接字不存在时抛 `TransportError`                        |
| `sendTaskResult(taskId, result, expectedVersion?)`                                       | `task.result`                                       | `Promise<boolean>`                                                           |
| `sendTaskError(taskId, error, expectedVersion?)`                                         | `task.error`                                        | `Promise<boolean>`；`error` 文本先经 `redact` 脱敏再发送                     |
| `sendScheduleAck(scheduleId, runRecordId)`                                               | `task.ack`                                          | `Promise<boolean>`                                                           |
| `sendScheduleStatus(scheduleId, runRecordId, status, { durationMs?, cancelRequestId? })` | `task.status`                                       | `Promise<boolean>`；`durationMs` 仅在为正数时发送                            |
| `sendScheduleResult(scheduleId, runRecordId, result)`                                    | `task.result`                                       | `Promise<boolean>`                                                           |
| `sendScheduleError(scheduleId, runRecordId, error)`                                      | `task.error`                                        | `Promise<boolean>`                                                           |
| `sendSessionUpdate(sessionId)`                                                           | `session.update`                                    | `Promise<boolean>`；未就绪时返回 `false`。会话标识被记住，每次就绪后自动重发 |
| `fetchRecentNotifications(limit, cursor?)`                                               | `notification.fetch_recent`                         | `Promise<boolean>`；`limit` 不在 1–100 内抛 `RangeError`                     |
| `markNotificationRead(deliveryId)`                                                       | `notification.read`                                 | `Promise<boolean>`；`deliveryId` 为空白抛 `RangeError`                       |
| `sendResumeNotificationAck(notificationId, checkpointId, checkpointVersion, result?)`    | REST，失败后为 `agent_loop.resume_notification_ack` | `Promise<boolean>`，见[平台驱动恢复](#平台驱动恢复)                          |

定时运行的帧固定带 `schedule_id`、`run_record_id`、`task_type="schedule"`，并以 `run_record_id` 作为 `task_id`，因为后端要求所有 `task.*` 事件都带 `task_id`，而定时运行没有自己的任务 ID。

返回的 `boolean` 只表示帧是否已写入套接字，**不是平台已处理的确认**。连接未建立、插件已关闭或发送失败时返回 `false`（失败会记告警日志）。唯一的例外是 `sendTaskStatus`：套接字不存在时它抛出 `TransportError` 而不是返回 `false`，因为调用方依赖它确认取消终态，不能静默失败。

## 重连与任务对账

`collaboration_worker` 角色每次收到 `connection.ready`，插件在调用 `onConnectionReady` 之前依次发送两个补投请求：

- `tasks.fetch_recent`：补回离线期间的平台任务。
- `schedule_runs.fetch_recent`：补回离线期间的定时运行取消。

两者都按偏移量分页，每页 20 条（`{ limit: 20, offset: ... }`），收到响应后按返回的 `offset` 加本页条数续拉。

| 停止条件 | 说明                                            |
| -------- | ----------------------------------------------- |
| 空页     | 响应中的列表为空                                |
| 已达总数 | 响应带 `total`，且 `offset + 本页条数 >= total` |
| 不足一页 | 响应不带 `total`，且本页条数少于请求的 `limit`  |
| 页数上限 | 每次连接每个事件最多 50 页                      |

到达 50 页上限时插件停止续拉，剩余部分由下一次重连继续补投，不会无限循环。

补投回来的任务快照逐条交给 `onTaskSnapshot`。状态为 `pending` 且 `cancel_requested_at` 为空的任务会重新进入派单流程（同样经过版本去重），因此离线时错过的派单会在重连后到达任务回调；`dispatched`、`acknowledged`、`running` 及各终态的任务只供对账，不会被当作新派单执行。定时运行补投只回放未完成的取消，按 `cancel_request_id` 去重（最多记住 1000 个）。

平台不可达或状态未知时，插件不会猜测任务成功或失败；如何在本地标记这些任务由使用方决定，数字员工的做法见[重连对账](digital-worker.md#重连对账)。

## 通知

### 入站投递

平台投递通知有两种帧：

- `notification.deliver`：实时投递，单条。
- `notification.recent`：对 `notification.fetch_recent` 请求的响应，包含一页投递。

每条投递以 `delivery_id` 标识。插件对 `delivery_id` 去重（最多记住 1000 个），只把首次见到的投递交给 `onNotification`。投递载荷是平台构建的通知记录，除 `delivery_id` 外还包含 `notification_id`、`intent`、`sender_principal_id`、`target_principal_id`、`title`、`content`，以及记录确认与已读时间的 `delivery` 子对象等字段；完整结构以平台返回为准，SDK 不做字段裁剪。

ack 的规则因帧而异：

- `notification.deliver`：回调返回后（无论回调是否抛异常）无条件回 `notification.ack`。平台在收到 ack 之前会重复投递，ack 是幂等的。
- `notification.recent`：只对 `delivery.ack_at` 为空的条目补发 ack，已确认的条目只分发不回应。
- 缺少 `delivery_id` 的投递直接丢弃并告警。

回调抛出的异常被隔离并记错误日志，去重记录保留，因此同一条投递不会再次进入回调；需要重试的逻辑请在回调内部处理。`onNotification` 在接收循环内执行，长时间阻塞会推迟同一连接上后续事件的处理，超过入站静默阈值时连接会被关闭重连。

### 离线补投

重连后补回离线期间通知的步骤不会由插件自动触发，需要在就绪回调中发起：

```ts
import type { CollaborationPlugin } from "taiyiflow-sdk";

function registerReplay(collaboration: CollaborationPlugin): void {
  collaboration.onConnectionReady(async () => {
    await collaboration.fetchRecentNotifications(50);
  });
}
```

`fetchRecentNotifications(limit, cursor?)` 固定带 `unread_only: true` 和 `unacked_only: true`，即只请求尚未回执的投递。回执与已读是两个独立状态：只按已读过虑会让已处理的通知在每次重连时被重复补投，积压超过 20 页时最新的通知反而取不到。不支持 `unacked_only` 的旧版后端会忽略该字段，退回只按已读过虑。平台的回复按最旧优先分页，单取一页会漏掉最新的投递，所以插件收到 `notification.recent` 后检查 `next_cursor`：

- `next_cursor` 为空，或等于本次请求使用的游标：停止，避免死循环。
- 否则以新游标请求下一页，**单次请求最多 20 页**。到达上限时记一条告警，此时最新的未读投递没有被补回。

数字员工在连接就绪后自动发起一次 `fetchRecentNotifications(50)`，并通过 `WorkerHook.onNotification` 把投递暴露给应用，见[通知回调与结果对账](digital-worker.md#通知回调与结果对账)。

### 标记已读与 REST 兜底

```ts
await collaboration.markNotificationRead(deliveryId);
```

它经协同 WS 发送 `notification.read`，使用的是 `delivery_id`。

不依赖协同连接时可以使用包根导出的 `NotificationClient`，它封装了两个 REST 接口：

| 方法                       | 接口                                          | 说明                                                      |
| -------------------------- | --------------------------------------------- | --------------------------------------------------------- |
| `recent(limit = 100)`      | `GET /api/v1/client/notifications/recent`     | 返回 `Delivery` 列表，`limit` 取 1–100                    |
| `markRead(notificationId)` | `POST /api/v1/client/notifications/{id}/read` | 返回 `NotificationReadResult`；记录不存在或已过期时为 404 |

**REST 的已读以 `notification_id` 为键，WS 的已读以 `delivery_id` 为键，两者不能混用。** REST 通道由调用方按需发起，SDK 不会在 WS 不可用时自动切换到它。

`notification_forbidden`、`notification_expired` 等拆分错误码经 `ApiError` 的结构化 `code` 字段透传，调用方可直接按 `code` 分支。

## 平台驱动恢复

当一个会话在工具调用处挂起、之后由平台决定继续执行时，平台沿协同 WS 下发 `agent_loop.resume_requested`，要求持有该会话的终端从指定检查点恢复。`ResumeRequest` 包含 `notificationId`、`checkpointId`、`checkpointVersion`、`sessionId`、`runId`、`flowId`、`resumeStage`、`reason`、`expiresAt` 与原始 `payload`。

插件的处理顺序如下：

1. `notificationId`、`checkpointId` 为空或 `checkpointVersion` 不是正整数：丢弃并告警。
2. `notificationId` 已有成功送达的回执：忽略。
3. 按 `notificationId` 认领（最多记住 1000 个），正在处理或处理过的同一通知不再重复进入回调。
4. `expiresAt` 已过期（带时区且不晚于当前时间）：不调用回调，直接回执 `ignored_expired`。
5. 版本低于该检查点已知的最大版本：不调用回调，直接回执 `ignored_stale`；版本相等时放行。已知版本来自 `agent_loop.checkpoint_state` 与之前处理过的恢复请求。
6. 没有注册 `onResumeRequested`：回执 `ignored_unsupported`。
7. 调用 `onResumeRequested(request)`，由回调完成恢复并自行回执结果。

**回执送达才算已处理。** 平台会不断重投同一个 `notification_id`，直到收到回执。`sendResumeNotificationAck` 发送回执的顺序是：

1. REST `POST /api/v1/run/checkpoints/{checkpointId}/resume-notification-ack`，请求体为 `notification_id`、`checkpoint_version`，以及构造时提供了的 `client_id`、`device_id`。`restPoster` 存在时经它发送，否则插件用自身凭证创建一个超时 10 秒的 REST 客户端（随 `close()` 关闭）。这条通道不依赖协同连接。
2. REST 抛出任何异常：回落到 WS 帧 `agent_loop.resume_notification_ack`，非空的 `result` 只在这条回落帧中携带。
3. 两条通道都没有送达：返回 `false`，并释放对该通知的本地认领，平台下一次重投会再次到达回调。

回调抛异常时同样释放认领，平台重投不会被吞掉。数字员工在恢复的首个流事件到达后回执 `accepted`；暂停或离线状态下回执 `ignored_stopped`。详见[数字员工](digital-worker.md#默认路由-flow-会话)。

## 取消终态确认（REST feedback 优先，WS 兜底）

平台取消一个协同任务后，终端需要向平台确认 `cancelled` 终态。后端 REST 的任务状态更新接口不接受 `cancelled`（返回 422），因此确认走两条通道：

1. REST `POST /api/v1/agents/client/collaborations/{taskId}/feedback`，请求体为 `{ event: "status", status: "cancelled", client_id, device_id, status_payload: { cancel_request_id }, expected_version }`。
2. REST 不可用或未被受理时，回落到协同 WS：

```ts
await collaboration.sendTaskStatus(taskId, "cancelled", expectedVersion, {
  cancel_request_id: cancelRequestId,
});
```

手动使用插件并自行维护任务状态时，你可以按同样的顺序调用；直接使用 `sendTaskStatus` 即为 WS 通道。确认之前建议先读取平台的只读任务快照：平台已是 `cancelled` 且 `cancel_request_id` 一致时不必重发。

数字员工把这套顺序实现在默认的任务回报器 `PlatformTaskReporter` 中，应用代码不需要参与：

- REST 通道使用 Worker 的 REST 客户端，令牌过期返回 401 时换牌后重试一次；返回 409 时重读一次快照并用新版本重试，再次 409 则抛出。接口返回 409 以外的错误，或受理后快照没有变为 `cancelled`，都回落 WS。
- `client_id`、`device_id` 取 Worker 启动时解析出的终端标识；未登记标识时只走 WS。
- `sendTaskStatus` 在套接字不存在时抛 `TransportError`，两条通道都失败时任务进入 `report_unknown`，连接就绪后由补传逻辑重发，不会静默丢弃。

任务取消契约的整体说明见[数字员工](digital-worker.md#取消契约)。

## 定时任务

平台定时任务有两条链路，都要理解清楚才不会误用协同连接：

- **创建与修改**走 REST，由会话内的 `schedule_*` 工具或你的代码直接完成。
- **到点执行**由平台经协同 WS 派发给某个终端；被派发的终端通常是数字员工，运行的状态与终态沿同一条 WS 回报。

后端没有提供查询单条运行记录的 REST 路由，SDK 只提供运行记录列表与上报接口，不增加替代能力。

### 创建与更新

`ScheduleTools` 把 `schedule_list`、`schedule_create`、`schedule_update`、`schedule_delete`、`schedule_toggle`、`schedule_runs` 注册为会话工具。创建、更新、列表与启停都需要一条**受信路由** `ScheduleRoute`，因为平台对缺少 `client_type` 的定时任务默认派往用户的桌面客户端。要点如下：

- **注册方式**：`ScheduleTools.register(plugins, rest, route?)` 把六个工具注册到插件管理器并返回工具实例；也可以 `new ScheduleTools(rest, route)` 后自行使用其方法。
- **路由必须完整**：路由需要 `client_type` 以及 `client_id` 或 `device_id` 之一，否则创建与更新直接以失败结果拒绝。Worker 形态可以用 `ScheduleRoute.worker(clientId, deviceId)`，它把客户端类型映射为 `cli`。
- **路由优先于模型参数**：创建与更新时，模型传入的 `client_type`、`client_id`、`device_id`、`principal_id` 会被丢弃，改为写入路由中的受信标识，模型无法伪造派发目标。
- **扩展字段经 `metadata_payload` 保存**：`session_mode`、`timeout_seconds`、`mcp_server_ids`、`skill_names` 写入 `metadata_payload`（放在顶层会被后端丢弃）。更新是读、合并、写：先读取已保存的任务，合并 `metadata_payload` 后再提交，因为后端对 `metadata_payload` 是整体替换。
- **运行策略快照**：`reasoning`、`model` 未显式传入时取会话能力快照中的默认值，并随任务保存；执行时按下发的快照运行，而不是触发时刻界面的选择。
- **参数校验**：`schedule_type` 取 `once`（必须带 `run_at`）、`interval`（`interval_seconds` 至少 60）或 `cron`（`cron_expr` 为 5 段）；`session_mode` 为 `existing` 时必须带 `session_id`。校验失败以工具失败结果返回，不中断对话。
- **工作目录兜底**：未提供 `working_directory` 时取受信的会话工作区。
- **失败结果**：错误文本经 `redact` 脱敏后作为工具失败结果返回。

### 通知类调度

`schedule_create` 与 `schedule_update` 支持 `actionKind`（`agent_prompt` 为默认，另有 `notice`、`voice_broadcast`）和 `noticePayload`，用于让平台在到点时向某个主体发送通知，而不是执行提示词。

`noticePayload` 只保留后端消费的键，其余丢弃：

| 键                                          | 约束                                                    |
| ------------------------------------------- | ------------------------------------------------------- |
| `text`                                      | 必填                                                    |
| `target_principal_id`、`title`、`dedup_key` | 非空字符串                                              |
| `channel`                                   | `auto`、`desktop_ws`、`voice`、`inbox` 之一             |
| `intent`                                    | `info`、`reminder`、`task_result`、`ask`、`report` 之一 |
| `ttl_seconds`                               | 1–31536000                                              |
| `deliver_when_offline`                      | 布尔值                                                  |

- 非 `agent_prompt` 的任务必须带 `noticePayload`；未提供 `prompt` 时以后端要求回填通知的 `text`。`agent_prompt` 任务不携带 `noticePayload`。
- 更新时只提供 `noticePayload` 则沿用任务已有的 `actionKind`；切回 `agent_prompt` 时清空 `noticePayload`，未提供 `prompt` 则回填已保存的提示词。
- `ScheduleRoute.principalId` 设置后，创建与更新会写入 `principal_id` 作为通知的来源主体，并覆盖模型传入的同名字段；未设置时不发送，由后端取调用账号的默认主体。

### 定时运行的派发与取消

到点后平台下发 `schedule_task.dispatch`，插件解析为 `taskType` 为 `"schedule"` 的 `TaskDispatch`（带 `scheduleId` 与 `runRecordId`），按 `runRecordId` 去重，受理后自动回 `task.ack`。

平台取消正在执行的定时运行时下发 `schedule_task.cancel`，`ScheduleCancel` 包含 `scheduleId`、`runRecordId`、`cancelRequestId`、`cancelRequestedAt` 与原始 `payload`。定时运行没有任务 ID，取消以 `runRecordId` 为锚点。数字员工已把它接到任务执行器：

- 取消先于派发到达时暂存，派发到达后拒绝启动。
- 同一 `cancel_request_id` 重复到达时幂等；运行已处于终态时不做任何事。缺 `runRecordId` 的取消丢弃并告警。
- 重连后经 `schedule_runs.fetch_recent` 回放未完成的取消。
- Worker 停止时在途的定时运行只是本地脱离，不向平台取消。

### 终态回报通道

定时运行的确认与终态回报（`task.ack`、`task.status`、`task.result`、`task.error`）经协同 WS 发送。数字员工为默认任务回报器接入了 WS 发送器，映射关系如下：

| 回报器调用                    | 发出的帧                                                  |
| ----------------------------- | --------------------------------------------------------- |
| `acknowledged()`、`running()` | `task.status`，`status=running`                           |
| `success()`                   | `task.result`                                             |
| `failure()`                   | `task.error`                                              |
| `timeout()`                   | `task.status`，`status=timeout`，可带 `duration_ms`       |
| `cancelled()`                 | `task.status`，`status=cancelled`，带 `cancel_request_id` |

接入之后**只走 WS，失败不回落 REST**，目的是避免同一份终态经两条通道重复投递。协同插件未启动、套接字不存在或发送失败时，回报抛出异常，任务执行器把该终态记为 `report_unknown`，待 `connection.ready` 后补传；补传只重发回报，不会重新执行任务。没有接入 WS 发送器的回报器回退到 REST 的定时运行上报接口 `POST /api/v1/agents/client/schedules/runs/{runRecordId}/report`，并同样携带 `duration_ms`。

### 执行侧要点

数字员工的默认任务处理对定时运行使用专门分支：

- **消费快照**：`metadata.reasoning` 仅在显式为 `true` 时开启推理；`metadata.model` 为非空字符串时生效。
- **`request_mode`**：`agent`、`ask`、`plan` 以对应的请求类型发起对话；`command` 把提示词作为命令交给 `shell_exec`，经过与普通工具调用相同的权限、守卫、Hook 与白名单链，结果本地回报，不作为平台工具结果上报。其他取值抛 `ConfigurationError`，任务失败。
- **超时**：按 `timeout_seconds`（缺省 300 秒）限制执行。超时只中断本地执行，不向服务端取消可能已冻结的循环，并回报独立的 `timeout` 终态。
- **结果文本**：`text` 为去除 think 块后的全文；`summary` 取最后一条可见回复（去除 think 块，最多 100 字）。新建会话执行后，会话标题设为「定时任务标题：{任务名}」。
- **执行中断连**：运行保持 `running`，按 10 轮阶梯等待重连（首次立即检查，之后依次等待 1、2、5、10、20、30、30、30、30 秒）。运行记录已是终态时静默停止；本地执行已结束时放弃，且不向服务端发送取消；只有因网络冻结、无需用户确认的检查点才会续跑，并且不重发提示词。剩余时间预算耗尽时回报 `timeout`。

### 本地定时器

`SchedulePlugin` 是与平台定时任务无关的**进程内**定时器，适合「每隔一段时间对某个任务做一件事并回报」的简单场景：

```ts
import { SchedulePlugin, type CollaborationPlugin } from "taiyiflow-sdk";

const timers = new SchedulePlugin(collaboration);

const tick = async (): Promise<void> => {
  await collaboration.sendTaskStatus("task-1", "running");
};

timers.schedule("task-1", tick, { initialDelayMs: 5_000, periodMs: 60_000 });
timers.scheduleOnce("task-2", tick, { delayMs: 10_000 });
// ...
timers.cancel("task-1");
await timers.close();
```

- `schedule(taskId, task, { initialDelayMs, periodMs })`：`initialDelayMs` 必须非负，`periodMs` 必须为正，否则抛 `ConfigurationError`。回调抛异常时记录日志并发送 `task.error`（文本已脱敏），定时继续。
- `scheduleOnce(taskId, task, { delayMs })`：只执行一次，成功后发送 `task.result`（结果为字符串 `"completed"`），失败时发送 `task.error`。
- 回调签名为 `(signal: AbortSignal) => void`，取消或关闭时经 `AbortSignal` 传达。
- 同一 `taskId` 重复登记时，前一个定时器被取消并替换。`close()` 取消全部定时器，可重复调用。

这些回报不带版本号，也不会进入任务状态机；需要按平台状态机执行任务时请使用数字员工。

## 派发待办与发送知会

让另一个主体（人或智能体）执行一项任务，或者向它发送一条没有任务生命周期的知会，走的是 REST，而不是协同 WS。入口在 `DigitalWorker` 上，写法见[派发待办与发送知会](digital-worker.md#派发待办与发送知会)。

- 接口为 `POST /api/v1/agents/client/principals/todos`、`POST .../notices` 与 `GET|PUT .../{principal_id}/notification-policy`。
- 带 `tyac-` 接入凭证时这些调用在本地被拒绝（抛 `ConfigurationError`，不发起请求），因为该接口不在后端对接入凭证开放的范围内。请使用账号凭证的 Worker 发起。
- 纯粹的 `CollaborationPlugin` 不提供这些方法；接收 `todo` 派单则与接收其他协同任务相同（`taskKind` 为 `"todo"`）。随待办下发的执行选项如何生效、结果文本取哪一段，见[数字员工](digital-worker.md#任务路由)。

## 限制与安全注意

- **凭证**：`apiKey`、令牌与接入凭证只经请求头发送，不进入 URL。连接失败的摘要、`task.error` 的文本与异常消息都经过脱敏处理，但回调收到的载荷是平台原文，自己记录日志时请注意其中可能含有的业务信息。
- **去重状态不持久化**：派单版本、已见通知、恢复通知认领都保存在进程内存中且有上限，重启后清空。需要跨重启保证时以平台快照为准。
- **单实例假设**：同一组 `clientId`/`deviceId` 只应有一个连接实例。用同一标识启动多个进程时，平台把任务派发给哪一个连接是不确定的。
- **处理回调会占用接收循环**：除 `onTask` 以外的回调都在接收循环内等待完成。耗时的处理应放到后台，否则会推迟同连接上后续事件的分发。
- **回执语义**：发送方法的返回值只表示已写入套接字。需要确认的状态（取消终态、恢复通知回执）必须由调用方按回执结果处理失败。
- **不支持自我升级**：`release.push` 只做观察。

## 常见误区

- **以为构造插件就会连接。** 连接只在 `await collaboration.start()` 之后建立，且要等到 `connection.ready` 才可用；在此之前发送方法返回 `false`。
- **忘记设置 `clientType`。** 直接构造插件时默认是 `text`，而数字员工按认证形态推导为 `agentbot` 或 `assistant`。自报类型与凭证形态不符时，平台可能拒绝连接或不向该终端派发某些任务。
- **以为重连有次数上限。** 只要不关闭、不被踢、不触发许可终端数上限，插件会一直以最长 60 秒的间隔重连。
- **在 `onTaskDispatch` 中执行任务。** 它的返回值表示是否受理，并在接收循环内等待；应快速返回 `true`，把执行交给 `onTask` 或自己的后台任务。返回 `false` 会撤销受理，平台会再次派发。
- **以为插件会自动回报任务状态。** 插件只发送受理的 `task.ack`。`running` 与终态要由调用方发送，否则任务在平台上停留在已受理状态。
- **把 REST 与 WS 的已读标识混用。** `markNotificationRead` 用 `delivery_id`，`NotificationClient.markRead` 用 `notification_id`。
- **以为离线通知会自动补回。** 手动使用插件时，需要在就绪回调中调用 `fetchRecentNotifications`；数字员工才会自动完成这一步。
- **以为恢复请求回调返回就算完成。** 平台以回执为准，没有送达回执的通知会被反复重投。
- **让定时运行回报回落 REST。** 接入 WS 发送器之后，WS 失败只会进入待补传状态，不会改走 REST，这是为了避免终态重复投递。
- **用本地 `SchedulePlugin` 代替平台定时任务。** 它只是进程内定时器，任务定义不保存在平台，进程重启后不会恢复。
