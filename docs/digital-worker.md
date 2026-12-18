# 数字员工

`DigitalWorker` 把一个 Node.js 进程变成平台可派单的常驻数字员工：它通过协同 WebSocket 被动接收任务，完成身份校验、执行、审批、平台回报、重连对账与受控子任务。它解决的是「平台或其他主体把任务交给后台进程」的场景，例如让桌面端用户、定时任务或另一个智能体把工作派给一台服务器上的 Node.js 服务。

如果你只需要在自己的代码里主动发起对话，用 `TaiyiAgent` 即可；如果你想自己处理协同 WebSocket 的每一帧，用[协同插件](collaboration.md)。两者之间的任务状态机、回报与对账都由 `DigitalWorker` 负责，不建议自行拼装。

## 概念模型

```mermaid
flowchart LR
    subgraph Platform["TaiyiFlow 平台"]
        REST["REST API"]
        ChatWS["对话 WS / SSE"]
        CollabWS["协同 WS"]
    end
    subgraph Process["Node.js 进程内的 DigitalWorker"]
        Collab["CollaborationPlugin"]
        Executor["TaskExecutor"]
        Reporter["PlatformTaskReporter"]
        Custom["自定义 task handler"]
        Sessions["默认路由：Flow 会话"]
        SPI["身份与审批扩展"]
        Store["凭证与 Outbox"]
    end
    Source["派单方：用户、其他主体、定时任务"] --> CollabWS
    CollabWS <--> Collab
    Collab --> Executor
    Executor --> Reporter
    Reporter --> REST
    Executor --> Custom
    Executor --> Sessions
    Sessions <--> ChatWS
    Sessions --> REST
    Collab --> Store
    Reporter --> Store
    Sessions --> SPI
    Executor --> SPI
```

| 概念              | 含义                                                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------------------------------- |
| 协同 WS           | Worker 与平台之间的长连接，承载任务派发、取消、通知、恢复请求与定时运行回报。它不是对话通道                         |
| 任务（task）      | 平台派发的一条工作单元，带 `task_id`、`version`、`task_kind`、`input_value`、`flow_id` 等字段。平台是任务状态的权威 |
| Worker            | 一个 `DigitalWorker` 实例，以 `worker-id` 标识。同一 `worker-id` 只能有一个在线实例                                 |
| 会话（session）   | 默认任务路由下，任务被转成一次 Flow 对话；同一 flow + session 的任务串行执行                                        |
| 主体（principal） | 会话归属与任务来源的身份。Worker 自身以 `client-type`（`text`/`agentbot`/`assistant`）自报形态                      |
| Outbox            | 工具结果与检查点记录的本地暂存，连接恢复后补传；配置 `state-dir` 时落盘                                             |

设计上有三条贯穿全文的原则：

1. **平台是权威**。任务、结果、产物、检查点和记忆都以平台记录为准，本地状态只是执行视图。
2. **不确定时不猜**。回报失败、状态未知或连接中断时，Worker 进入「不确定」状态等待对账，不重放任务、不伪造终态。
3. **显式优先**。协同连接、内置工具、写操作都默认关闭或需要确认，由配置逐项打开。

## 从启动到可接任务

`worker.start()` 只能调用一次，按固定顺序完成以下步骤，任一步失败都会回调 `WorkerHook.onError("start", ...)`、释放资源并抛出异常：

1. **确定握手类型**。按认证形态推导协同握手的 `client-type`，人账号自报 `assistant`/`agentbot` 时直接抛 `ConfigurationError`，不发起任何网络请求（见[握手类型与接入凭证](#握手类型与接入凭证)）。
2. **认证**。API Key 与 JWT 形态只读取凭证，不做预检，凭证有效性在首次 REST 调用与协同握手时验证；persistentToken 形态在此完成第一次换牌（见[认证形态与凭证存储](#认证形态与凭证存储)）。
3. **身份登记与校验**。未固定 `worker-id` 时调用 `workerRegistrar.register()` 登记；随后调用必填的 `identityValidator.validate(identity, role, abilities)`。校验不通过（抛出异常）即启动失败。
4. **终端标识**。`primary_cli` 角色从 `<workspace>/instance-id` 读取或生成实例 ID；`clientId` 未配置时生成随机 UUID；`deviceId` 未配置时取认证形态提供的设备 ID。
5. **拉取平台配置**。读取 `/api/v1/config` 合并子任务配额；若 `license.expired` 为真，经 `onError("license", LicenseExpiredError)` 发出到期预警，但不阻断启动。读取失败时保留本地配置的子任务上限。
6. **建立协同连接**。创建（或复用传入的）`CollaborationPlugin`，注册任务、取消、恢复、通知等回调，等待 `connection.ready`，最长等待 `connectTimeoutMs`（默认 15 秒）。超时抛出 `RequestTimeoutError`，期间有过连接失败时附带不含凭证的错误摘要。
7. **就绪处理**。连接就绪后依次补传 Outbox、对账死信、补传未确认的终态回报、执行断连会话恢复轮，然后才把状态置为 `online` 开始接单（见[重连对账](#重连对账)）。
8. 回调 `WorkerHook.onReady(worker)`。

Worker 本身的状态很少，`worker.state` 与 `worker.isConnected` 一起描述它：

```mermaid
stateDiagram-v2
    [*] --> offline
    offline --> online: "连接就绪且未显式暂停"
    online --> busy: "受理任务"
    busy --> online: "在途任务清零"
    online --> paused: "pause()"
    busy --> paused: "pause()"
    paused --> online: "resume()"
    paused --> busy: "resume() 且仍有在途任务"
    online --> offline: "close() 或被平台踢出"
    busy --> offline: "close() 或被平台踢出"
    paused --> offline: "close()"
```

状态取值为 `WorkerState` 的 `online`、`busy`、`paused`、`offline`。`online`/`busy` 只表示「可以接单」，不表示连接当前在线；连接是否在线看 `worker.isConnected`。断线期间状态不变，重连就绪后也不会改变状态，除非当时处于显式暂停。

## 一个任务的完整生命周期

```mermaid
sequenceDiagram
    participant P as 平台
    participant C as CollaborationPlugin
    participant E as TaskExecutor
    participant R as PlatformTaskReporter
    participant H as task handler
    P->>C: task.dispatch（task_id、version、payload）
    C->>C: 按 task_id 去重并比较版本
    C->>E: 登记执行记录
    C-->>P: task.ack（平台置为 acknowledged）
    E->>R: running
    R->>P: 读取快照，PATCH running
    alt running 回报成功
        E->>H: execute(task, progress, signal)
        H-->>R: progress（只更新 status_payload）
        H-->>E: 返回结果或抛出异常
        E->>R: success / failed / timeout / cancelled
        R->>P: 读取快照，确认终态
    else running 回报失败
        E->>E: 不启动 handler，本地记为 report_unknown
    end
```

### 平台任务状态机

平台的任务状态按 `dispatched → acknowledged → running → success`（或 `failed`/`cancelled`/`offline`）流转，带 `expected_version` 时严格校验：

- **受理确认**：派单被 Worker 受理后，协同连接自动回 `task.ack`，平台据此置 `acknowledged`。
- **必须先回报 running 才执行**：执行器只做 `acknowledged → running` 的 REST 回报，成功后才调用 handler。`running` 回报失败时 handler 不会启动，本地记为 `report_unknown`，SDK 不会自动重试这一步。
- **进度**：handler 调用 `progress(payload)` 时只更新 `status_payload`，不带 `status` 字段，因为平台不允许 `running → running` 流转。进度回报失败会以异常形式抛回 handler，handler 可自行决定是否中断。
- **终态**：`success`/`failed`/`timeout`/`cancelled` 四选一。`timeout` 只有定时运行记录接受，其他任务回落为 `failed`。定时运行的取消与终态走协同 WS，见[协同插件](collaboration.md#定时任务)。

本地的执行状态是 `TaskExecutionState`：`queued`、`running`、`paused`、`success`、`failed`、`timeout`、`cancelled` 与 `report_unknown`。`report_unknown` 不是平台状态，表示本地保留着一份尚未送达的终态回报。

### 受理、并发与串行

- 协同连接按 `task_id` 记录已受理的版本，重复或更低版本的派单直接丢弃；更高版本的派单视为平台发起的新一次执行。
- Worker 处于 `paused`、已关闭，或在途任务数达到 `concurrency + 128` 时，派单不被受理：不回 `task.ack`，连接层恢复该任务的版本登记，平台再次投递时仍可受理。
- `concurrency`（默认 3）限制同时执行的任务数，超出的已受理任务在本地排队等待空位。
- 默认路由下，带相同 `flow_id` 与 `session_id` 的任务在同一把锁上串行；不带 `session_id` 的任务各自新建会话，彼此只受并发上限约束。

### 终态回报如何确认

默认的 `PlatformTaskReporter` 对每个状态都走同一套流程。它使用 Worker 的 REST 客户端，因此 persistentToken 形态下 401 会触发一次换牌并重试：

1. 先读取平台任务快照。平台已是同一终态且内容一致时直接返回，保证补传幂等。
2. 平台已是其他终态时抛 `ReportConflictError`，不覆盖平台的记录。
3. 否则带 `expected_version` 提交；返回 409 时重读一次快照后用新版本重试，再次 409 则抛出。

任何一步失败，本地状态记为 `report_unknown`，并保留待提交的终态；连接就绪后由补传逻辑重发，**只重发回报，不重新执行任务**。`cancelled` 是例外：后端 REST PATCH 不接受该状态，确认通道为 REST feedback 接口优先、协同 WS `task.status` 兜底，细节见[协同插件](collaboration.md#取消终态确认-rest-feedback-优先-ws-兜底)与[Worker 任务取消的确认通道](execution-control.md#worker-任务取消的确认通道)。

### 取消契约

- 取消先于派单到达时进入有界登记（容量与执行记录相同，默认 1024），派单登记时立即应用，任务不会启动。
- 启动入口、`running` 回报成功后开流前、`success` 回报前三处都会复查取消标记。
- 同一 `cancelRequestId` 重复到达幂等；版本低于当前任务的取消被拒绝；已终态的任务不再取消。
- 正在执行的任务通过会话控制对象（`TaskControl`）取消：调用服务端取消，并把本地运行收尾为 `cancelled`。取消经 `AbortSignal` 传达给 handler；忽略信号的 handler 会被放弃，其迟到的结果不再回报。

### 结果形态

默认路由成功时向平台回报的结果是：

```json
{
  "session_id": "...",
  "run_id": "...",
  "text": "去掉 <think> 块后的完整回复",
  "last_text": "最后一条可见回复"
}
```

`text` 会去除全部 `<think>…</think>` 块，各可见段去首尾空白后以空行拼接；未闭合的 `<think>`（通常是执行被中断）之后的内容视为推理全部丢弃。`run_id` 取不到时为空字符串。自定义 task handler 的返回值原样作为结果回报。

## 任务路由

`DigitalWorker` 按以下顺序选择执行方式：

| 条件                                                                                   | 执行方式                                          |
| -------------------------------------------------------------------------------------- | ------------------------------------------------- |
| 配置了自定义 `taskHandler`                                                             | 交给自定义 handler，对全部任务生效                |
| `task_kind` 为 `remote_task`、`dialogue_subtask`、`todo`，或 `task_type` 为 `schedule` | 默认路由到 Flow 会话（`AgentSessionTaskHandler`） |
| 其他                                                                                   | 抛 `ConfigurationError`，任务失败                 |

### 默认路由：Flow 会话

默认路由把任务转成一次对话，执行时遵循以下规则：

- **必须具备 `flow_id` 与 `input_value`**。派单 payload 缺 `flow_id` 时按 `defaultFlowId` 处理：留空则任务直接失败；填具体 flow 则用它回填；填 `SERVER_DEFAULT` 则取平台 `/config` 的默认 flow。payload 自带 `flow_id` 时永远以 payload 为准。
- **todo**：有 `child_session_id` 时以它作为会话；`files` 原样进入 `input_files`，不下载也不做本地校验；`request_mode` 为空沿用 Agent 默认值，非空必须是 `ask`/`plan`/`agent`。配置了 `defaultFlowId` 时，todo 的 `flow_id` 必须与之一致，否则拒绝执行。
- **todo 的执行选项**：派单命令里的 `reasoning`、`thinking_effort`（`low`/`medium`/`high`）、`model`、`internet_search`、`knowledge_scopes`、`knowledge_docs` 原样应用到本次对话请求，非法值被忽略，未下发的键沿用 Agent 默认值。例外是 `model`：以 `custom:` 开头的自定义模型不发送，对话使用默认模型——自定义模型可能需要经派活人的桌面客户端转发请求，后台 Worker 没有这条网络通道。SDK 作为发起方派发时（`dispatchTodo`）目前不能指定这些选项，需要时直接调用接口。
- **todo 的结果文本**：待办结果里的 `text` 是最后一条 AI 回复（去掉思考内容），前面轮次叙述工具调用的文本不包含在内；没有任何可见回复时回落为完整文本。定时任务的结果不受影响，`text` 仍是完整文本，`summary` 取最后一条回复。
- **dialogue_subtask**：必须带 `child_run_id`、`child_session_id`、`source_run_id`，见[受控子任务](#受控子任务)。
- **schedule**：走专用的定时运行分支，见[协同插件](collaboration.md#定时任务)。
- **执行中断连**：会话进入断连后任务保持 `running`，等待重连后的恢复轮续跑，不立即回报失败。等待上限 300 秒，期间任务被取消或本地脱离时按取消收尾。
- **工具挂起冻结**：会话因工具挂起或用户暂停而冻结时，任务保持 `running` 等待唤醒，不回报终态。首次进入工具挂起时本地回调一次 `WorkerHook.onTaskWaiting(taskId, waitingCallIds)`，不向平台回报进度。
- **平台驱动恢复**：平台发出恢复请求时，Worker 按会话当前状态回执：执行中回 `already_running`；找不到匹配检查点或 run 不符回 `ignored_stale`；Worker 处于 `paused`/`offline` 回 `ignored_stopped`；`accepted` 在首个流事件到达后才回执。恢复通知可能早于被冻结的源流关闭，此时 Worker 先等待会话落定（最长 120 秒）再重新校验；运行已结束回 `ignored_stale`，超时则不回执，由平台重投。

## 暂停、恢复与停止

### 显式暂停

`await worker.pause()` 做两件事：停止受理新派单，并对所有正在执行且已注册控制对象的任务发起服务端暂停。`await worker.resume()` 恢复这些任务并重新开始受理。

显式暂停**跨重连保持**。协同连接就绪（无论首连还是断线重连）是网络事件，不能代表运维意图，所以连接就绪不会解除暂停；只有显式 `resume()` 才解除。暂停期间在途任务完成也不会改变状态，Outbox 补传与断连恢复轮照常执行，因为它们属于对账而不是接新任务。

### 停止

`await worker.close()`（可重复调用）的顺序固定：

1. **本地脱离在途任务**：不取消平台侧的运行、不回报终态，只释放本地执行槽。平台上的任务保持 `running`，由重启后的对账或平台自身的恢复机制接管。
2. **有界 drain**：等待本地尚未结束的任务，上限 `drainTimeoutMs`（默认 30 秒）；超时回调 `onError("drain", RequestTimeoutError)`，但不取消平台任务。
3. 关闭协同连接，等待后台对账任务结束，关闭会话处理器、回报器、REST 客户端与认证资源，最后回调 `WorkerHook.onStop()`。

被平台踢出（`connection.kicked`）时协同插件停止重连，Worker 转为 `offline`，`worker.wait()` 随之返回，经 CLI 运行的进程随之退出。踢出原因包含「凭证」且配置了接入凭证时，额外以 `onError("credential", AuthenticationError)` 通知。

## 重连对账

协同连接每次就绪都会触发同一组动作，顺序如下：

1. 协同插件发送 `tasks.fetch_recent` 与 `schedule_runs.fetch_recent`，按偏移量分页拉取近期任务与定时运行，补回离线期间的派单与取消（分页上限见[重连与任务对账](collaboration.md#重连与任务对账)）。
2. Worker 补传 Outbox 中的工具结果，并对账死信记录；成功后发出 `outbox` 类、`flushed` 动作的 Worker 事件。
3. 补传 `report_unknown` 状态下保存的终态回报。
4. 对所有处于断连状态的会话执行一轮并行恢复。
5. 状态置为 `online`（显式暂停时不改变），随后请求最近的通知。

对补投回来的任务快照，处理方式取决于平台状态：

| 平台状态                                               | 本地动作                                                                                                        |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `pending` 且未请求取消                                 | 视为新派单，正常受理并执行                                                                                      |
| `pending` 且已请求取消                                 | 不执行，只更新本地状态                                                                                          |
| `dispatched`、`acknowledged`、`running`                | 只同步本地状态，不重放；平台仍为 `running` 的默认路由任务会做一次只读探查，命中挂起的工具调用时被动收养（见下） |
| `success`、`failed`、`offline`、`timeout`、`cancelled` | 同步为对应终态，`offline` 视为 `failed`                                                                         |

**挂起任务的收养**：进程重启后本地没有执行记录，平台上仍是 `running` 的任务不会被重新执行。如果它的会话在平台上仍有等待回填的工具调用，Worker 建立一个只读的挂起会话并收养该任务；之后平台驱动恢复把会话推进到终态时，Worker 经 `TaskExecutor.completeAdopted` 单次回报结果，绝不重新执行。探查失败时保持待定，留待下一轮处理。

此外，收到 `intent=task_result` 的通知时 Worker 做一次只读对账：本地执行过该任务才查询平台记录，平台终态与本地不一致时只告警，不取消、不重放、不改写本地状态。规则见[通知回调与结果对账](#通知回调与结果对账)。

## 认证形态与凭证存储

| 形态               | `auth.type`         | 构造方式                                             | 自动刷新                        | 握手缺省 `client-type` | 适用场景                    |
| ------------------ | ------------------- | ---------------------------------------------------- | ------------------------------- | ---------------------- | --------------------------- |
| API Key            | `api_key`           | `WorkerAuth.apiKey(token)`                           | 否                              | `agentbot`             | 服务账号后台 Worker，最常用 |
| JWT                | `jwt`               | `WorkerAuth.jwt(token)`                              | 否                              | `agentbot`             | 已有 JWT 签发体系           |
| persistentToken    | `persistent_token`  | `WorkerAuth.persistentToken(token, deviceId, store)` | 是，401 后换牌一次              | `text`                 | 以真人账号身份运行          |
| 接入凭证（可叠加） | 不改变 `auth.type`  | `auth.withPrincipalCredential(credential)`           | 否，需更换后重启                | `assistant`            | 以助理或智能体主体身份运行  |
| 部署票据           | `sso_ticket`        | `WorkerAuth.ssoTicket(ticket, store, deviceId?)`     | 是，401 后换牌一次              | `text`                 | 桌面端导出的部署配置        |
| 私钥自签           | `rs256_private_key` | `WorkerAuth.rs256PrivateKey(token, privateKey)`      | 是，剩余不足 60 秒或 401 后重签 | `agentbot`             | 智能体机器人后台部署        |

`persistent_token` 可以与 `tyac-` 接入凭证叠加。叠加后握手缺省 `client-type` 为 `assistant`（不再是 `text`），`human_account` 判定让位于主体声明：带接入凭证的 persistentToken Worker 自报 `assistant` 不会被拒绝。单独使用（未叠加）的 persistentToken 仍按真人账号处理。

YAML 配置里写的都是**环境变量名**或**凭证文件的路径**，不是凭证本身：默认由 `auth.token-secret` / `auth.principal-credential-secret` / `auth.private-key-secret` 指向环境变量；也可以用 `auth.secrets-file` 指向一个 JSON 文件（见[凭证文件：`auth.secrets-file`](#凭证文件-auth-secrets-file)），两者互斥。直接构造 `DigitalWorker` 时由你读出凭证后传入。

### persistentToken 换牌

```yaml
auth:
  type: persistent_token
  token-secret: TAIYIFLOW_INITIAL_PERSISTENT_TOKEN
  device-id: worker-device-1
  credential-file: /secure/worker/credentials.enc
  key-file: /secure/worker/credentials.key
```

- 启动时以 `auth-base-url`（身份服务地址，须写到 `/xeai`；未配置时使用 `base-url` 源站下的 `/xeai`）为基址请求 `/sso/salt` 取盐，再以设备 ID 与盐值计算 SHA-256 签名请求 `/sso`，换取 `access_token`；换牌请求超时为 10 秒。服务端可能同时返回轮换后的 persistentToken。
- 换牌结果（persistentToken、设备 ID、accessToken）以 AES-256-GCM 加密写入 `credential-file`，密钥为 `key-file` 中的 32 字节，首次保存时自动生成。凭证文件与密钥文件权限为 `0600`（所在目录 `0700`），必须不同且位于 workspace 之外，否则加载配置报错。
- 已有有效加密凭证时，`token-secret` 指向的环境变量可以为空。
- REST 调用返回 401 时触发一次换牌后重试；并发的 401 只触发一次换牌。API Key 与 JWT 形态遇到 401 不换牌也不重试。
- 凭证被拒绝（HTTP 400/401/403/410 或业务码非 0）时清除加密凭证并抛出 `AuthenticationError`，下次启动必须重新提供初始令牌。

`/xeai/sso` 外部身份服务不在平台后端仓库内，其行为需在部署环境单独确认。

### 部署票据（`sso_ticket`）

`sso_ticket` 用于桌面端「导出部署配置」或「部署到后台」生成的实例：桌面端只交出一个一次性部署票据，不交出用户自己的持久令牌。

```yaml
auth:
  type: sso_ticket
  secrets-file: /config/taiyiflow-worker.secrets.json
  credential-file: /var/lib/taiyiflow-credentials/credentials.enc
  key-file: /var/lib/taiyiflow-credentials/credentials.key
```

- 加密凭证存储里已有持久令牌时直接用它换牌，票据不再使用。
- 没有保存的凭证时首次启动用票据换取会话令牌，再为这个实例申请它自己的持久令牌，换牌结果写入加密凭证存储；之后启动都走 persistentToken 流程。
- 部署票据自导出起 30 分钟内有效且只能用一次。票据无效、已用过或已过期时启动失败并提示「部署票据无效或已过期，请在桌面端重新导出部署配置」，此时须在桌面端重新导出部署配置。
- `device-id` 可省略：省略时取顶层的 `device-id`，仍为空则由 SDK 生成并随持久令牌保存。持久令牌按（用户，设备标识）唯一，实例使用自己的设备标识，不会使桌面端的登录失效。
- `credential-file` 与 `key-file` 所在目录须放在持久卷上，否则实例重建后保存的持久令牌丢失，只能重新导出部署配置。

### 网关登录重定向识别

凭证失效时，网关可能不返回 401，而是把请求重定向到登录页，或直接以 200 返回登录页。SDK 把以下两种响应按凭证失效处理：状态码为 301/302/303/307/308 且 `Location` 的路径包含登录路径片段；JSON 调用收到 2xx 但响应体不是 JSON 对象或数组。内置的登录路径片段是 `/login`，网关登录页在其他路径时在 `worker.yml` 顶层声明：

```yaml
# 可省略。声明后替换内置的 /login（不是追加）；空白条目丢弃，全部为空时回落 /login。
# 与 tools.browser.login-path-patterns（浏览器登录页探测）是两个独立配置。
login-path-patterns:
  - /sso/auth
```

取 `Location` 的路径部分选一段稳定前缀，不要带查询参数。指向其他路径的 3xx（例如后端自身的 307 斜杠规范化）保持原始状态码，不触发换牌。persistentToken 形态下会先换牌一次再重试，仍失败抛 `ApiError`（状态码 401）；API Key 与 JWT 形态直接抛 `ApiError`（状态码 401）。

## 身份与扩展 SPI

Worker 不内置任何身份治理或审批实现，相关能力通过扩展接入。直接构造 `DigitalWorker` 时在初始化对象里传入实例；通过 YAML 运行时在 `extensions` 段写 `路径#导出名`，不带 `#` 时取模块的默认导出，类不加参数实例化（唯一例外是 `identity-validator`：类声明了构造参数时，第一个参数传入配置的 `identity.worker-id`，供内置的 `ConfiguredIdentityValidator` 使用）。SDK 只内置一个下限实现 `ConfiguredIdentityValidator`，引用写法为 `taiyiflow-sdk/worker#ConfiguredIdentityValidator`：配置了 `identity.worker-id` 时，身份的 `workerId` 与之不一致即拒绝启动；未配置则放行。它不替代使用方自己的身份治理。

| 配置                   | 需提供的方法                                              | 是否必填                  | 说明                                                     |
| ---------------------- | --------------------------------------------------------- | ------------------------- | -------------------------------------------------------- |
| `identity-validator`   | `validate(identity, role, abilities)`                     | 是                        | 使用方身份治理。抛出异常即拒绝启动                       |
| `worker-registrar`     | `register(request)`                                       | 未固定 `worker-id` 时必填 | 返回 `WorkerRegistrationResult`，其中含 `WorkerIdentity` |
| `task-handler`         | `execute(task, progress, signal)`                         | 否                        | 自定义任务处理，优先于默认 Flow 路由                     |
| `task-reporter`        | `running`/`success`/`failure`/`cancelled`，可选 `timeout` | 否                        | 替换平台回报适配                                         |
| `approval-handler`     | `onPermission(sessionId, toolCall)`                       | 有写工具时必填            | 平台审批裁决，见[审批通道](#审批通道)                    |
| `approval-audit`       | `record(sessionId, toolCall, decision)`                   | 本地审批通道必填          | 本地裁决的平台审计                                       |
| `subtask-mcp-resolver` | `resolve(flowId, serverNames)`                            | 否                        | 受控子任务使用的 MCP 配置解析                            |
| `hooks`                | `onReady`                                                 | 否                        | `WorkerHook` 列表，用于观察与告警                        |

`identity` 包含三项彼此独立的属性：`workerId` 标识 Worker 本身；`role`（`collaboration_worker` 或 `primary_cli`）与 `abilities` 描述它的角色与能力；认证主体由凭证形态决定（见[会话归属主体](#会话归属主体)）。SDK 只负责把登记结果交给 validator 校验，不提供默认的 validator，也不会自动绕过使用方的身份治理。

下面的示例固定 `worker-id`、用环境变量做最小校验，并以自定义 handler 接管全部任务：

```ts
import {
  Ability,
  DigitalWorker,
  WorkerAuth,
  WorkerIdentity,
  type ProgressReporter,
  type TaskDispatch,
  type WorkerIdentityValidator,
  type WorkerTaskHandler,
} from "taiyiflow-sdk";

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing environment variable: ${name}`);
  }
  return value;
}

/** 自定义 task handler：返回值原样作为任务结果回报平台。 */
class EchoHandler implements WorkerTaskHandler {
  async execute(task: TaskDispatch, progress: ProgressReporter) {
    await progress({ stage: "received" });
    return { task_id: task.taskId, input_value: task.inputValue };
  }
}

/** 身份治理由使用方负责：这里只接受与环境变量一致的 workerId。 */
class ConfiguredIdentityOnly implements WorkerIdentityValidator {
  constructor(private readonly workerId: string) {}

  validate(identity: WorkerIdentity): void {
    if (identity.workerId !== this.workerId) {
      throw new Error("Worker identity does not match TAIYIFLOW_WORKER_ID");
    }
  }
}

const workerId = required("TAIYIFLOW_WORKER_ID");
const worker = new DigitalWorker({
  baseUrl: required("TAIYIFLOW_BASE_URL"),
  auth: WorkerAuth.apiKey(required("TAIYIFLOW_API_KEY")),
  workspace: process.env["TAIYIFLOW_WORKSPACE"] ?? "./worker-workspace",
  identity: new WorkerIdentity(workerId, "Node Digital Worker"),
  abilities: [Ability.files()],
  identityValidator: new ConfiguredIdentityOnly(workerId),
  stateDir: "./worker-state",
  taskHandler: new EchoHandler(),
});

async function stop(): Promise<void> {
  await worker.close();
  process.exitCode = 0;
}
process.once("SIGINT", () => void stop());
process.once("SIGTERM", () => void stop());

await worker.start();
// Worker 已连接并等待平台任务；Ctrl+C 退出。
await worker.wait();
```

自定义 handler 需要遵守两条约定：返回值必须是能序列化为 JSON 的值，它原样成为任务结果；取消与本地脱离经第三个参数 `AbortSignal` 传达，handler 应监听它并及时退出，忽略信号的 handler 会被放弃而不是被等待。

通过 YAML 接入时写法如下（与仓库 `deploy/worker.yml` 一致）：

```yaml
extensions:
  identity-validator: /extensions/worker-extensions.mjs#identityValidator
  task-handler: /extensions/worker-extensions.mjs#EchoHandler
  approval-handler: /extensions/worker-extensions.mjs#approvalHandler
  hooks: []
```

### 观察事件

`WorkerHook` 的全部回调都是观察性质，回调抛出的异常只记日志，并转为 `onError("hook", ...)`，不改变执行、重连与回报。可用的回调是 `onReady`、`onStop`、`onTaskStart`、`onTaskFinish`、`onTaskWaiting`、`onNotification`、`onError` 与 `onEvent`。统一观察点是 `onEvent(event: WorkerEvent)`：

| kind         | action                                              | detail 字段                                                                       |
| ------------ | --------------------------------------------------- | --------------------------------------------------------------------------------- |
| `connection` | `connected` / `disconnected` / `kicked` / `refused` | `reason`（kicked）、`error` 与脱敏后的 `message`（refused）                       |
| `task`       | `started` / `finished`                              | `task_id`、`task_kind`、`state`（仅 finished）                                    |
| `outbox`     | `flushed` / `flush_failed`                          | `reported`/`pending`/`dead_letter`/`reconciled` 计数；失败时 `error` 与 `message` |
| `error`      | 阶段名                                              | `error` 类名与脱敏后的 `message`                                                  |

事件只含标识、状态与脱敏后的错误文本，不含令牌或工具结果正文；没有配置任何 Hook 时不产生事件。`onError(stage, error)` 的阶段包括 `start`、`task`、`drain`、`report-outbox`、`hook`、`license`、`credential`、`notification` 与 `task-result-reconcile`。

## 审批通道

Worker 把审批接到 Agent 的策略级权限入口上，工具分派时依次经过：策略评估 → 策略判定为需要确认（ASK）时进入审批 → 本地裁决写审计。

- **策略评估**：`permissionPolicy`（`readonly`/`confirm`/`auto`，默认 `confirm`）给出基础判定，`permissionSettings` 提供细粒度规则，见[细粒度配置：PermissionSettings](hooks.md#细粒度配置-permissionsettings)；YAML 中对应 `permission-policy` 与 `permission` 段。策略评估超过 30 秒未返回按失败关闭。
- **平台通道**（`approvalChannel: "platform"`，默认）：策略判定为 ASK 时交给 `approvalHandler`（`DecisionEvaluator`），它应当把审批请求登记到平台并等待平台裁决。未配置 `approvalHandler` 时，由 SDK 内置的 `DesktopApprovalForwarder` 转交桌面端审批面板：平台支持挂起（`/api/v1/config` 的 `feature_flags.support_suspend`）时，本次工具调用以挂起结果上报并出现在桌面端审批面板；用户批准后平台续跑，模型重新发起同一个工具调用（工具名与参数相同），Worker 查到该调用已通过就放行一次；驳回或过期后再次发起会重新挂起等待审批；审批仍在等待中则拒绝并提示 `Approval is still pending in the desktop approval panel`。平台不支持挂起时工具调用失败，错误为 `Platform approval is unavailable`。
- **本地通道**（`approvalChannel: "local"`）：同样交给 `approvalHandler`，但额外要求 `approvalAudit`，每次裁决都先写入平台审计。
- 自行配置的 `approvalHandler` 优先于内置转发。审批 handler 必须返回允许或拒绝，仍返回 ASK 视为失败；本地通道缺少 handler 或审计时以 `ToolExecutionError` 写工具失败关闭，不会静默放行。平台已裁决的调用不再写入本地审计。转交桌面端的挂起记录只保存在 Worker 进程内，Worker 重启后会重新发起审批。

## 运行 Worker

### 命令行

```bash
export TAIYIFLOW_API_KEY=your-api-key
taiyiflow-worker --config worker.yml
```

| 项       | 取值                                                                                                                                              |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| 参数     | `-h` 查看帮助；`--config <路径>` 或 `--config=<路径>`，默认取环境变量 `TAIYIFLOW_WORKER_CONFIG`，再默认为 `worker.yml`                            |
| 日志     | 每行一个 JSON 对象写到 stdout，字段 `timestamp`/`level`/`message`，异常记录附 `exception`，另可带 `session_id`/`run_id`/`tool_name`/`duration_ms` |
| 日志级别 | 环境变量 `LOG_LEVEL`，默认 `INFO`；不支持的级别会使启动失败                                                                                       |
| 退出码   | `0` 正常停止；`2` 配置错误、连接就绪超时或系统错误                                                                                                |

进程在收到 SIGINT/SIGTERM，或 Worker 转为 `offline`（例如被踢出）时结束。容器的健康检查与停止宽限期的配置见[健康检查](deployment.md#健康检查)。

### 嵌入自己的程序

```ts
import { createJsonLogger, runWorker } from "taiyiflow-sdk";

// 配置文件只引用环境变量名称，不写入密钥。
const configPath = process.env["TAIYIFLOW_WORKER_CONFIG"] ?? "worker.yml";

const reason = await runWorker(configPath, {
  logger: createJsonLogger(process.env["LOG_LEVEL"] ?? "INFO"),
});
// reason 为 "signal"（收到停止信号）或 "offline"（Worker 转为离线）
```

`runWorker` 默认监听 SIGINT 与 SIGTERM；传入自己的 `signal` 时改为由该 `AbortSignal` 停止 Worker。需要更细控制时直接构造 `DigitalWorker`（签名见上面的示例），手动调用 `start()` 与 `close()`。

## worker.yml 配置参考

`WorkerConfig.load()` 读取 YAML 文件，键名中的 `-` 与 `_` 等价，枚举值大小写不敏感。时长可以写毫秒数或 ISO-8601 的 `PT` 格式（如 `PT15S`、`PT40M`、`PT1H`）。相对路径相对于进程工作目录，而不是配置文件所在目录。

```yaml
base-url: https://your-platform.example.com
# auth-base-url: https://gateway.example.com/xeai
# login-path-patterns: [/sso/auth]
# collaboration-client-type: agentbot
workspace: ./worker-workspace
state-dir: ./worker-state
client-id: worker-client-1
device-id: worker-device-1
auth:
  type: api_key
  token-secret: TAIYIFLOW_API_KEY
  # principal-credential-secret: TAIYIFLOW_PRINCIPAL_CREDENTIAL
identity:
  worker-id: worker-1
  display-name: Node Worker
  role: collaboration_worker
  abilities: [files, search]
  # device-name: backend-worker-1
  # principal-id: assistant-principal-1
recovery-policy: auto
permission-policy: confirm
permission:
  rules:
    - action: deny
      tool-name: shell
      command-prefix: "rm "
  write-confirmation: confirm
  categories:
    shell: confirm
approval:
  channel: platform
request:
  input-type: chat
  output-type: chat
  auto-loop-enabled: false
  image-generation: auto
  # default-flow-id: my-default-flow
execution:
  concurrency: 3
  connect-timeout: PT15S
  drain-timeout: PT30S
  request-timeout: PT30S
  stream-idle-timeout: 1200
  # tool-execution-timeout: PT40M
tools:
  builtin-tools: false
  allowed-shell-commands: []
  media: false
  shell:
    command-timeout: PT30S
  subtask:
    max-tasks: 16
    max-parallelism: 4
    timeout: PT1H
  skills:
    enabled: false
    platform-enabled: false
    default-names: []
    sync-mode: DISABLED
  browser:
    mode: DISABLED
    action-timeout: PT15S
    max-pages-per-session: 10
    execute-js-enabled: false
  request-user-action:
    enabled: false
extensions:
  identity-validator: ./extensions/worker-extensions.mjs#identityValidator
  hooks: []
health_check:
  port: 0
  host: 127.0.0.1
outbox:
  max-entries: 1000
  max-entry-bytes: 1048576
  max-total-bytes: 16777216
  max-retries: 32
```

### 顶层键

| 键                                                                                                                             | 默认值                 | 说明                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------ | ---------------------- | ---------------------------------------------------------------------------- |
| `base-url`                                                                                                                     | 必填                   | 平台地址，同时是 REST、对话与协同连接的基址                                  |
| `workspace`                                                                                                                    | 必填                   | 工作目录，File/Search 等工具的根边界                                         |
| `state-dir`                                                                                                                    | 无                     | Outbox 落盘目录；不配置时 Outbox 仅在内存中，重启即丢失                      |
| `client-id` / `device-id`                                                                                                      | 空                     | 终端标识；`client-id` 缺省生成随机 UUID，`device-id` 缺省取认证形态的设备 ID |
| `auth-base-url`                                                                                                                | `<base-url 源站>/xeai` | persistentToken 换牌基址，须写到 `/xeai`                                     |
| `login-path-patterns`                                                                                                          | `[/login]`             | 登录重定向识别用的路径片段                                                   |
| `collaboration-client-type`                                                                                                    | 按认证形态推导         | 协同握手自报的 `text`/`agentbot`/`assistant`                                 |
| `recovery-policy`                                                                                                              | `auto`                 | 会话恢复策略，`auto`/`manual`                                                |
| `permission-policy`                                                                                                            | `confirm`              | 基础权限策略，`readonly`/`confirm`/`auto`                                    |
| `auth` / `identity` / `permission` / `approval` / `request` / `execution` / `tools` / `extensions` / `health_check` / `outbox` | —                      | 见下表                                                                       |

Node SDK 不支持 `service-base-url`：工具结果一律经 `base-url` 回报，写了该键会直接报错，而不是被忽略。

### 分段键

| 段                          | 键                                                                    | 默认值                                 | 说明                                                                            |
| --------------------------- | --------------------------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------- |
| `auth`                      | `type`                                                                | 必填                                   | `api_key`/`jwt`/`persistent_token`                                              |
| `auth`                      | `token-secret`                                                        | 空                                     | 存放凭证的环境变量名；persistentToken 已有加密凭证时可空                        |
| `auth`                      | `device-id`                                                           | 空                                     | persistentToken 换牌用的设备 ID，优先于顶层 `device-id`                         |
| `auth`                      | `credential-file` / `key-file`                                        | 无                                     | persistentToken 必填，必须不同且位于 workspace 外                               |
| `auth`                      | `principal-credential-secret`                                         | 空                                     | 存放 `tyac-` 接入凭证的环境变量名                                               |
| `auth`                      | `secrets-file`                                                        | 无                                     | 存放两段凭证明文的 JSON 文件路径；与上面两个 `*-secret` 互斥                    |
| `identity`                  | `worker-id` / `display-name`                                          | 空                                     | 固定身份时两者都需要；使用 `worker-registrar` 时只需 `display-name`             |
| `identity`                  | `role`                                                                | `collaboration_worker`                 | 或 `primary_cli`，此时实例 ID 保存在 `<workspace>/instance-id`                  |
| `identity`                  | `abilities`                                                           | `[]`                                   | 能力名列表                                                                      |
| `identity`                  | `device-name`                                                         | 主机名（截断到 64 字符）               | 协同握手的 `device-name`，取不到主机名时为 `node-worker`                        |
| `identity`                  | `principal-id`                                                        | 空                                     | 显式指定会话归属主体                                                            |
| `execution`                 | `concurrency`                                                         | `3`                                    | 同时执行的任务数                                                                |
| `execution`                 | `connect-timeout`                                                     | 15 秒                                  | 协同连接就绪的最长等待                                                          |
| `execution`                 | `drain-timeout`                                                       | 30 秒                                  | 停止时等待在途任务的上限                                                        |
| `execution`                 | `request-timeout`                                                     | 30 秒                                  | REST 请求超时                                                                   |
| `execution`                 | `stream-idle-timeout`                                                 | 1200 秒                                | 对话流空闲看门狗，`0` 关闭                                                      |
| `execution`                 | `tool-execution-timeout`                                              | 无                                     | 工具执行超时                                                                    |
| `outbox`                    | `max-entries` / `max-entry-bytes` / `max-total-bytes` / `max-retries` | `1000` / `1048576` / `16777216` / `32` | Outbox 容量与重试上限                                                           |
| `health_check`              | `port` / `host`                                                       | `0` / `127.0.0.1`                      | 端口为 `0` 时不启动健康检查；非 `0` 时启动只响应 `GET /health` 的本地 HTTP 服务 |
| `tools`                     | `builtin-tools` / `media`                                             | `false`                                | 启用 File/Search/Shell 或媒体理解；Shell 仍需白名单                             |
| `tools`                     | `allowed-shell-commands`                                              | `[]`                                   | 允许的 Shell 命令                                                               |
| `tools.shell`               | `command-timeout`                                                     | 30 秒                                  | 前台 Shell 命令超时                                                             |
| `tools.subtask`             | `max-tasks` / `max-parallelism` / `timeout`                           | `16` / `4` / 3600 秒                   | 受控子任务的装配上限                                                            |
| `tools.skills`              | `enabled` / `platform-enabled` / `default-names` / `sync-mode`        | `false` / `false` / `[]` / `DISABLED`  | 技能供应；`sync-mode` 当前只支持 `DISABLED`，其他值报错                         |
| `tools.browser`             | `mode`                                                                | `DISABLED`                             | `headless` 或 `remote_cdp` 启用浏览器                                           |
| `tools.request-user-action` | `enabled`                                                             | `false`                                | 注册 `request_user_action`                                                      |

`request:` 段是每次 Flow 对话的请求默认值，只填充请求中为空的字段，键使用 kebab-case：`request-type`、`input-type`、`output-type`、`model`、`reasoning`、`internet-search`、`knowledge-scopes`、`knowledge-docs`、`auto-loop-enabled`、`auto-loop-max-rounds`、`image-generation`、`group-id`、`relation-sessions`、`agent-app-id`、`agent-app-owner-id`、`client-context-dir`、`long-term-memory-enabled`、`cross-session-memory-enabled`、`default-flow-id`。其中：

- `input-type`/`output-type` 默认 `chat`，`auto-loop-enabled` 默认 `false`。
- `image-generation` 取 `auto`/`on`/`off`；`on`、`off` 必须加引号，否则 YAML 会解析为布尔值导致配置报错。
- `default-flow-id` 只在派单 payload 缺 `flow_id` 时使用，不进入对话请求。

以下 Python SDK 配置项在 Node SDK 中不受支持，写了会直接报错：`service-base-url`、`request.client-type`、`request.instruction-directories`（Worker 只读取主工作区根目录下的 `AGENTS.md`，见[工作区指令与会话目录](#工作区指令与会话目录)；其他指令文件请作为会话输入传入）。其余未识别的键不会报错，也不会生效，配置后应对照上表逐项检查。

## 受控子任务

任务执行过程中，模型可以调用 `run_subtask` 工具把工作拆成若干子任务。SDK 先通过 REST 在平台创建 `dialogue_subtask` 任务，再根据路由决定在本地执行还是等待远端执行。单次调用的子任务数、并发数与等待时长受 `tools.subtask` 限制，并与平台 `/config` 下发的 `max_parallelism_subtask` 取较小值；平台下发 `0` 时不注册该工具。

- **路由**：显式 `target_client_id` 必须等于本端 client ID（本端未知视为不匹配）；`target_device_id` 只在本端 device ID 已知且不同时判为不匹配；`delivery_policy` 不参与路由。路由到本端且平台尚未派发的子任务由本 Worker 执行并始终等待完成，即使请求 detach 也不会脱离；平台已派发的子任务不再本地派发，`wait_for_completion` 为 `true` 时轮询平台状态，为 `false` 时按 detach 返回。
- **等待与 detach**：`wait_for_completion` 默认 `true`，单个子任务条目上的键存在即覆盖根级值。远程子任务在 `wait_for_completion=false` 且平台尚未派发时立即返回 detach 结果（含 `task_id`、`child_session_id`、`child_run_id`、`source_run_id` 等，`detached: true`），不再进入父任务的取消链；等待中的远程子任务按 250 毫秒间隔轮询平台状态。
- **超时**：单个子任务的 `timeout_seconds` 缺省为 `min(300, 配置上限)`，不能超过配置上限；超时的子任务先在平台取消，再按 `timeout` 返回，不会伪报成功。
- **取消**：父任务被取消时，先取消已创建的子任务，再让父请求以取消原因失败。每个子任务只发起一次平台取消，平台返回的版本号回写后再触发本地取消；平台取消失败只记日志，平台保持权威。
- **创建对账**：创建请求异常或响应无效时，按幂等键或子会话标识查询平台对账，不直接重建；找不到对应任务时结果为 `unknown` 且不执行。
- **模型继承**：父请求的 `model` 连同推理开关、联网搜索、知识范围、技能与工具声明形成能力快照随子任务下发；MCP 服务只下发名称，实际配置由 `subtaskMcpResolver` 在子任务执行时解析，敏感配置不进入快照，未配置解析器时失败关闭。子任务的请求模式只能与父任务持平或降级（`ask` < `plan` < `agent`）。
- **结果聚合**：批量调用按传入顺序的索引聚合，返回 `results`、`count` 与 `successful`。

## 协同主体与待办

### 握手类型与接入凭证

协同 WS 握手的 `client-type` 按 Worker 的认证形态推导：

| 认证形态                                  | 缺省 `client-type` |
| ----------------------------------------- | ------------------ |
| API Key 或 JWT                            | `agentbot`         |
| persistentToken（人账号，未叠加 `tyac-`） | `text`             |
| 叠加 `tyac-` 接入凭证                     | `assistant`        |

顶层 `collaboration-client-type`（直接构造时为 `collaborationClientType`）可显式指定 `text`/`agentbot`/`assistant`。未叠加 `tyac-` 的 persistentToken 是人账号，自报 `assistant` 或 `agentbot` 会在认证和连接之前报 `ConfigurationError`。

```yaml
auth-base-url: https://gateway.example.com/xeai # 换牌基址，可省略
collaboration-client-type: agentbot # 可省略，按认证形态推导
auth:
  type: api_key
  token-secret: TAIYIFLOW_API_KEY
  # 只存环境变量名；值必须以 tyac- 开头（大小写不敏感）
  principal-credential-secret: TAIYIFLOW_PRINCIPAL_CREDENTIAL
identity:
  worker-id: worker-1
  # 可省略：会话归属主体
  principal-id: assistant-principal-1
```

- 接入凭证只经 `X-Taiyi-Principal-Credential` 头发送，叠加在账号凭证之上，用于 Worker 发起的 REST、对话与协同握手；值不进入 URL、日志与异常文本。配置的环境变量缺失、为空或不以 `tyac-` 开头时，加载配置或构造 Worker 报错。
- 接入凭证不在后端 REST 白名单内：带接入凭证的 Worker 调用待办、知会、通知策略接口会在本地被拒绝（`ConfigurationError`），不发起 HTTP。这些调用请使用账号凭证的 Worker。
- 接入凭证是静态配置，失效后需要更换环境变量并重启，SDK 不会自动换新。

接入凭证同样可以叠加在 persistentToken 或部署票据之上，桌面端导出的后台数字助理即以部署票据形态运行：

```yaml
auth-base-url: https://gateway.example.com/xeai # 换牌基址，可省略
auth:
  type: sso_ticket
  secrets-file: /config/taiyiflow-worker.secrets.json
  credential-file: /var/lib/taiyiflow-credentials/credentials.enc
  key-file: /var/lib/taiyiflow-credentials/credentials.key
identity:
  worker-id: 3f2a9c1e-1111-4222-8333-444455556666 # 助理主体 ID
```

- 自行提供 `persistent_token` 时，它与 `device-id` 成对提供，且 `device-id` 必须是该持久令牌**签发时绑定**的那一个，不能事后更换；换牌签名由 `device_id` 计算，不一致会被换牌接口拒绝。
- 叠加后握手缺省 `client-type` 为 `assistant`，不需要（也不应）再写 `collaboration-client-type`。
- 带 `tyac-` 的 Worker 不能调用 `/agents/client/principals/*`，派发待办等操作需另用账号凭证的 Worker。

#### 凭证文件：`auth.secrets-file`

凭证既可以经 `*-secret` 指向的环境变量注入，也可以经 `auth.secrets-file` 指向的文件读取，后者适合不便设置环境变量的部署（例如桌面端导出的部署配置）：

```yaml
auth:
  type: sso_ticket
  secrets-file: /opt/assistant/taiyiflow-worker.secrets.json
  credential-file: /opt/assistant/secure/credentials.enc
  key-file: /opt/assistant/secure/credentials.key
```

```json
{
  "token": "<一次性部署票据>",
  "principal-credential": "tyac-<接入凭证明文>"
}
```

- 文件是 JSON 对象：`token` 必填，对应 `auth.token-secret` 指向的值（`sso_ticket` 形态下是一次性部署票据，`rs256_private_key` 形态下是应用令牌）；`principal-credential` 可选，对应 `auth.principal-credential-secret` 指向的值，仍须以 `tyac-` 开头（大小写不敏感）；`private-key` 可选，对应 `auth.private-key-secret` 指向的值（`rs256_private_key` 形态必填），是 RSA 私钥的 PEM 文本，换行可以写成 `\n`。
- `auth.secrets-file` 不能与 `auth.token-secret`、`auth.principal-credential-secret`、`auth.private-key-secret` 同时出现；文件不存在、无法读取、不是合法 JSON 对象或缺少 `token` 时启动失败。这些报错只包含字段名与文件路径，不包含文件内容。
- 凭证文件含明文，权限应收紧到运行用户（如 `0600`）。SDK 不修改它的权限。
- 它与 `auth.credential-file` 不是一回事：后者是 SDK 自己维护的加密凭证存储（persistentToken 与部署票据必填），前者是部署方提供的明文凭证。
- 相对路径按当前工作目录解析，建议写绝对路径。文件内容不做任何变量展开。

### 工作区指令与会话目录

- **工作区指令**：Worker 启动时，如果配置文件（`worker.yml`）所在目录里有 `AGENTS.md`，会把它复制到主工作区根目录（覆盖同名文件）；没有则保持主工作区原样。每次发起对话时，Worker 读取主工作区根目录的 `AGENTS.md`，作为客户端指令随请求发送，由平台放入系统提示词。
- **会话目录**：任务会话的文件目录仍位于主工作区之下。同一来源身份（同一用户，或同一智能体主体）的会话共用一个子目录，便于跨会话延续同一批文件；Worker 自己发起的任务（定时任务、没有来源身份的任务）固定使用一个专属目录；其他 SDK 调用方创建的会话仍一会话一目录。目录名不包含来源标识。配置 `state-dir` 时，会话与来源身份的对应关系保存在 `<state-dir>/session-owners.json`，Worker 重启后恢复的会话仍落在同一来源身份的目录；不配置时该对应关系只在内存中，重启后恢复的会话退回一会话一目录。

### 会话归属主体

Worker 在每次发起对话时决定会话归属主体 `principal_id`：显式配置的 `identity.principal-id` 优先；否则带接入凭证或使用 API Key/JWT 的 Worker 取协同连接就绪回包中的 `principal_id`；persistentToken 人账号不注入。就绪回包可能晚于 Worker 构造，所以该值在每次请求时读取。

### 设备名

`identity.device-name` 进入协同握手 query 的 `device-name`。留空时取主机名并截断到 64 字符，取不到主机名或主机名为空白时为 `node-worker`；配置中的空白值按留空处理。

### 通知回调与结果对账

- `WorkerHook.onNotification(delivery)` 接收每一条入站通知投递，回调异常被隔离，并以 `onError("notification", ...)` 通知其他 hook。
- 协同连接就绪后请求最近的未回执通知（每页 50 条，最多 20 页），离线期间错过的投递由此补回；失败只记日志。
- 收到 `intent=task_result` 的通知后做只读对账：本地有该任务的执行记录时查询平台任务记录，平台终态与本地终态不一致只告警并回调 `onError("task-result-reconcile", ...)`，不取消、不重放、不改写本地状态。同一「任务 + 状态」只对账一次（有界 1000 条）；查询失败的任务冷却 60 秒；本 Worker 没有执行记录的任务不查询平台。对账查询在后台执行，不占用协同连接的读循环。

### 派发待办与发送知会

```ts
import { NoticeCreate, NotificationPolicy, TodoCreate, type DigitalWorker } from "taiyiflow-sdk";

async function dispatchDailyReport(worker: DigitalWorker): Promise<void> {
  const todo = await worker.dispatchTodo(
    new TodoCreate({ targetPrincipalId: "principal-b", prompt: "整理日报", flowId: "flow-1" }),
  );
  await worker.sendNotice(
    new NoticeCreate({ targetPrincipalId: "principal-b", text: "日报已生成" }),
  );
  const policy = new NotificationPolicy({ channels: ["desktop_ws"] });
  await worker.updateNotificationPolicy("principal-b", policy);
  // todo 是平台返回的待办记录；取出其中的 id 后可查询它最近一次观察到的平台终态
  const todoId = (todo as { id?: string }).id;
  if (todoId) {
    worker.dispatchedTodoStatus(todoId);
  }
}
```

- 端点为 `POST /api/v1/agents/client/principals/todos`、`POST .../notices`、`GET|PUT .../{principal_id}/notification-policy`。未设置的可选参数不发送，由后端取默认值。
- 接口还接受执行选项（`reasoning`、`thinking_effort`、`model`、`internet_search`、`knowledge_scopes`）与 `session_id`（在执行主体名下的已有会话上继续）。`TodoCreate` 目前没有这些字段，需要时直接调用接口。
- `dispatchTodo` 返回平台创建的待办记录；记录中的 `id` 进入有界内存注册表（1000 条，重启后丢失），之后该待办的 `task_result` 通知只更新 `worker.dispatchedTodoStatus(taskId)`，不触发对账查询。
- 知会没有任务生命周期，不登记任何本地状态。

## 工具、技能与浏览器

Worker 的内置工具、媒体、SKILL 和浏览器默认全部关闭，按需打开：

- `tools.builtin-tools: true` 启用 File/Search/Shell；Shell 仍需 `allowed-shell-commands` 白名单。
- `tools.media: true` 可独立启用媒体理解，不隐式开启其他工具。
- `tools.skills.enabled: true` 启用技能供应，可配置 workspace、user、compat、bundled、platform 来源。
- `tools.browser.mode` 取 `headless` 或 `remote_cdp` 启用浏览器；远程浏览器通过 `remote-endpoint-secret` 和可选的 `remote-authorization-secret` 指定环境变量名；网络策略使用 `allowed-hosts` 与 `allowed-cidrs`。
- `tools.request-user-action.enabled: true` 注册 `request_user_action`。

## 限制与安全注意

- **单实例**：同一 `worker-id` 只运行一个实例。SDK 不提供选主、fencing 或主备切换，多实例会互相踢出。
- **本地目录不是沙箱**：workspace 是 File/Search 的路径边界，Shell 与 MCP 的工作目录不是操作系统沙箱。
- **凭证不落普通目录**：API Key、JWT、persistentToken、接入凭证都不写入 workspace 或 state；persistentToken 的加密凭证与密钥必须放在 workspace 之外，权限收紧到运行用户。
- **不重跑修复回报**：终态回报不确定时等待对账或人工处理，重跑会产生重复副作用。
- **不自我升级**：协同连接上的 `release.push` 事件只交给回调观察，不主动回应；版本升级由部署发布链路负责。

## 常见误区

- **`/health` 返回 200 就认为可以接任务**。健康检查响应的 `status` 字段为 `ok`、`degraded` 或 `stopping`；接单就绪以 `connected` 为 `true` 且 `state` 不是 `paused` 为准。
- **进程重启后以为任务已恢复**。重启后只有平台上仍为 `pending` 的任务会自动执行，其余任务靠对账同步状态；挂起的任务靠被动收养，不会被重新执行。
- **以为停止进程会取消平台任务**。停止时在途任务只是本地脱离，平台上保持 `running`。
- **以为断线重连会解除暂停**。显式暂停只能由 `resume()` 解除。
- **把凭证写进 `worker.yml`**。配置里只能写环境变量名或凭证文件的路径；明文凭证放环境变量，或放在 `auth.secrets-file` 指向的独立文件里。
- **`image-generation: on` 不加引号**。YAML 会把它解析为布尔值，配置加载报错。
- **键名拼错却以为生效**。未识别的键不会报错也不会生效，配置后应核对启动日志中的 `client_id` 等信息，或对照上表逐项检查。
- **带接入凭证的 Worker 调用待办接口**。这些接口在本地即被拒绝，需使用账号凭证。
- **期望重连后重放执行中的任务**。`running` 状态的任务只对账不重放，这是为了避免重复副作用。
