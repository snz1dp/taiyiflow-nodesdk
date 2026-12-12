# 可观测性

SDK 提供三层互补的可观测能力，全部**默认关闭或零副作用**，由调用方显式启用：

| 层                    | 入口                                                              | 用途                                                       |
| --------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------- |
| 结构化日志            | 构造选项 `logger`，配合 `createJsonLogger` 或自己的 `Logger` 实现 | 接收 SDK 的日志并接入既有日志管线                          |
| Worker 事件回调       | `WorkerHook.onEvent(WorkerEvent)`                                 | 连接、任务、Outbox、错误四类事件，接入告警系统             |
| OpenTelemetry（可选） | `createOtelTelemetry` 与构造选项 `telemetry`                      | 分布式追踪 span 与指标 metric，接入 OTLP/Jaeger/Prometheus |

三者互不依赖：核心包只依赖一个四个方法的 `Logger` 接口和一个 `Telemetry` 接口，不导入任何日志库或遥测 SDK。选择建议：排查单次问题用日志；需要对连接中断、Outbox 死信、drain 超时等状态做告警用事件回调或健康检查；需要看一次对话或一个任务内部的耗时分布、并与上游调用关联时用 OpenTelemetry。

## 日志

### 接入方式

库代码不调用 `console`，也没有全局的日志配置：每个 `TaiyiAgent` 与 `DigitalWorker` 都通过 `logger` 选项接收一个 `Logger`，不传入时使用什么都不做的 `NOOP_LOGGER`。`Logger` 只有 `debug`、`info`、`warn`、`error` 四个方法，第二个参数是可选的上下文对象，因此可以直接实现该接口接入任何日志库。

需要输出 JSON 行时，使用包内提供的 `createJsonLogger`：

```ts
import { createJsonLogger, TaiyiAgent, type Logger } from "taiyiflow-sdk";

// 结构化 JSON 日志，每行一个对象，写到 stdout；级别不区分大小写：debug / info / warn / error。
const logger: Logger = createJsonLogger("info", (line) => process.stdout.write(`${line}\n`));

const agent = new TaiyiAgent({
  baseUrl: process.env["TAIYIFLOW_BASE_URL"]!,
  apiKey: process.env["TAIYIFLOW_API_KEY"]!,
  flowId: process.env["TAIYIFLOW_FLOW_ID"],
  logger,
});

try {
  const session = agent.createSession();
  for await (const event of session.chat("你好")) {
    if (event.messageText !== undefined) {
      process.stdout.write(event.messageText);
    }
  }
} finally {
  await agent.close();
}
```

`createJsonLogger(level, write)` 的第一个参数接受 `debug`、`info`、`warn`、`error`（不区分大小写），非法取值抛出 `ConfigurationError`；低于该级别的日志不会输出。第二个参数省略时写到 stdout。

输出的字段：

| 字段                                                  | 说明                                          |
| ----------------------------------------------------- | --------------------------------------------- |
| `timestamp`                                           | UTC ISO 8601 时间（毫秒精度）                 |
| `level`                                               | `DEBUG`、`INFO`、`WARNING`、`ERROR`           |
| `message`                                             | 已脱敏的日志文本                              |
| `exception`                                           | 仅在上下文带 `error` 时出现，已脱敏的异常文本 |
| `session_id` / `run_id` / `tool_name` / `duration_ms` | 仅在日志调用显式提供时出现                    |

与 Python SDK 不同，Node SDK 没有 logger 名称层级，因此 JSON 行里没有 `logger` 字段，也不能按组件调整级别；级别由注入的那一个 logger 统一决定。

### 日志上下文

`withLogContext(logger, context)` 返回一个新的 logger，它发出的每条日志都自动附带绑定的字段；单次调用自带的字段优先于绑定的字段。适合把请求标识、租户等业务字段绑定到传给 SDK 的 logger 上：

```ts
import { withLogContext } from "taiyiflow-sdk";

// 这个 logger 发出的每条日志都附带 request_id。
const requestLogger = withLogContext(logger, { request_id: "req-123" });
```

JSON 日志只输出**白名单内**的上下文字段（`session_id`、`run_id`、`tool_name`、`duration_ms`）与 `exception`，其他字段一律丢弃，这是防止令牌进入日志的兜底。因此上例中的 `request_id` 不会被 `createJsonLogger` 输出；需要保留自定义字段时，用自己的 `Logger` 实现处理上下文。

### 接入自己的日志库

实现 `Logger` 接口即可把 SDK 日志并入应用的日志管线。异常在上下文的 `error` 字段中传入，输出前应调用包内导出的 `redact` 脱敏：

```ts
import { redact, type Logger } from "taiyiflow-sdk";

declare const appLog: (level: string, message: string, fields: Record<string, unknown>) => void;

const logger: Logger = {
  debug: (message, context) => appLog("debug", message, { ...context }),
  info: (message, context) => appLog("info", message, { ...context }),
  warn: (message, context) => appLog("warn", redact(message), redactError(context)),
  error: (message, context) => appLog("error", redact(message), redactError(context)),
};

function redactError(context?: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const error = context?.["error"];
  return error === undefined ? { ...context } : { ...context, error: redact(error) };
}
```

SDK 只保证自己传给 logger 的异常文本在多数路径上已经过 `redact`；用自己的实现输出时再脱敏一次不会破坏内容，并且能覆盖尚未处理的路径。

### 日志级别的使用约定

| 级别    | 记录内容                                                                                                                     |
| ------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `info`  | Worker 启动、停止、健康检查监听等生命周期事件                                                                                |
| `warn`  | 已自动处理或已隔离的异常情况：协议回退、配置读取失败、Hook 回调失败、队列溢出、协同消息非法、Outbox 记录被隔离               |
| `error` | 工具执行失败、会话 Hook 失败、检查点提交失败等已经作为失败结果处理或无法在本地恢复的错误，以及导致 Worker 进程退出的启动失败 |
| `debug` | 恢复轮次、迟到结果被丢弃等诊断细节                                                                                           |

SDK 不使用 `fatal` 或更高级别。

### 脱敏

日志消息、异常文本、事件 `message` 字段与 OpenTelemetry 的异常事件都经过同一个脱敏函数 `redact`，覆盖以下模式：

| 模式                                                                                                       | 示例                                                                      |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `__TOKEN__=` 查询参数的值                                                                                  | `__TOKEN__=abc` → `__TOKEN__=***`                                         |
| `Authorization: Bearer` / `Basic` 凭证                                                                     | `Authorization: Bearer abc` → `Authorization: Bearer ***`                 |
| `api_key` / `access_token` / `persistent_token` / `result_token` 的键值（含 `-`、`_`、无分隔符与引号变体） | `"api_key": "abc"` → `"api_key": "***"`                                   |
| `X-Taiyi-Principal-Credential` 头的值                                                                      | `x-taiyi-principal-credential: abc` → `x-taiyi-principal-credential: ***` |
| URL 中的用户信息                                                                                           | `https://user:pass@host` → `https://user:***@host`                        |

**脱敏只覆盖已知模式。** Cookie、其他 `X-Credential-*` 身份头、接入凭证在自由文本中的值、表单里的密码字段都不会被识别。业务扩展、Hook 与自定义任务处理器不得把令牌、credential headers 或用户敏感正文写入日志；同时应避免用 `console` 绕开注入的 logger 输出敏感信息。

### Worker CLI 的日志

`taiyiflow-worker` 内部使用 `createJsonLogger`，级别由环境变量 `LOG_LEVEL` 控制，默认 `INFO`，取值非法时进程以退出码 2 结束。JSON 字段与上表相同。容器与 systemd 的收集方式见[部署](deployment.md#日志收集)。

## Worker 事件回调

日志适合留痕，但不适合做结构化告警：需要从文本中解析字段。`WorkerHook.onEvent(WorkerEvent)` 是统一观察点，覆盖四类事件（`WorkerEventKind`），从包根导入。嵌入应用把 Hook 传给 `DigitalWorker` 的 `workerHooks` 选项；通过 YAML 运行时在 `extensions.hooks` 中引用导出 Hook 的模块：

| kind         | action                                              | detail 关键段                                                                               |
| ------------ | --------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `connection` | `connected` / `disconnected` / `kicked` / `refused` | `reason`（kicked）、`error` + 脱敏 `message`（refused）                                     |
| `task`       | `started` / `finished`                              | `task_id`、`task_kind`、`state`（finished）                                                 |
| `outbox`     | `flushed` / `flush_failed`                          | `reported` / `pending` / `dead_letter` / `reconciled` 计数；失败时 `error` + 脱敏 `message` |
| `error`      | 阶段名                                              | `error` 类名 + 脱敏 `message`                                                               |

`error` 事件的阶段名与含义：

| 阶段                    | 触发时机                                                     |
| ----------------------- | ------------------------------------------------------------ |
| `start`                 | Worker 启动序列失败（认证、身份校验、协同连接就绪超时等）    |
| `task`                  | 任务处理或派单处理抛出异常                                   |
| `drain`                 | 停止时等待在途任务本地收尾超时                               |
| `report-outbox`         | 连接就绪后补传 Outbox 中的结果或对账死信失败                 |
| `hook`                  | 某个 Hook 回调自身抛出异常                                   |
| `notification`          | `onNotification` 回调失败                                    |
| `credential`            | 带接入凭证的 Worker 因凭证失效被平台踢出，需要更换密钥后重启 |
| `license`               | 启动时平台授权摘要显示授权已到期或未生效（预警，不阻止启动） |
| `task-result-reconcile` | 平台记录的任务终态与本地状态不一致（只读对账，不采取动作）   |

`task.finished` 的 `state` 取值为任务执行状态 `TaskExecutionState`：`success`、`failed`、`timeout`、`cancelled`、`report_unknown` 等。`report_unknown` 表示本地结果与平台状态无法确认，需要人工对账，不应自动重跑。

```ts
import {
  DigitalWorker,
  WorkerAuth,
  WorkerEventKind,
  WorkerIdentity,
  type WorkerEvent,
  type WorkerHook,
} from "taiyiflow-sdk";

const workerId = process.env["TAIYIFLOW_WORKER_ID"]!;
declare function notifyOps(title: string, detail: Readonly<Record<string, unknown>>): Promise<void>;

const alertHook: WorkerHook = {
  async onEvent(event: WorkerEvent) {
    if (event.kind === WorkerEventKind.OUTBOX && event.action === "flushed") {
      if (Number(event.detail["dead_letter"]) > 0) {
        await notifyOps("outbox dead letters", event.detail); // 接入告警通道
      }
    } else if (event.kind === WorkerEventKind.ERROR && event.action === "drain") {
      await notifyOps("drain timed out", event.detail);
    }
  },
};

const worker = new DigitalWorker({
  baseUrl: process.env["TAIYIFLOW_BASE_URL"]!,
  auth: WorkerAuth.apiKey(process.env["TAIYIFLOW_API_KEY"]!),
  workspace: process.env["TAIYIFLOW_WORKSPACE"]!,
  identity: new WorkerIdentity(workerId, "taiyiflow-node-worker"),
  identityValidator: {
    validate: (identity) => {
      if (identity.workerId !== workerId) {
        throw new Error("Unexpected worker identity");
      }
    },
  },
  workerHooks: [alertHook],
});
```

事件是只读快照，不含令牌、凭证或工具结果正文。回调异常只记警告，不递归触发 `onError`，不影响执行、重连与回报。`onEvent` 是可选方法，既有 Hook 无需改动；事件只在至少注册了一个 Hook 时才会构造与分发。

与 `onError(stage, error)` 的关系：两者由同一处触发，阶段名相同；`onError` 拿到的是异常对象，`onEvent` 拿到的是只含类名与脱敏消息的快照。告警信号建议见[部署](deployment.md#监控指标与告警建议)。

## 错误与状态的观测点

### 异常类型

SDK 的异常都继承自 `TaiyiFlowError`，构造时即对消息做脱敏。按类型可以区分「配置问题」「可重试的传输问题」「不应重试的拒绝」：

| 类型                                                                                                           | 含义                                                                                                          | 处置                                   |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `ConfigurationError`                                                                                           | 配置、参数或扩展加载非法                                                                                      | 修正配置，不重试                       |
| `TransportError` 及其子类 `ApiError`、`StreamConnectionError`、`RequestTimeoutError`、`StreamIdleTimeoutError` | 网络或平台 HTTP 错误；`ApiError` 保留状态码与结构化 `errorCode` / `detail`                                    | 按状态码判断是否可重试                 |
| `AuthenticationError`                                                                                          | 认证被拒                                                                                                      | 检查令牌，SDK 会按内置规则尝试一次换牌 |
| `LicenseError`（`LicenseExpiredError`、`LicenseTerminalLimitError`）                                           | 平台授权到期、未生效或终端数超限                                                                              | 联系运维；SDK 不自动重试或恢复         |
| `ProtocolError`                                                                                                | 平台响应不符合协议                                                                                            | 核对 SDK 与后端版本                    |
| `SessionConflictError`                                                                                         | 会话数量或并发超限                                                                                            | 见[故障排查](troubleshooting.md)       |
| `ToolExecutionError`                                                                                           | 工具执行或结果回报失败；本地审批等待超时同样按失败结果处理（`ApprovalTimeoutError` 目前只有定义，没有抛出点） | 已作为失败结果回报，不重跑             |
| `RecoveryError`（`OutboxError`、`ReportConflictError`）                                                        | 恢复、Outbox 补传或结果回报冲突                                                                               | 等待对账，禁止以重跑修复               |

### 会话与任务状态

- **会话状态**：`AgentSession.state` 的取值与 `SessionState` 常量一致：`idle`、`connecting`、`streaming`、`tool_calling`、`pausing`、`paused`、`resuming`、`cancelled`、`disconnected`、`restarting`、`done`、`interrupted`、`error`、`suspended`。`done` 表示流正常结束；`disconnected` 表示连接中断且未恢复，不代表任务完成。
- **任务状态**：`TaskExecutionState` 为 `queued`、`running`、`paused`、`success`、`failed`、`timeout`、`cancelled`、`report_unknown`。
- **Worker 状态**：`DigitalWorker.state` 为 `online`、`busy`、`paused`、`offline`。

这些状态同时出现在日志上下文、`WorkerEvent.detail`、健康检查响应与 OpenTelemetry 属性中，名称一致，可以交叉对照。

### 健康检查

`HealthServer` 是一个最小的 HTTP 端点，从回调读取状态并响应 `GET /health`。`taiyiflow-worker` 按 `health_check` 配置启动它；在自己的进程里运行 `DigitalWorker` 时需要自行启动：

```ts
import { DigitalWorker, HealthServer, type Logger } from "taiyiflow-sdk";

declare const worker: DigitalWorker;
declare const logger: Logger;

// port 为 0 时由系统分配端口；host 默认 127.0.0.1。只能启动一次，close() 幂等。
const health = new HealthServer(() => worker.healthStatus(), 8081, { logger });
await health.start();

try {
  await worker.start();
  await worker.wait();
} finally {
  await worker.close();
  await health.close();
}
```

响应包含 `status`、`state`、`connected`、`active_tasks`、`outbox_pending`、`last_heartbeat_at`，适合作为无需日志与指标的基线监控来源，字段说明见[部署](deployment.md#健康检查)。

### Agent 侧的观察点

嵌入 `TaiyiAgent` 时没有 `WorkerEvent`；对应的观察点是四类 Hook（流观察、工具执行、权限审批等，见[钩子与权限审批](hooks.md)）、会话状态与下文的 OpenTelemetry span。

## OpenTelemetry

### 安装与启用

```bash
npm install taiyiflow-sdk @opentelemetry/api
# 导出到 OTLP 还需要 SDK 与 exporter，由使用方按需选择
npm install @opentelemetry/sdk-trace-base @opentelemetry/sdk-metrics @opentelemetry/exporter-trace-otlp-http @opentelemetry/exporter-metrics-otlp-http
```

`taiyiflow-sdk/otel` 子路径只依赖 `@opentelemetry/api`（可选同伴依赖）。核心包与包根入口**不导入**该子路径；未安装 `@opentelemetry/api` 时只有这个子路径导入失败，核心功能不受影响。

启用分两步：用 `createOtelTelemetry` 创建一个 `Telemetry`，再通过构造选项 `telemetry` 注入。`Telemetry` 是核心包定义的接口，遥测在构造时接入，实例创建后不能更换：

```ts
import { TaiyiAgent } from "taiyiflow-sdk";
import { createOtelTelemetry } from "taiyiflow-sdk/otel";

// 省略参数时使用全局注册的 TracerProvider 与 MeterProvider。
const telemetry = createOtelTelemetry();

const agent = new TaiyiAgent({
  baseUrl: process.env["TAIYIFLOW_BASE_URL"]!,
  apiKey: process.env["TAIYIFLOW_API_KEY"]!,
  flowId: process.env["TAIYIFLOW_FLOW_ID"],
  telemetry,
});

try {
  const session = agent.createSession();
  for await (const event of session.chat("你好")) {
    // ...
  }
} finally {
  await agent.close();
}
```

签名：

```ts
import { createOtelTelemetry } from "taiyiflow-sdk/otel";
import type { MeterProvider, TracerProvider } from "@opentelemetry/api";

declare const tracerProvider: TracerProvider;
declare const meterProvider: MeterProvider;

const explicit = createOtelTelemetry({ tracerProvider, meterProvider });
```

- provider 省略时用全局注册的 provider；传显式 provider 可把 SDK 遥测与宿主应用的管线分开。
- tracer 与 meter 的 instrumentation scope 名称均为 `taiyiflow-sdk`。
- `DigitalWorker` 同样接受 `telemetry`，会传给它创建的任务执行器与每个任务会话的 Agent。
- 关闭 Agent 或 Worker 不会关闭 provider，也不会导出数据；flush 与关闭由宿主应用负责。

### Span 之间的关系

五类 span 在时间上嵌套，但在追踪数据中**互不构成父子**：SDK 用 `tracer.startSpan(name, { attributes })` 创建 span，从不把它设为当前上下文，因此 SDK 的 span 不会成为另一个 SDK span 的父级；每个 span 的父级是它创建时调用方上下文中处于激活状态的 span（通常没有，此时导出为根 span）。需要把一次调用的各段串起来时，使用它们共享的属性：

```mermaid
flowchart LR
    D["ws.connect<br/>flow_id"] -.-> A
    A["session.chat<br/>session_id / run_id"] -.-> B["tool.execute<br/>tool.name + session_id / run_id"]
    B -.-> C["mcp.call<br/>mcp.tool"]
    E["worker.task<br/>task_id"] -.-> A
```

- 一次会话流内的工具调用与该流的 `session.chat` 共享 `session_id`（和 `run_id`）。
- MCP 工具调用的 `tool.execute` 与 `mcp.call` 同时开始、同时结束，按工具名对应。
- `ws.connect` 在每次建立对话 WebSocket 时产生，早于 `session.chat`，只带 `flow_id`。
- `worker.task` 与任务会话的 `session.chat` 之间没有共享属性。

如果希望 SDK 的 span 出现在宿主应用某个请求 span 之下，在调用 `session.chat()`（或启动 Worker 任务处理）时处于该 span 的激活上下文中即可。SDK 自身 span 之间的层级关系不由此改变。

| span           | 覆盖范围                                                                       | 属性                                                                                                                             |
| -------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `session.chat` | 一次会话流的完整生命周期，含 `chat` / `attach` / `resume` / `retry` / `repeat` | `session_id`、`run_id`（有则记录，结束时补齐）、`execution_mode`（`start` / `attach` / `resume`）、`session.state`（结束时写入） |
| `tool.execute` | 完整工具链权限检查 → before → takeover 或插件 → after                          | `tool.name`、`session_id`、`run_id`（有则记录）、`tool.success`（成功返回结果时写入）、`tool.suspended`（工具挂起时为 `true`）   |
| `ws.connect`   | 仅 WebSocket 建连与流读取，连接出错时以错误结束                                | `flow_id`                                                                                                                        |
| `mcp.call`     | MCP `tools/call` 一次调用                                                      | `mcp.method`（恒为 `tools/call`）、`mcp.transport`（`http` / `stdio`）、`mcp.tool`                                               |
| `worker.task`  | `TaskExecutor` 执行一个已受理任务（含 detached 子任务）的全过程                | `task_id`、`task_kind`、`task.state`（结束时写入）                                                                               |

`session.state` 取值为会话状态机字符串（`done`、`error`、`interrupted`、`cancelled`、`disconnected` 等）；`task.state` 取值为 `success`、`failed`、`timeout`、`cancelled`、`report_unknown` 等。

异常处理：普通异常记 `error.type` 属性、`exception` 事件（消息经脱敏）与 `StatusCode.ERROR`；会话以 `interrupted` 或 `cancelled` 结束时记 `cancelled=true`，不视为错误。因此被用户取消的流在追踪后端显示为正常结束的 span 加 `cancelled=true`，而不是错误。工具调度链抛出异常时 `tool.execute` 以错误结束，且不会写入 `tool.success`。

### Metric 清单

| metric               | 类型            | 单位 | 属性                        |
| -------------------- | --------------- | ---- | --------------------------- |
| `chat_duration`      | Histogram       | ms   | `session.state`             |
| `tool_duration`      | Histogram       | ms   | `tool.name`、`tool.success` |
| `ws_reconnect_count` | Counter         | —    | `session_id`                |
| `outbox_depth`       | ObservableGauge | —    | 无                          |

- `chat_duration` 在会话流终结时记录一次，与 `session.chat` span 同时结束。
- `tool_duration` 覆盖整条调度链耗时，失败与取消同样记录（`tool.success=false`）。
- `ws_reconnect_count` 在自动恢复的**每次重连尝试**递增，不是成功次数；`recoveryPolicy` 为 `manual` 时不递增。
- `outbox_depth` 在创建 `TaiyiAgent` 时注册为可观测仪表，读取其 Outbox 中的条目数；没有配置 `telemetry` 时不注册。

常用查询：按 `tool.name` 聚合 `tool_duration` 的 p95 找出慢工具；按 `session.state` 分组统计 `chat_duration` 的分布，`disconnected` 占比升高说明网络或平台不稳定；`outbox_depth` 持续大于 0 说明结果回报链路不可用；`ws_reconnect_count` 的增长率反映连接质量。

### 初始化 OTLP 并接入

SDK 不创建 exporter，也不设置全局 provider，这属于宿主应用的职责。典型做法是在进程启动时配置一次 provider，再用它创建 `Telemetry`：

```ts
import { TaiyiAgent } from "taiyiflow-sdk";
import { createOtelTelemetry } from "taiyiflow-sdk/otel";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { Resource } from "@opentelemetry/resources";
import { BatchSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace-base";

const resource = new Resource({ "service.name": "my-taiyi-service" });

const tracerProvider = new TracerProvider({ resource });
tracerProvider.addSpanProcessor(new BatchSpanProcessor(new OTLPTraceExporter()));

const meterProvider = new MeterProvider({
  resource,
  readers: [new PeriodicExportingMetricReader({ exporter: new OTLPMetricExporter() })],
});

// 传入显式 provider，SDK 遥测不依赖全局注册。
const telemetry = createOtelTelemetry({ tracerProvider, meterProvider });

const agent = new TaiyiAgent({
  baseUrl: process.env["TAIYIFLOW_BASE_URL"]!,
  apiKey: process.env["TAIYIFLOW_API_KEY"]!,
  flowId: process.env["TAIYIFLOW_FLOW_ID"],
  telemetry,
});
```

上面 `@opentelemetry/*` 的导入来自 OpenTelemetry 官方包，不属于 `taiyiflow-sdk`，版本以你安装的为准。OTLP 端点、鉴权与采样策略由 exporter 与环境变量（`OTEL_EXPORTER_OTLP_ENDPOINT` 等）控制。进程退出前应关闭 provider（`tracerProvider.shutdown()` / `meterProvider.shutdown()`）以 flush 未导出的数据。

### 边界与限制

- **属性只含标识符与状态**：session_id、run_id、flow_id、工具名、task_id、各类 state 与 execution_mode。不含令牌、credential headers、消息正文、工具参数或结果正文。异常消息经既有脱敏逻辑处理，但脱敏只覆盖已知模式。
- **MCP 需显式启用**：给 Agent 注入 `telemetry` 不会自动追踪已注册的 MCP 客户端。需要 `mcp.call` span 时，在 `registerTools` 时传入 `telemetry` 选项；经 `agent.plugins` 调度的 MCP 工具仍会产生 `tool.execute` span。
- **SSE 无 `ws.connect`**：该 span 只在 WebSocket 建连时产生；SSE 流与 AUTO 协议下的 SSE 回退不产生建连 span。
- **Worker 的 primary 任务不覆盖**：`worker.task` 只覆盖经 `TaskExecutor` 执行的任务。`task_type="primary"` 的任务不经过它，因此不产生该 span。
- **遥测构造后不可更换**：`telemetry` 是构造选项，不能对已有实例追加或替换；需要关闭时关闭你传入的 provider。
- **不实现导出与采样**：SDK 只产生 span 与 metric，exporter、采样器、resource 属性与全局 provider 均由使用方配置。

以上 span 与指标行为由离线测试覆盖；SDK 尚未在真实平台联调，真实平台与真实 collector 下的端到端表现需要在目标环境验证，见[质量验证与验收](verification.md)。

## 相关文档

- [部署](deployment.md)：日志收集、监控告警建议、Worker 健康检查
- [数字员工](digital-worker.md)：Worker Hook 与生命周期
- [执行控制与恢复](execution-control.md)：会话状态机与 Outbox 语义
- [钩子与权限审批](hooks.md)：Agent 侧的 Hook 观察点
- [故障排查](troubleshooting.md)：按异常类型定位问题
- [API 索引](api.md)：稳定公共 API 边界
