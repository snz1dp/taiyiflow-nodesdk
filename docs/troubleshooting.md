# 故障排查

本页面向已经接入 SDK、在运行中遇到问题的 Node.js 开发者。每一条按「现象 → 原因 → 排查步骤 → 处理办法」组织，文中出现的异常类型、配置键、环境变量、日志消息和阈值都与源码一致。涉及平台行为而 SDK 侧只有离线测试覆盖的地方，以[质量验证](verification.md)中列出的范围为准。

## 现象速查表

| 现象                                                                                                  | 章节                                                      |
| ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| REST 调用抛 `ApiError`，`status` 为 401，`detail` 提示「网关返回登录页」或「网关重定向至登录页」      | [REST 401](#rest-401-凭证错误、登录页与登录重定向)        |
| 对话 WS 建连失败（`StreamConnectionError`）或建连后被关闭（`StreamClosedError`，`code` 为 4000–4009） | [对话 WebSocket](#对话-websocket-建连失败或被关闭)        |
| 期望走 WS 实际走了 SSE，或相反                                                                        | [协议选择](#协议选择与预期不符)                           |
| Worker 启动报 `Collaboration connection was not ready before timeout`                                 | [协同连接就绪超时](#协同连接就绪超时)                     |
| 流在一段时间没有事件后以 `StreamIdleTimeoutError` 结束                                                | [流空闲超时](#流空闲超时)                                 |
| 断线后会话落到 `error` 或 `disconnected`，没有自动续跑                                                | [断线与恢复](#断线后没有自动恢复)                         |
| `attach()` / `resume()` 之后没有新输出，或抛 `RecoveryError`                                          | [attach 与 resume](#attach-或-resume-没有产生新输出)      |
| `SessionConflictError`，或对话 WS 关闭码 4009 / 4029                                                  | [会话冲突](#会话冲突)                                     |
| 工具已执行，平台侧看不到结果；日志出现 outbox 告警                                                    | [工具结果回报](#工具结果回报失败与-outbox)                |
| 写工具等了很久，最后以「执行确认已超时」失败                                                          | [审批等待与超时](#工具等待审批后超时失败)                 |
| `session.approve()` / `deny()` 返回 `false`                                                           | [裁决返回 false](#approve-deny-返回-false)                |
| Worker 任务里的写工具没有等待审批就直接失败                                                           | [Worker 审批通道](#worker-中写工具直接失败)               |
| `read_file` / `write_file` / 搜索工具报 `Path escapes sandbox`                                        | [路径越界](#文件与搜索工具报路径越界)                     |
| `shell_exec` 报 `Command not in whitelist` 或 `Command timed out after 30s`                           | [Shell 命令](#shell-命令被拒绝或超时)                     |
| `task_output` / `task_stop` 返回 `Unknown process`                                                    | [后台进程](#后台进程句柄失效)                             |
| stdio MCP server 拉不起来                                                                             | [stdio MCP](#stdio-mcp-启动失败)                          |
| 工具失败，文本为 `Tool is not present in the capability snapshot`                                     | [能力快照](#恢复后工具不在能力快照中)                     |
| 浏览器工具失败，文本提示 `playwright-core is not installed`                                           | [可选依赖](#浏览器工具提示缺少-playwright-core)           |
| `taiyiflow-worker` 启动后立刻退出                                                                     | [Worker 启动即退出](#worker-启动即退出)                   |
| Worker 报 `AuthenticationError: Persistent credentials were rejected`                                 | [persistentToken 凭证](#persistenttoken-凭证失效)         |
| 平台已派单，Worker 没有执行日志                                                                       | [任务未执行](#任务已派发但未执行)                         |
| 任务本地已结束，状态停在 `report_unknown`                                                             | [状态未回报](#任务状态停在-report-unknown)                |
| 停止 Worker 时在途任务被取消                                                                          | [停止时任务被取消](#停止时在途任务被取消)                 |
| `/health` 返回 200，但平台显示 Worker 离线                                                            | [健康检查](#健康检查返回-200-但不接任务)                  |
| 同一 workerId 的任务重复执行或互相踢下线                                                              | [多实例](#同一-workerid-多个实例)                         |
| `LicenseExpiredError`，或对话流以关闭码 4003 结束                                                     | [授权到期](#licenseexpirederror-或对话被-4003-关闭)       |
| `LicenseTerminalLimitError`，Worker 不再重连                                                          | [终端数超限](#licenseterminallimiterror-协同连接停止重连) |
| REST 403，但不确定是不是授权问题                                                                      | [REST 403](#rest-403-但无法确定是否授权问题)              |

## 排查前的准备

先做三件事，后面的每一条排查都会用到。

**1. 打开 SDK 的日志。** SDK 不调用 `console`，默认 logger 什么都不输出，需要使用方显式注入。最省事的方式是输出 JSON 行：

```ts
import { createJsonLogger, TaiyiAgent } from "taiyiflow-sdk";

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing environment variable: ${name}`);
  }
  return value;
}

const agent = new TaiyiAgent({
  baseUrl: required("TAIYIFLOW_BASE_URL"),
  apiKey: required("TAIYIFLOW_API_KEY"),
  flowId: required("TAIYIFLOW_FLOW_ID"),
  logger: createJsonLogger("debug"), // 写到 stdout，每行一个 JSON 对象
});
```

每条日志固定包含 `timestamp`、`level`、脱敏后的 `message`，记录带异常时多一个 `exception` 字段；日志上下文里出现 `session_id`、`run_id`、`tool_name`、`duration_ms` 时会被一并带出，会话与运行标识多数情况下直接写在消息文本中。`taiyiflow-worker` 命令行已经内置了这一步，通过环境变量控制级别：

```bash
LOG_LEVEL=debug taiyiflow-worker --config worker.yml
```

`LOG_LEVEL` 取值必须是 `debug`、`info`、`warn`、`error` 之一（不区分大小写），否则进程以退出码 2 结束，并在 stderr 打印 `Worker failed: Unsupported LOG_LEVEL: ...`。想接入自己的日志库，注入一个实现 `Logger` 接口的对象即可，细节见[可观测性](observability.md)。

**2. 按异常类型和结构化字段判断，不要按错误文本判断。**

```ts
import { ApiError, LicenseError, StreamClosedError } from "taiyiflow-sdk";

try {
  await agent.resolveFlowId();
} catch (error) {
  if (error instanceof LicenseError) {
    // 授权硬限制，不要重试
    process.stdout.write(`${error.code} ${String(error.detail)}\n`);
  } else if (error instanceof StreamClosedError) {
    // 对话 WS 被服务端关闭
    process.stdout.write(`closed: ${error.code}\n`);
  } else if (error instanceof ApiError) {
    process.stdout.write(`${error.status} ${error.detailCode} ${error.method} ${error.path}\n`);
  } else {
    throw error;
  }
}
```

- `ApiError.status` 是 HTTP 状态码；`detail` 是响应体的 `detail`（可能是字符串或对象）；`detailCode` 在 `detail` 是字符串时就是它本身，是对象时取其中的 `code`（或 `detail`）；`errorCode` 是响应头 `x-taiyiflow-error-code`。
- `StreamClosedError.code` 是对话 WS 的关闭码，含义见[传输协议参考](protocol.md)。
- `LicenseError.code` 为 `license_expired` 或 `license_terminal_limit`。
- 用户取消不会变成 SDK 异常：传入 `AbortSignal` 的调用被中止时抛出的是运行时的 `AbortError`。

**3. 记下 `session_id` / `run_id` / `task_id`。** 这三个标识是 SDK 日志与平台侧记录对账的唯一线索。平台是任务、检查点与结果的权威，很多问题的最终判定都要回到平台侧状态。

日志与异常消息默认脱敏 `__TOKEN__=`、`Authorization: Bearer/Basic`、`api_key` / `access_token` / `persistent_token` / `result_token` 的键值、`X-Taiyi-Principal-Credential` 头以及 URL 中的 `user:password@`。排查凭证问题时不要为了「看到完整值」绕过脱敏，脱敏后的文本足以判断是哪一个凭证出了问题。

## 连接与鉴权

### REST 401 凭证错误、登录页与登录重定向

**现象**：`ApiError` 的 `status` 为 401。`detail` 可能是网关或后端返回的原文，也可能是 SDK 自己生成的两种文案之一（常量 `LOGIN_PAGE_DETAIL` 与 `LOGIN_REDIRECT_DETAIL`）：

- `凭证已失效（网关返回登录页），请更新凭证或检查 persistentToken 换牌配置`
- `凭证已失效（网关重定向至登录页），请更新凭证或检查 persistentToken 换牌配置`

**原因**：

1. API Key 或 JWT 本身错误、过期或被吊销。
2. 经网关访问时，凭证已失效，但网关不返回 401，而是返回 200 的登录页 HTML，或返回指向登录页的 301/302/303/307/308。
3. 配置了 `onUnauthorized` 回调，但回调没有真正刷新令牌。

**SDK 的判定规则**（`RestClient` 对每个请求最多重试一次）：

```mermaid
flowchart TD
    A["收到 REST 响应"] --> B{"3xx 且 Location 路径命中登录路径片段?"}
    B -->|是| D["视同 401"]
    B -->|否| C{"JSON 调用的 2xx 响应体不是 JSON 对象或数组?"}
    C -->|是| D
    C -->|否| E{"状态码是 401?"}
    E -->|是| F
    D --> F{"配置了 onUnauthorized 且尚未重试?"}
    F -->|是| G["调用 onUnauthorized，用新令牌重试一次"]
    G --> A
    F -->|否| H["抛出 ApiError，status 为 401"]
    E -->|否| I["按原状态码返回或抛出 ApiError"]
```

几个容易误判的边界：

- 登录路径片段默认只有 `/login`（`DEFAULT_LOGIN_PATH_PATTERNS`），按「`Location` 的路径转小写后是否包含该片段」匹配，因此 `/sso/login`、`/login.html` 都算命中，`/sso/auth` 不算。
- 只有 JSON 调用（`get` / `post` / `patch` / `delete` 等）会把非 JSON 的 2xx 响应体当作登录页；`getBytes` 这类下载调用只判定登录重定向。空响应体不算登录页。
- 指向其他路径的 3xx（例如后端对缺少尾斜杠的路径返回 307 规范化）不触发换牌，按原始状态码抛 `ApiError`。
- 匿名调用（如 `getAnonymous` 读取 `/api/v1/config`）不换牌。

**排查步骤**：

```ts
import { ApiError } from "taiyiflow-sdk";

try {
  await agent.execution.listResumable({ flowId: await agent.resolveFlowId() });
} catch (error) {
  if (error instanceof ApiError) {
    process.stdout.write(`${error.status} ${String(error.detail)}\n`); // 401 与上面两种文案说明是登录面
  } else {
    throw error;
  }
}
```

1. `detail` 是 SDK 的两种文案之一：说明命中了登录页或登录重定向，且换牌后仍然如此，或者根本没有配置换牌回调。走第 2 步。
2. 直接使用 `TaiyiAgent` 时，换牌回调是构造参数 `onUnauthorized`（无参数，可同步或异步）；未配置则 SDK 遇到 401 直接抛错。对话 WS 与 REST 每次请求都通过 `accessToken` 回调（未配置时回落到 `apiKey`）读取令牌，确认回调确实更新了它所读取的令牌来源。
3. 使用 `DigitalWorker` 时，只有 `persistent_token`、`sso_ticket` 认证形态支持自动换牌；`api_key` 与 `jwt` 形态遇到 401 直接失败。
4. 网关的登录页路径不含 `/login` 时，Worker 在 `worker.yml` 顶层配置 `login-path-patterns`（列表，声明即替换默认值）：

```yaml
login-path-patterns: [/sso/auth]
```

代码方式对应构造参数 `loginPathPatterns`。`TaiyiAgent` 的构造参数中没有这一项，因此直接使用 `TaiyiAgent` 时只能识别内置的 `/login`；这类网关下指向非 `/login` 登录页的重定向会表现为原始状态码的 `ApiError(301/302/...)`。

**处理办法**：静态凭证失效只能更换凭证并重启；动态令牌确认刷新链路；网关登录路径特殊时配置 `login-path-patterns`。

### 对话 WebSocket 建连失败或被关闭

**现象**：两类异常。

- `StreamConnectionError`：握手阶段失败（网络不通、TLS 失败、HTTP 升级被拒）。握手超过 `connectTimeoutMs`（默认 10 秒）时报 `WebSocket handshake timed out`。
- `StreamClosedError`：握手成功，之后服务端以某个关闭码关闭连接。

**原因与处理**：握手失败先核对 `baseUrl`（SDK 把 `http(s)://` 映射为 `ws(s)://`，并在其后拼接 `/api/v1/run/{flow_id}/websocket`）与网络连通性。握手成功后被关闭时看 `code`：

| 关闭码 | 含义                            | 处理                                                                                                                                                                                    |
| ------ | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 4000   | WS 端点路径非法                 | 核对 `baseUrl` 是否带多余路径段；`flow_id` 会被原样 URL 编码后进入路径                                                                                                                  |
| 4001   | 鉴权失败                        | 对话 WS 的鉴权只通过 `Authorization: Bearer` 头携带，令牌在每次连接时从 `accessToken` 回调动态读取；若配置了 `credentialHeaders` 且其中含 `Authorization`，以它为准。核对这两个来源     |
| 4002   | 首帧超时或请求非法              | 首帧在连接建立后立即发送（协议要求 10 秒内），之后服务端不再读取该连接，超时在 SDK 侧不会发生；多半是首帧字段不合法，检查是否通过 `flowAdapter` 或直接构造 `ChatRequest` 改动了协议字段 |
| 4003   | 权限、配额、授权或模型 key 被拒 | 不会自动重试；若关闭原因包含授权文案，SDK 抛 `LicenseExpiredError`，否则抛 `StreamClosedError`。见[授权问题](#授权问题)                                                                 |
| 4004   | Flow 不存在或不可用             | 核对 `flowId`；未指定 `flowId` 时 SDK 读取 `/api/v1/config` 的 `default_flow_id`                                                                                                        |
| 4009   | 会话执行冲突                    | 见[会话冲突](#会话冲突)                                                                                                                                                                 |
| 4029   | 会话并发超限                    | 同一会话的并发执行被平台拒绝，见[会话冲突](#会话冲突)                                                                                                                                   |
| 1012   | 服务端重启或排空                | 可恢复的断线，不是错误。见[断线与恢复](#断线后没有自动恢复)                                                                                                                             |

关闭原因的文本可以用 `describeClose(code, reason)` 转换为固定说明。4003 以及 `ApiError` 的 400/401/402/403/404/422 在任何恢复策略下都不会自动重试：它们表示同样的请求再发一次也不会成功；其他关闭码在 AUTO 策略下也要先经过对账（attach → 检查点 resume → 确认执行丢失后才 start），不会盲目重发首帧。

### 协议选择与预期不符

**现象**：配置了 `streamProtocol: "auto"`（默认值），实际使用的协议与服务端配置不一致；或者显式配置了 `"websocket"`，建连失败后直接报错而不是回退。

**原因**：`auto` 读取 `/api/v1/config` 的 `stream_protocol` 并缓存（读取失败时负缓存 30 秒）；读取失败或取值未知时记录一条警告并回退到 WebSocket；只有在 `auto` 模式下，WebSocket **握手失败**（`StreamConnectionError`）才会改用 SSE，握手成功后被关闭不会回退。显式指定 `"websocket"` 或 `"sse"` 时不做任何回退。

**排查与处理**：

```ts
const config = await agent.getServiceConfig({ refresh: true });
process.stdout.write(`${config.streamProtocol}\n`); // 服务端声明的协议
process.stdout.write(`${await agent.protocol.resolve()}\n`); // SDK 实际将使用的协议
```

回退只发生在建连阶段，同一次执行不会因为回退而被启动两次。显式配置优先于服务端声明。

### 协同连接就绪超时

**现象**：`worker.start()` 抛 `RequestTimeoutError`，消息为 `Collaboration connection was not ready before timeout`，可能附带 `(last connection error: <异常类名> (HTTP <状态码>); check worker credentials)`。

**原因**：

- `execution.connect-timeout`（默认 15 秒）内没有收到平台的 `connection.ready`：网络不通、`base-url` 错误，或凭证被拒绝。
- 摘要中出现 `HTTP 401` / `403`：凭证问题，见上一节和[授权问题](#授权问题)。出现 `HTTP 5xx` 或没有状态码：平台或网关侧问题。

**排查步骤**：摘要为了不泄露凭证，只包含最外层异常类名和 HTTP 状态码。完整原因看同一时间段的日志，关键字是 `Collaboration connection failed` 与 `Collaboration connection error`（后者是平台通过 `connection.error` 事件主动拒绝，消息会脱敏后输出）。平台返回 `error_code` 为 `license_terminal_limit` 时见[终端数超限](#licenseterminallimiterror-协同连接停止重连)。

**处理办法**：连接类错误核对网络与 `base-url`；凭证类错误核对 `auth.token-secret` 指向的环境变量是否存在且非空（缺失时启动会更早地以 `Secret is missing or blank: <变量名>` 失败）。

## 流中断与恢复

### 流空闲超时

**现象**：流在较长时间没有收到任何事件后抛出 `StreamIdleTimeoutError`（`Stream idle timeout after 1200000ms`），会话落到 `error`（MANUAL）或进入自动恢复（AUTO）。

**原因**：`streamIdleTimeoutMs`（默认 1 200 000 毫秒，即 20 分钟）是流级看门狗。每收到一个事件就重置计时；有工具正在执行时，看门狗改用工具周期，取「所有已注册工具的 `maxExecutionTimeMs` 最大值 + 60 秒」与 31 分钟中的较大者；如果显式配置了 `toolExecutionTimeoutMs` 且更大，则以它为准。因此媒体理解、子任务这类长工具以及等待审批的工具不会触发空闲超时。

**排查步骤**：确认超时发生在「等待平台输出」阶段还是「工具执行」阶段。前者通常是服务端长时间没有推送任何事件（包括心跳）；后者检查自定义工具是否通过 `agent.registerTool(name, handler, { maxExecutionTimeMs })` 声明了足够的时长。

**处理办法**：自定义长时长工具声明 `maxExecutionTimeMs`；确需放宽时调整 `streamIdleTimeoutMs`（0 表示禁用空闲检查，但工具周期仍然生效）。Worker 对应 `execution.stream-idle-timeout` 与 `execution.tool-execution-timeout`。不要用调大超时来掩盖网络中断，网络中断应表现为连接错误而不是空闲超时。

### 断线后没有自动恢复

**现象**：`for await` 抛出异常，或者正常结束但 `session.state` 是 `disconnected` / `error` / `paused` / `suspended` 而不是 `done`。

**原因**：恢复策略默认是 `recoveryPolicy: "manual"`。MANUAL 下，可恢复的断线（服务端排空 1012、attach 到冻结快照、网络冻结后的关闭）落 `disconnected` 并正常结束流；其他连接异常落 `error` 并抛出。两者都等待调用方选择 `attach()` / `resume()` / `retry()`。

**排查步骤**：先看 `session.state`，再看日志中的恢复决策。若已配置 `"auto"` 仍未续跑，按下面的顺序核对：

1. 会话落 `paused`：平台检查点带有 `requires_user_resume`（对应 `event.isUserPauseCheckpoint`），或本次暂停由用户发起，必须由用户显式 `resume()`。
2. 会话落 `suspended`：运行在等待外部工具结果（`waiting` 检查点），平台收到回填结果后会驱动恢复，SDK 不会也不应主动启动。
3. 抛 `RecoveryError("Automatic recovery is unsafe after report failure")`：本次执行中有工具结果回报失败且未能写入 Outbox，自动恢复被标记为不安全，避免重复副作用。先解决回报问题（见[工具结果回报](#工具结果回报失败与-outbox)）。
4. 抛 `RecoveryError("Recovery attempts exhausted")`：每轮对账都没有得到可执行的结论（平台不可达、状态未知、检查点租约被其他恢复持有）。默认只尝试 2 轮（`recoveryMaxAttempts`），退避 500 毫秒起、上限 5 秒（`recoveryMinBackoffMs` / `recoveryMaxBackoffMs`）。平台短时抖动时可以适当调大尝试次数与上限。
5. 抛 `RecoveryError("Server execution is no longer safely recoverable")`：执行已丢失，但本次执行期间观察到过工具调用，或检查点带有不确定副作用的调用，SDK 不会自动重跑。
6. 抛 `RecoveryError("Resume stream establishment timed out after 60s")`：resume/attach 建流后 `resumeEstablishTimeoutMs`（默认 60 秒，0 禁用）内没有收到首个事件。

**处理办法**：恢复的决策顺序与守卫条件见[执行控制与恢复](execution-control.md)。需要人工接管时，先查看平台侧事实，再选择入口（见下一节）。

### attach 或 resume 没有产生新输出

**现象**：`session.attach()` 返回的流很快结束；`await session.resume()` 抛 `RecoveryError("No resumable checkpoint found")`、`RecoveryError("No run or checkpoint is available to resume")` 或 `RecoveryError("No run is available to attach")`。

**原因**：`attach` 与 `resume` 都不创建新执行。`attach` 只是重新订阅原 run 的事件，run 已经结束就没有事件可收；`resume` 需要平台存在状态为 `ready` 或 `paused` 的检查点，`waiting` 状态的检查点不能由客户端续跑（抛 `RecoveryError("Checkpoint is waiting for external tool results")`）。两者都要求会话处于 `paused` / `suspended` / `disconnected` / `error` 之一（`resume(checkpoint)` 额外允许 `idle`）。

**排查与处理**：

```ts
const flowId = await agent.resolveFlowId();
const checkpoints = await agent.execution.listResumable({ flowId, sessionId: session.sessionId });
for (const item of checkpoints) {
  process.stdout.write(`${item.id} ${item.status}\n`);
}
const status = await agent.sessionStatus(session.sessionId);
process.stdout.write(`${status?.["run_status"]} ${status?.["executing"]}\n`); // undefined 表示平台没有该会话
```

- 有可用检查点：`await session.resume(checkpoint)`。
- 没有 run 可续：需要续做用 `session.retry()`，重放原输入用 `await session.repeat()`；两者都创建新 run。
- 不要用 `session.chat()` 重发原输入来「修复」，这会创建新 run 并可能重复工具副作用。

### 会话冲突

**现象**：`SessionConflictError`，或 `StreamClosedError`（`code` 为 4009 或 4029）。常见消息：

- `Session ID is already registered: ...`：同一个 `session_id` 被两个 `AgentSession` 对象使用。
- `Maximum number of sessions reached: 100`：超过 `maxSessions`（默认 100）。
- `Maximum concurrent executing sessions reached: N`：并发执行数达到 `maxSessionConcurrency`；未配置时取服务端 `/api/v1/config` 的 `client_max_session_concurrency`（`0` 表示禁止新对话）。
- `Resume lease is already held for checkpoint ...`：同一检查点正在被另一个恢复流程使用。
- `Session cannot start a new run: ...` / `Session cannot be recovered: ...` / `Session cannot be paused: ...` / `Session cannot be cancelled: ...`：当前状态不允许该操作，消息中给出了实际状态（状态值均为小写，如 `paused`、`suspended`）。

**原因**：SDK 在进程内保证一个 `session_id` 只有一个 `AgentSession`、一个检查点同一时刻只有一个恢复者；平台保证一个会话同一时刻只有一个活跃 run（4009）。

**处理办法**：并行任务使用不同的会话；同一个会话的恢复与人工重试不要并发进行；并发上限不足时调整 `maxSessionConcurrency` 或服务端配置。4009 表示平台上该会话已有活跃执行，先用 `attach()` 对账，不要直接 `retry()`。

### 工具结果回报失败与 Outbox

**现象**：

- 事件流抛出 `ToolExecutionError("Failed to report tool result for call ...")`，或流 Hook 的 `onError` 收到它。
- Worker 日志出现 outbox 相关告警，`WorkerHook.onError` 收到 stage 为 `report-outbox` 的错误，`onEvent` 收到 `outbox` 类的 `flush_failed` 事件。
- `agent.outbox.listAll()` 中持续有 `status` 为 `pending` 的记录，或出现 `dead_letter` 状态的记录（`lastError` 记录了最后一次失败原因）。

**原因**：工具结果只通过 `POST /api/v1/agents/client/call/result` 回报，不经对话 WS。每条结果先写入 Outbox 再发送，发送失败时按错误类型区分：

| 回报错误                                                                | 处理                                                     |
| ----------------------------------------------------------------------- | -------------------------------------------------------- |
| 网络错误、HTTP 401/403/408/429、5xx                                     | 保留在 Outbox，按指数退避（上限 300 秒）补传             |
| HTTP 400 且 `detailCode` 为 `tool_call_paused` 或 `tool_call_cancelled` | 平台已作废该调用（用户暂停或已取消），丢弃记录，不再补传 |
| 其他 4xx（请求本身有缺陷）                                              | 转为死信，不重试                                         |
| 同一调用已有内容不同的终态记录                                          | 抛 `ReportConflictError`，以平台记录为准，记录转为死信   |

Outbox 的容量限制默认为 1000 条、单条 1 MiB、总容量 16 MiB、单条最多重试 32 次，超出时抛 `OutboxError`（`Outbox bounds exceeded`、`Outbox entry exceeds max-entry-bytes`），此时 SDK 会放弃持久化、直接尝试回报一次。未配置 `stateDirectory` 时 Outbox 只在内存中，进程重启后未补传的记录会丢失；需要跨重启补传时配置 `stateDirectory`（Worker 为 `state-dir`），文件型 Outbox 会把损坏的记录移入隔离目录并记录 `Quarantined a report outbox record` 警告。

**处理办法**：

- 回报失败后不要重跑工具。记录仍在 Outbox 中，`attach()`、`resume()` 与 Worker 重连就绪时都会自动补传。
- 死信由 `agent.reconcileDeadLetters()` 对照平台的工具调用记录处理：平台已收到、已冻结或已取消的记录被删除，状态未知的记录保留且永不重发。Worker 在每次连接就绪时自动执行这一步。
- Outbox 持续打满说明回报链路长期不可用，先修连接与凭证，再处理积压。
- `ReportConflictError` 表示平台已有不同的终态，不要删除本地记录后重发。

## 工具与审批

### 工具等待审批后超时失败

**现象**：默认权限策略 `confirm` 下，写类工具（如 `write_file`）的事件已经收到，但工具迟迟不执行；约 5 分钟后模型的回复中提到「执行确认已超时」，工具以失败结束。调用方不会收到异常。

**原因**：`confirm` 策略对写操作返回 `ASK`，工具调用在会话级登记等待裁决，直到 `session.approve(callId)` / `session.deny(callId)` 或等待超过 `permissionTimeoutMs`（默认 300 000 毫秒，`0` 表示永不超时）。超时按**拒绝**处理：工具得到一个失败结果，错误文本是固定的超时说明，随后照常回报平台，模型据此改用其他方案。

```text
工具 write_file 的执行确认已超时（等待用户确认超过 300 秒），用户未及时响应。请尝试其他不需要用户确认的方案，或在用户在线时重新尝试。
```

`ApprovalTimeoutError` 虽然在包根导出，但它只在 SDK 内部的审批登记表中产生，随后会被转换成上面这样的失败结果，调用方捕获不到它。

**排查步骤**：确认事件流是否有消费者在处理工具事件。SDK 在把工具事件交给消费者之前就登记了审批请求，因此读到工具事件后立即裁决一定有效：

```ts
import { EventType } from "taiyiflow-sdk";

for await (const event of session.chat("把结果写入 notes.md")) {
  if (event.messageText !== undefined) {
    process.stdout.write(event.messageText);
  } else if (event.isTool || event.isType(EventType.CLIENT_TOOL)) {
    const callId = (event.data as { function?: { id?: string } }).function?.id;
    if (callId) {
      session.approve(callId); // 或 session.deny(callId, "原因")
    }
  }
}
```

等待审批期间流保持打开，看门狗使用工具周期，不会因等待而触发空闲超时。

**处理办法**：需要人工确认的场景实现审批交互；无人值守场景显式选择 `permissionPolicy: "auto"` 或通过 `permissionSettings` 配置规则，而不是全局放开。`readonly` 策略下名单外的写工具直接被拒绝，错误文本形如 `只读模式仅允许白名单内的只读工具 (<name>)，可通过显式 allow 规则豁免`。权限策略的细节见[钩子与权限审批](hooks.md)。

### approve / deny 返回 false

**现象**：`session.approve(callId)` 或 `session.deny(callId)` 返回 `false`。

**原因**：`callId` 不在待审批集合中：拼写错误、该调用已被裁决过（重复回执）、等待已超时，或者会话已经被暂停、取消、中断（此时所有待审批项一并拒绝，`close()` 同样如此）。`false` 表示回执无效，不表示「拒绝成功」。

**处理办法**：`callId` 从工具事件的 `data.function.id` 读取，不要自行拼接；每个调用只裁决一次。需要知道当前有哪些待审批项时，注册 `PermissionHook` 观察每次判定。

### Worker 中写工具直接失败

**现象**：Worker 任务中的写工具没有等待审批，直接以失败结束。模型看到的错误文本通常是以下之一（前缀为 `Permission check failed: `）：

- `Platform approval is unavailable; configure a platform-backed approval handler`
- `Local approval callback is not configured`
- `Local approval decisions require a platform approval audit`
- `Approval handler must return ALLOW or DENY`
- `Permission policy evaluation timed out after 30s`

**原因**：Worker 的审批通道默认是平台通道，但无论哪种通道，策略返回 `ASK` 后都必须有一个审批处理器来给出最终裁决；没有处理器、本地通道缺少审计适配器、处理器又返回 `ASK`，都会让写工具失败关闭。这是设计行为：Worker 没有人在场，不能无限等待。

**处理办法**：按[数字员工](digital-worker.md)配置 `extensions.approval-handler`（实现 `PermissionHook`，内部对接平台审批）；`approval.channel: local` 时还必须同时配置 `extensions.approval-audit`。自定义的策略实现必须在 30 秒内返回，否则同样失败关闭。

### 文件与搜索工具报路径越界

**现象**：`read_file` / `write_file` / 列目录 / 搜索工具返回失败，错误文本包含 `Path escapes sandbox: <路径>`；`shell_exec` 的 `cwd` 报 `Working directory escapes the shell sandbox`。

**原因**：文件与搜索工具只能访问**会话工作区**——`workspace` 根目录下按 `flow_id` 与 `session_id` 派生的一个子目录，不是配置的 `workspace` 根目录本身。路径经过符号链接解析后必须仍在该子目录内；`write_file` 还会拒绝经由符号链接写入（`Symbolic link writes are not allowed`）。这是安全边界，不是缺陷。

**排查与处理**：用 `agent.workspaceFor(flowId, sessionId)` 查询当前会话的实际目录，把需要读写的文件放到那里。工作区不是操作系统沙盒，部署时仍应使用低权限用户与进程隔离。更多规则见[插件与工具](plugins.md)。

### Shell 命令被拒绝或超时

**现象**：`shell_exec` 返回 `Command not in whitelist: <命令>`，或 `Command timed out after 30s`；`auto` 策略下高危命令被守卫拒绝。

**原因**：

- `allowedShellCommands` 默认为空，任何命令都不放行。
- 单条命令的执行时间超过 `shellCommandTimeoutMs`（默认 30 000 毫秒；Worker 为 `tools.shell.command-timeout`）。
- SDK 用 `spawn` 启动命令且不启用 shell 选项，命令按参数数组执行，管道、重定向、变量展开等 shell 语法不会被解释。确需 shell 语法时显式把 `sh` / `-c` 放进命令与白名单，并自行承担审计责任。

**处理办法**：把需要的命令名加入白名单；长命令改为后台进程工具（`shell_exec` 的后台模式配合 `task_output`），或调大超时。`auto` 策略的守卫规则见[钩子与权限审批](hooks.md)。

### 后台进程句柄失效

**现象**：`task_output` / `task_stop` 返回 `Unknown process`。

**原因**：后台进程句柄是 SDK 进程内的私有标识，不是平台 taskId，也不是操作系统 PID。进程重启后旧句柄不再有效。会话被取消、`session.close()` 以及 Agent / Worker 关闭都会停止对应的后台进程；一次运行到达终态（如 `done`）不会停止。

**处理办法**：重启后重新创建任务。不要根据旧 PID 手动 `kill`，停止操作只针对当前进程内注册表里的进程树。

### stdio MCP 启动失败

**现象**：工具调用返回 `ConfigurationError: Stdio MCP command is not allowed`、`Stdio MCP environment variable is not allowed`、`Stdio MCP cwd escapes its workspace`，或 `McpError: Unable to start MCP stdio process` / `MCP stdio process exited`。

**原因**：stdio MCP 的命令与环境变量默认全部拒绝，必须在 `StdioMcpPolicy` 的 `allowedCommands` / `allowedEnvironment` 中显式放行；进程的工作目录限定在会话工作区内；配置按参数数组解析，不经过 shell。

**处理办法**：按 [MCP 接入](mcp.md)配置放行清单。敏感环境变量不会写入日志或持久化，排查时不要试图从日志里找密钥。

### 恢复后工具不在能力快照中

**现象**：`resume()` 之后平台回调某个客户端工具，工具直接以 `Tool is not present in the capability snapshot` 失败。

**原因**：恢复首帧会携带本次运行允许的工具绑定快照，之后到达的工具调用只有在快照内才会被分发。工具是在原运行开始之后才注册的，或注册时没有提供 `definition`（没有声明的工具不会进入快照）时，就会出现这一失败。

**处理办法**：在调用 `chat()` 之前用 `agent.registerTool(name, handler, { definition })` 注册完整的工具声明；恢复一个旧运行前确认当前进程注册的工具集合与原运行一致。失败结果已经回报平台，模型会据此改用其他工具，不需要人工补发。

### 浏览器工具提示缺少 playwright-core

**现象**：浏览器工具调用失败，文本为 `playwright-core is not installed: it is an optional peer dependency of the browser tools`；或 `set_browser_type` 返回不支持（浏览器能力只支持 Chromium）。

**原因**：核心包不依赖 `playwright-core`，它在第一次使用浏览器工具时才会被动态加载；运行环境没有安装时不会抛出到调用方的异常，而是形成一条失败的工具结果。

**处理办法**：在项目中执行 `npm install playwright-core`（版本需满足包内声明的可选同伴依赖范围）并准备好 Chromium 可执行文件；不需要浏览器工具的进程不受影响。细节见[浏览器工具](browser.md)。

## Worker

### Worker 启动即退出

**现象**：`taiyiflow-worker` 启动后很快退出，退出码非 0。

**原因**（按日志区分）：

| 日志或输出                                                                           | 原因                                                                                 |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| stderr 打印用法说明，退出码 2                                                        | 命令行参数不合法                                                                     |
| stderr 打印 `Worker failed: Unsupported LOG_LEVEL: ...`，退出码 2                    | `LOG_LEVEL` 取值非法                                                                 |
| `Worker failed: Secret is missing or blank: <变量名>`，退出码 2                      | `auth.token-secret` 或 `auth.principal-credential-secret` 指向的环境变量不存在或为空 |
| `Worker failed: extensions.identity-validator is required`，退出码 2                 | `worker.yml` 没有配置身份校验扩展                                                    |
| `Worker failed: Unable to load worker YAML configuration`，退出码 2                  | 配置文件不存在或不是合法 YAML                                                        |
| `Worker failed: Worker configuration must be a mapping` 及其他配置校验消息，退出码 2 | YAML 结构或取值不合法                                                                |
| `Worker failed: Collaboration connection was not ready before timeout`，退出码 2     | 连接就绪超时，见[协同连接就绪超时](#协同连接就绪超时)                                |
| 未捕获的 `AuthenticationError: Persistent credentials were rejected ...`             | 凭证被拒绝，见下一节                                                                 |

启动阶段收到 SIGTERM 时进程以退出码 0 正常结束，属于正常行为。

**处理办法**：Worker 的日志是 stdout 上的 JSON 行，先看 `message` 与 `exception` 字段。`extensions.*` 的取值是 `模块路径#导出名`（不带 `#` 时使用模块的默认导出；相对路径相对于进程工作目录解析），SDK 会以无参方式实例化类并检查所需方法存在，不存在时报 `Extension <path> does not provide <method>()`。

### persistentToken 凭证失效

**现象**：`AuthenticationError`，消息为下列之一：

- `Persistent credentials were rejected (HTTP 400|401|403|410)`：平台明确拒绝了持久令牌。
- `Persistent credentials were rejected`：换牌接口返回的响应体 `code` 不为 0。
- `Persistent credential exchange failed (HTTP <状态码>)` 或 `Persistent credential exchange failed (<异常类名>)`：换牌接口返回了其他错误，或网络、TLS 层失败。
- `凭证已失效（网关返回登录页）…`：换牌接口被网关的登录页拦截。

**原因与处理**：

- 前两种情况下 SDK 会清空本地加密凭证存储（`auth.credential-file`），需要重新获取 `persistentToken` 并更新环境变量后重启。注意 `persistentToken` 是一次性轮换的：如果新令牌已经写入凭证文件而旧的环境变量被再次使用，同样会被拒绝。
- 先核对 `auth.device-id`（未配置时为顶层 `device-id`）是否等于该 `persistentToken` **签发时绑定**的 `device_id`。换牌签名由 `device_id` 与盐值计算，令牌正确但设备 ID 不一致时换牌同样被拒绝；此时更换令牌无效，应改回签发时的设备 ID，或用当前设备 ID 重新签发令牌。
- 后两种情况本地凭证保留，恢复网络或网关后重启即可。换牌接口的登录页判定只识别 `/login` 路径。
- 换牌接口位于身份服务的 `/xeai` 下（`/xeai/sso/salt`、`/xeai/sso`）。`auth-base-url` 须写到 `/xeai`（如 `https://gateway.example.com/xeai`），SDK 只在其后拼接 `/sso/salt` 等路径，`/xeai` 挂在任意上级目录均可；未配置时使用 `base-url` 源站下的 `/xeai`。

Worker 运行期间 REST 调用遇到 401 时，`persistent_token`、`sso_ticket` 形态会自动换牌一次并重试；`api_key` / `jwt` 形态不支持换牌，401 直接失败。

### 部署票据失效

**现象**：`auth.type` 为 `sso_ticket` 的实例首次启动时报 `AuthenticationError`，消息为 `部署票据无效或已过期，请在桌面端重新导出部署配置`。

**原因与处理**：

- 部署票据自桌面端导出起 30 分钟内有效且只能用一次，超时、已使用过或凭据文件被改动都会被拒绝；SDK 不清除已保存的凭证，也不会在消息里带上票据本身。
- 在桌面端重新导出部署配置（或重新「部署到后台」）。重新导出会重置接入凭证，上次导出的配置随之失效。
- 加密凭证存储里已有持久令牌时票据不会被使用；出现该说明说明本地没有可用的持久令牌。`auth.credential-file` 与 `auth.key-file` 须放在持久卷上，否则实例重建后会再次需要票据。
- 保存下来的持久令牌连续 30 天未被使用会过期，之后同样须重新导出部署配置。此时实例已保存的持久令牌被平台拒绝，消息为 `助理登录凭证已失效，请在桌面端重新导出部署配置`；SDK 清除加密凭证存储，重新导出后用新票据重新申请。

### 任务已派发但未执行

**现象**：平台侧任务处于已派发状态，Worker 没有对应的执行日志，`WorkerHook.onTaskStart` 未被调用。

**原因**（按可能性排序）：

1. **running 回报失败**。任务必须先成功回报 `running` 才会执行；回报失败时任务不执行，本地状态为 `report_unknown`。看日志中是否有回报异常。
2. **Worker 处于暂停或离线**。显式 `await worker.pause()` 后，重连不会自动恢复接单，必须 `await worker.resume()`。健康检查的 `state` 字段为 `paused` 或 `offline` 时即属此类。
3. **并发已满**。`execution.concurrency`（默认 3）个任务正在执行时，新任务在有界队列中等待（队列容量 128），超过后任务被拒绝受理。
4. **同一 Flow 与会话串行**。默认路由下，同一 `flow_id` + `session_id` 的任务按顺序执行，前一个未结束后一个不会开始。
5. **重连对账不重放**。重连后平台补发的任务快照若状态为 `dispatched` / `acknowledged` / `running` / `pending`，SDK 只登记状态，不重新执行——因为无法判断原执行是否已经产生副作用。只有平台明确以 `pending` 状态重新派发且未被取消的任务才会执行。
6. **任务类型没有处理器**。非默认路由的任务类型需要配置 `extensions.task-handler`，否则执行时报 `No worker task handler is configured for <task_kind>`。

**排查步骤**：

```bash
curl -s http://127.0.0.1:8080/health
# {"status":"ok","state":"busy","connected":true,"active_tasks":3,"outbox_pending":0,"last_heartbeat_at":"..."}
```

结合 `WorkerHook.onEvent` 的 `task` 类事件（`started` / `finished`）与平台侧任务状态对照。

### 任务状态停在 report_unknown

**现象**：`worker.taskState(task)` 返回 `report_unknown`，任务的终态没有出现在平台上。

**原因**：终态（success / failed / timeout / cancelled）回报失败时，本地状态置为 `report_unknown`，待回报的内容保留在内存中。不要通过重跑任务来修复，重跑会产生重复副作用。

**处理办法**：Worker 每次连接就绪时自动重试所有 `report_unknown` 的终态回报；长期未决时人工核对平台侧任务记录后处置。`cancelled` 的终态确认需要协同连接可用，连接不可用时同样进入 `report_unknown`，连接恢复后补报。

### 停止时在途任务被取消

**现象**：发送 SIGTERM 后，部分在途任务在平台上被标记为 `cancelled`，日志出现 `Worker drain timed out`。

**原因**：停止时 Worker 先把任务从本地分离（平台侧保持 `running`，本地状态为 `report_unknown`），再等待在途任务最多 `execution.drain-timeout`（默认 30 秒）；超过时限仍未结束的任务被中止本地执行（再有 5 秒宽限，之后记录 `Worker tasks did not stop in time after abort`），并按取消回报。

**处理办法**：容器的 `stop_grace_period` 与 systemd 的 `TimeoutStopSec` 必须大于 drain 超时加上终态回报所需的时间；长任务场景相应调大两层配置。被分离的任务在 Worker 重启后通过 attach/resume 继续，不需要人工重派。

### 健康检查返回 200 但不接任务

**现象**：`/health` 返回 200，平台显示 Worker 离线或不派单。

**原因**：`/health` 对任何 `GET /health`（或 `/health/`）请求都返回 200，其他路径返回 404；它表示进程存活。是否可接任务要看响应体（与 `worker.healthStatus()` 一致）：

| 字段                | 含义                                                                    |
| ------------------- | ----------------------------------------------------------------------- |
| `status`            | `ok` 表示协同连接已建立；`degraded` 表示未建立；`stopping` 表示正在停止 |
| `state`             | `online` / `busy` / `paused` / `offline`                                |
| `connected`         | 协同 WS 当前是否连通                                                    |
| `active_tasks`      | 正在执行的任务数                                                        |
| `outbox_pending`    | 待补传的工具结果数（未配置 `state-dir` 时恒为 0）                       |
| `last_heartbeat_at` | 最近一次收到平台入站消息的时间                                          |

**处理办法**：就绪探针应检查 `status` 是否为 `ok`，而不是只看 HTTP 状态码。`status` 为 `degraded` 按[协同连接就绪超时](#协同连接就绪超时)排查；`state` 为 `paused` 时调用 `worker.resume()`。健康检查端口由 `health_check.port` 启用，默认关闭，默认只监听 `127.0.0.1`。

### 同一 workerId 多个实例

**现象**：任务重复执行，或日志中反复出现被踢下线的记录、`WorkerHook.onEvent` 收到 `connection` 类的 `kicked` 事件。

**原因**：同一个 workerId 只允许一个实例在线。SDK 不提供选主或 fencing 机制，平台会让新连接踢掉旧连接。收到 `kicked` 后 Worker 关闭自己的连接、不再重连并进入离线状态，`worker.wait()` 随之返回。

**处理办法**：部署层保证单实例：systemd 每个 workerId 一个模板单元；Kubernetes 使用单副本的 StatefulSet，或 Deployment `replicas=1` 配合 `Recreate` 更新策略。原因由 `kicked` 事件的 `reason` 区分；若使用 `tyac-` 接入凭证且原因包含「凭证」字样，会额外通过 `WorkerHook.onError("credential", AuthenticationError(...))` 通知，此时需要更换凭证并重启。

## 授权问题

### LicenseExpiredError 或对话被 4003 关闭

**现象**：新对话失败，异常为 `LicenseExpiredError`（`code` 为 `license_expired`）；或 `StreamClosedError`（`code` 为 4003）。Worker 启动时 `WorkerHook.onError("license", LicenseExpiredError(...))` 收到到期预警。

**原因**：平台授权到期（含宽限期耗尽）或尚未生效。SDK 通过三种信号识别：REST run/SSE 入口返回 403 且 `detail` 精确等于后端的授权守卫文案（「产品服务授权已到期，请联系厂商购买授权」或「产品服务授权尚未生效，请核对授权开始时间」）；对话流 `error` 事件的 `data.type` 为 `license_expired`；关闭码 4003 的关闭原因中包含授权文案。授权拒绝属于硬限制：不重试、不换牌、不自动恢复。

**排查步骤**：`/config` 与 `/version` 不受授权阻断，可以直接读取：

```ts
const config = await agent.getServiceConfig({ refresh: true });
const summary = config.license;
if (summary) {
  process.stdout.write(
    `${String(summary.startTime)} ${String(summary.endTime)} ${summary.expired} ${summary.licensed}\n`,
  );
}
const version = await agent.probes.version(); // GET /api/v1/version
process.stdout.write(`${version["support"]} ${version["end"]}\n`);
```

**处理办法**：联系平台方续购或核对授权开始时间。授权到期只拦截新执行的入口，在途执行的 attach/resume、执行控制与结果回报不受影响。到期时平台可能在回答末尾追加警示文本，SDK 按普通文本透传。

### LicenseTerminalLimitError 协同连接停止重连

**现象**：Worker 的协同连接被平台以 `connection.error` 拒绝，`error_code` 为 `license_terminal_limit`，日志出现 `Collaboration connection refused by license terminal limit`，`WorkerHook.onError("license", ...)` 收到 `LicenseTerminalLimitError`，之后 Worker 不再重连并进入离线。

**原因**：在线终端数超过全局上限。SDK 主动停止重连，避免持续冲击平台。

**处理办法**：减少在线终端连接或扩容授权，然后重新启动 Worker。终端上限可以在 `/config` 的 license 摘要 `terminalLimit` 字段中查看。

### REST 403 但无法确定是否授权问题

**现象**：run/SSE 入口抛 `ApiError`，`status` 为 403，`detail` 是一段中文文案。

**原因**：后端该入口的 403 没有结构化 `code`。SDK 只把 `detail` 精确等于上述两种授权文案的 403 归一为 `LicenseExpiredError`，其余 403 保持 `ApiError`。所有 403 都不会被自动重试，也不会触发换牌。

**处理办法**：先按上一节用 `/config` 的 license 摘要预检授权状态；排除授权问题后再核对账号权限、配额与模型 key。

## 仍无法定位时

收集以下信息后向平台方或 SDK 维护方反馈（注意脱敏）：

- SDK 版本（`npm ls taiyiflow-sdk`）、Node.js 版本（`node --version`）、操作系统。
- 异常类型与完整堆栈（默认已脱敏），以及 `session_id` / `run_id` / `task_id`。
- `LOG_LEVEL=debug` 下对应时间段的 JSON 日志。
- 平台侧对应时间的 run 状态、检查点列表与工具调用记录。

## 相关文档

- [传输协议参考](protocol.md)：关闭码、REST 错误结构、登录重定向判定
- [执行控制与恢复](execution-control.md)：恢复决策顺序、Outbox 语义、授权硬限制
- [钩子与权限审批](hooks.md)：权限策略、ASK 审批、Shell 守卫
- [数字员工](digital-worker.md)：任务生命周期、重连对账、`worker.yml` 配置参考
- [可观测性](observability.md)：日志、Worker 事件回调、OpenTelemetry
- [部署](deployment.md)：健康检查、信号处理、单实例约束
- [质量验证](verification.md)：离线门禁与需要在真实环境验证的范围
