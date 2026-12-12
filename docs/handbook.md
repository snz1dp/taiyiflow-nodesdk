# TaiyiFlow Node SDK 开发手册

本手册说明如何用 `taiyiflow-sdk` 在 Node.js 中驱动 TaiyiFlow 平台智能体（`TaiyiAgent`）和构建常驻数字员工（`DigitalWorker`）。每个导出符号的签名见 [API 参考](api-reference.md)，该参考由代码生成。

**当前状态：Phase 0–10 已完成离线实现与验证，尚未在真实平台上联调。** 涉及平台行为的描述以后端协议为准，标有「待联调」的能力请在目标环境验证后再用于生产。

## 目录

1. [安装与快速开始](#安装与快速开始)
2. [会话](#会话)
3. [执行控制与恢复](#执行控制与恢复)
4. [Hook](#hook)
5. [工具、权限与审批](#工具权限与审批)
6. [SKILL](#skill)
7. [MCP](#mcp)
8. [浏览器工具](#浏览器工具)
9. [REST 能力客户端](#rest-能力客户端)
10. [数字员工](#数字员工)
11. [协同连接与定时任务](#协同连接与定时任务)
12. [日志与可观测性](#日志与可观测性)
13. [部署与发布](#部署与发布)
14. [协议参考](#协议参考)
15. [故障排查](#故障排查)
16. [从 Python 或 Java SDK 迁移](#从-python-或-java-sdk-迁移)
17. [已知限制](#已知限制)

## 安装与快速开始

要求 Node.js 22 及以上，仅支持 ESM。

```bash
npm install taiyiflow-sdk
```

最小对话示例。配置只从环境变量读取，不要把密钥写进源码：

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
} finally {
  await agent.close();
}
```

`TaiyiAgent` 是一个进程内的资源容器：它持有一个 Flow 的连接、工具注册表和 Outbox，可以同时运行多个会话。`close()` 幂等，会中断全部会话并释放连接。

可运行的示例在仓库的 `examples/` 目录：`minimal.ts`、`multi-session.ts`、`tools.ts`、`browser.ts`、`worker.ts`、`worker-with-tasks.ts`。

### 常用配置

| 选项                    | 默认值       | 说明                                                                     |
| ----------------------- | ------------ | ------------------------------------------------------------------------ |
| `streamProtocol`        | `"auto"`     | `auto` 读取平台配置，WebSocket 不可用时回退到 SSE；也可指定 `sse`。      |
| `permissionPolicy`      | `"confirm"`  | `auto`、`confirm` 或 `readonly`，见[工具、权限与审批](#工具权限与审批)。 |
| `workspace`             | 当前工作目录 | File、Search、Shell 只能访问这个目录及其子目录。                         |
| `recoveryPolicy`        | `"manual"`   | 断线后的处理方式，见[执行控制与恢复](#执行控制与恢复)。                  |
| `stateDirectory`        | 未设置       | 设置后未送达的工具结果写入磁盘，进程重启后可以继续补传。                 |
| `maxSessions`           | `100`        | 同时登记的会话数上限，超出时抛出 `SessionConflictError`。                |
| `maxSessionConcurrency` | 平台配置     | 同时执行的会话数上限；显式设置后不再读取平台配置。                       |
| `eventQueueSize`        | `256`        | 每个会话的事件队列长度，消费者过慢时生产者等待。                         |
| `logger` / `telemetry`  | 不输出       | 见[日志与可观测性](#日志与可观测性)。                                    |

完整选项见 API 参考中的 `AgentOptions`。

## 会话

### 发起对话

`session.chat()` 立即开始一次执行并返回**本次执行唯一**的事件流；读取事件流就是在消费这次执行。

```ts
const session = agent.createSession({ sessionId: "session-1" });

// 字符串，或一个请求对象（属性使用 camelCase）。
for await (const event of session.chat({ inputValue: "总结这份文档", requestType: "ask" })) {
  /* ... */
}

// 不读取事件流也能等待执行结束：结束返回 true，超时返回 false。
const stream = session.chat("再讲详细一些");
if (await session.wait({ timeoutMs: 5_000 })) {
  console.log(session.state);
}
```

提前跳出 `for await` **不会**停止执行。需要停止时有三种方式：

- `session.interrupt()`：只释放本地资源，不通知平台。
- `session.pause()` / `session.cancel()`：请求平台暂停或取消。
- 触发传入 `chat(message, { signal })` 的 `AbortSignal`：本地中断，事件流直接结束，不抛异常。

### 事件

事件类型共 11 种：`message`、`heartbeat`、`error`、`close`、`custom`、`bytes`、`tool_call`、`file_written`、`client_tool`、`mcp_tool`、`built_in`。

- 消息文本只从文本型的 `message` 事件中提取，使用 `event.messageText`。
- 心跳只是保活信号，可以忽略；`session.droppedHeartbeats` 记录队列满时丢弃的心跳数量，消息和错误事件不会被丢弃。
- `event.isError`、`event.errorMessage`、`event.errorType` 对应执行错误；`event.isClose` 表示本次执行结束。
- 未知字段保留在事件的 `extra` 中，SDK 不会因为平台新增字段而失败。

### 会话状态

`session.state` 的取值为 `idle`、`connecting`、`streaming`、`tool_calling`、`pausing`、`paused`、`resuming`、`cancelled`、`disconnected`、`restarting`、`done`、`interrupted`、`error`、`suspended`。一次正常执行的路径是 `connecting → streaming → done`，期间出现工具调用时经过 `tool_calling`。

同一会话同一时刻只能有一个执行；上一次执行结束后可以继续 `chat()`，对话上下文由平台按 `sessionId` 维护。

## 执行控制与恢复

| 方法                   | 是否创建新 run | 用途                                                   |
| ---------------------- | -------------- | ------------------------------------------------------ |
| `pause()` / `cancel()` | 否             | 请求平台暂停或取消当前执行。                           |
| `interrupt()`          | 否             | 只取消本地资源，平台上的执行继续进行。                 |
| `attach()`             | 否             | 重接仍在执行的 run，不重放已经发出的事件。             |
| `resume(checkpoint?)`  | 否             | 从检查点继续同一次执行；省略参数时自动查找可用检查点。 |
| `retry()` / `repeat()` | 是             | 用上一次的输入开始新的 run，旧的执行不会重放。         |

`resume()` 返回 Promise：

```ts
if (session.state === "paused") {
  for await (const event of await session.resume()) {
    /* 继续读取事件 */
  }
}
```

### 断线后的处理

- **默认 `recoveryPolicy: "manual"`**：断线后执行停在 `disconnected`，不抛异常，由调用方选择 `attach()`、`resume()` 或重新开始。
- **`recoveryPolicy: "auto"`**：SDK 在 `recoveryMaxAttempts`（默认 2）次尝试内依次尝试从检查点续跑、重接仍在执行的 run、确认执行已丢失后重新开始。状态无法确认时不会重新开始，本次执行以 `RecoveryError` 结束。

自动恢复不会重新开始出现过工具调用的执行，以免工具被重复执行；需要重新开始时由调用方显式调用 `retry()`。

### 工具结果的补传

工具结果先保存到 Outbox 再回报平台。回报失败的结果留在 Outbox 中，之后**原样补传，工具不会重新执行**。

- 未配置 `stateDirectory` 时 Outbox 只在内存中，进程退出后丢失。
- 配置后，进程重启时调用 `await agent.flushResumeReports()` 补传之前未送达的结果。
- 默认容量为 1000 条。超出容量的结果不再持久化，只尝试直接回报一次。
- 多次补传仍失败的结果成为死信，`agent.reconcileDeadLetters()` 会对照平台的工具调用记录处理，同样不会重新执行工具。

## Hook

Hook 分为四类。**观察类 Hook 的异常会被 SDK 记录并忽略，不会中断事件流；参与执行的 Hook 抛出的异常会使对应的工具调用失败。**

| Hook                | 注册方式                                         | 用途                                                            |
| ------------------- | ------------------------------------------------ | --------------------------------------------------------------- |
| `StreamHook`        | `agent.onStream(hook)` 或 `createSession({...})` | 观察事件流：`onChunk`、`onEvent`、`onError`、`onClose`。        |
| `SessionHook`       | `agent.onLifecycle(hook)`                        | 观察生命周期：`onStart`、`onFinish`、`onInterrupt`、`onClose`。 |
| `ToolExecutionHook` | `agent.onToolExecution(hook)`                    | 参与工具执行：`before`、`takeover`、`after`。                   |
| `PermissionHook`    | `agent.onPermission(hook)`                       | 决定是否放行工具调用。                                          |

```ts
import { PermissionDecision, TaiyiAgent, ToolResult, type ToolExecutionHook } from "taiyiflow-sdk";

agent.onStream({
  onChunk: (sessionId, chunk) => process.stdout.write(chunk),
});

const audit: ToolExecutionHook = {
  after: (_sessionId, call, result) => {
    if (call.name === "write_file") {
      // 可以返回一个新的结果来替换原结果；返回 undefined 表示保留原结果。
      return ToolResult.ok(call.id, { audited: true });
    }
    return undefined;
  },
};

agent.onPermission({
  onPermission: (_sessionId, call) =>
    call.name === "shell_exec"
      ? { decision: PermissionDecision.ASK }
      : { decision: PermissionDecision.ALLOW },
});
```

会话级 Hook 在创建会话时传入，位于 Agent 级 Hook 之后生效：

```ts
const session = agent.createSession({
  sessionId: "session-1",
  streamHooks: [{ onClose: (sessionId) => void console.log(sessionId, "closed") }],
});
```

## 工具、权限与审批

### 注册自定义工具

```ts
import { TaiyiAgent, ToolResult, toolCallArguments, toolDefinition } from "taiyiflow-sdk";

agent.registerTool(
  "get_weather",
  (_context, call) => ToolResult.ok(call.id, { city: toolCallArguments(call)["city"] }),
  {
    definition: toolDefinition(
      "get_weather",
      "查询指定城市的天气",
      { city: { type: "string" } },
      { required: ["city"] },
    ),
  },
);
```

只有带 `definition` 的工具才会声明给平台。只使用自定义工具时传入 `enableBuiltinTools: false`，不会注册内置工具。

工具调用固定按以下顺序执行：

```
权限检查 → before Hook → takeover Hook 或插件 → after Hook → REST 回报
```

- `takeover` 只有返回结果时才接管这次调用，否则交给插件执行。
- 工具结果只通过 `POST /api/v1/agents/client/call/result` 回报，没有 WebSocket 回传通道。
- 内置工具、MCP 工具和自定义工具经过同一条链路，受相同的权限、并发、取消与回报约束。

### 权限策略

| 策略       | 行为                                                                           |
| ---------- | ------------------------------------------------------------------------------ |
| `confirm`  | 默认值。写操作（如 `write_file`、`file_edit`、`shell_exec`）转为**等待确认**。 |
| `auto`     | 全部放行。仅在完全受控的环境中使用。                                           |
| `readonly` | 只放行白名单内的只读工具，名单外一律拒绝；自定义工具和 MCP 工具不在白名单内。  |

等待确认的调用必须由调用方显式裁决，读取到工具事件后调用：

```ts
session.approve(callId); // 返回 true 表示裁决成功
session.deny(callId, "不允许"); // 拒绝或超时都按失败结果回报
```

未知或已经裁决过的 `callId` 返回 `false`。超时时间由 `permissionTimeoutMs` 控制。

需要更细的规则时，使用 `permissionSettings` 添加规则，或用 `permissionHook` 替换默认的权限判定。

### 内置工具

- **File 与 Search**：`read_file`、`write_file`、`file_edit`、`list_files`、`glob_files`、`search_files` 等，只能访问 workspace 内的路径，并拒绝路径穿越和指向 workspace 外的符号链接。
- **Shell**：`shell_exec` 及后台进程管理。`allowedShellCommands` 默认为空，即**任何命令都不会执行**；命令通过 `spawn` 直接启动，不经过 shell。
- **媒体理解**：`document_unstructured`、`image_understanding`、`audio_understanding`、`video_understanding`，只处理会话工作区内的文件；`enableMediaTools: false` 可关闭。
- **用户交互**：传入 `userInteractionHandler` 后注册 `ask_user`；`enableRequestUserAction: true` 后注册 `request_user_action`，在平台支持挂起时暂停执行，等待用户本人完成登录、扫码等操作。

Shell 的工作目录只是路径约束，**不是操作系统沙盒**。部署时仍需以最小权限运行进程，不要在进程环境中放置无关的密钥。

## SKILL

SKILL 由提供者（`FileSystemSkillProvider`、`BundledSkillProvider`、`PlatformSkillProvider`）提供，`SkillSupplier` 按请求供应，`SkillManager` 与 `SkillSynchronizer` 管理本地与平台技能。

```ts
import {
  FileSystemSkillProvider,
  SkillRegistry,
  SkillSource,
  SkillSupplier,
  SkillSupplyPolicy,
} from "taiyiflow-sdk";

const supplier = new SkillSupplier(
  new SkillRegistry([new FileSystemSkillProvider("/path/to/skills", SkillSource.WORKSPACE)]),
  SkillSupplyPolicy.localOnly(),
);
```

把 `skillSupplier` 与 `skillManager` 传给 `TaiyiAgent` 后，模型可以使用 `skill_list`、`skill_fetch` 等内置工具。技能包的解析与供应规则见 API 参考中的技能模块；平台端的技能管理待联调。

## MCP

MCP 工具注册进 Agent 后，与本地工具经过同一条权限、Hook、取消与回报链。

### Streamable HTTP

```ts
import { StreamableHttpMcpClient } from "taiyiflow-sdk";

const mcp = new StreamableHttpMcpClient(process.env["TAIYIFLOW_MCP_URL"]!, {
  headers: { Authorization: `Bearer ${process.env["TAIYIFLOW_MCP_TOKEN"]}` },
});
const toolNames = await mcp.registerTools("docs", agent.plugins);
// 工具名形如 "c_docs_search"
```

`agent.close()` 会关闭注册进来的 MCP 客户端。

### stdio

stdio 服务不经过 shell，**命令与显式环境变量默认全部拒绝**，需要通过策略显式放行：

```ts
import { StdioMcpManager, StdioMcpPolicy, StdioMcpServerConfig } from "taiyiflow-sdk";

const workspace = process.env["TAIYIFLOW_WORKSPACE"]!;
const policy = new StdioMcpPolicy({
  workspace,
  allowedCommands: ["/usr/local/bin/my-mcp-server"],
  inheritedEnvironment: [],
});
const manager = new StdioMcpManager(policy);
// 第 4 个参数是工作目录，必须位于 workspace 内。
const config = new StdioMcpServerConfig(
  "/usr/local/bin/my-mcp-server",
  ["serve"],
  undefined,
  undefined,
);
```

工作目录限定在 workspace 内，敏感环境变量不会持久化，也不会写入日志。执行被取消时 MCP 调用随之取消，SDK 不会重发 `tools/call`。

## 浏览器工具

浏览器能力是可选的：需要自行安装 `playwright-core`，并在创建 Agent 时传入 `browser` 配置。

```ts
import { TaiyiAgent } from "taiyiflow-sdk";

const agent = new TaiyiAgent({
  baseUrl: process.env["TAIYIFLOW_BASE_URL"]!,
  apiKey: process.env["TAIYIFLOW_API_KEY"]!,
  flowId: process.env["TAIYIFLOW_FLOW_ID"]!,
  browser: { mode: "headless", allowedHosts: ["example.com"] },
});
```

- 工具名以 `taiyiflow-in-chrome__` 开头，共 18 个；未安装 `playwright-core` 时核心包与该子路径仍可导入。
- 模式为 `headless`（启动本地 Chromium）或 `remote_cdp`（连接已有的 Chromium）。运行时只支持 Chromium。
- 导航只放行 `about:blank`、`allowedHosts` 中的主机，以及解析到公网地址或 `allowedCidrs` 内的目标；页面后续的每个请求都会再校验一次。
- `execute_js` 默认关闭，需要 `executeJsEnabled` 单独开启。截图只保存到 `<workspace>/.snz1dp/browser/`。
- 遇到登录页时，工具结果会提示调用 `request_user_action`，由用户本人完成登录；SDK 不代填账号密码。
- 浏览器相关的类型与类从子路径 `taiyiflow-sdk/browser` 导出。真实浏览器与 CDP 连接待联调。

## REST 能力客户端

所有 REST 能力客户端以同一个 `RestClient` 构造，自动附带凭证；凭证失效时刷新一次并重试。

```ts
import { ApiError, RestClient, SessionClient } from "taiyiflow-sdk";

const rest = new RestClient(process.env["TAIYIFLOW_BASE_URL"]!, {
  apiKey: process.env["TAIYIFLOW_API_KEY"]!,
  onUnauthorized: async () => {
    /* 重新获取凭证 */
  },
});
const sessions = new SessionClient(rest);

try {
  await rest.get("/api/v1/config");
} catch (error) {
  if (error instanceof ApiError) {
    // 依据 error.status 与 error.errorCode 分支，不要依赖错误文本。
  }
}
```

Agent 也直接暴露这些客户端，例如 `agent.skills`、`agent.schedules`、`agent.files`。可用的客户端见 API 参考中 `src/capabilities/` 下的模块。

`FlowRunClient` 可以不经会话直接以 REST 运行 Flow：`run` 同步等待结果；`submitAsync` 加 `awaitTask` 异步提交并轮询。`submitAsync` 抛出 `SubmissionUnknownError` 表示无法确认平台是否已受理，此时应先用 `poll` 核对，**不要直接重发**。

## 数字员工

`DigitalWorker` 是常驻进程：连接平台、接收任务、执行并回报状态。

```ts
import { DigitalWorker, WorkerAuth, WorkerIdentity } from "taiyiflow-sdk";

const workerId = process.env["TAIYIFLOW_WORKER_ID"]!;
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
});

await worker.start(); // 建立连接并等待平台任务；不调用则不连接
await worker.wait(); // 阻塞直到 Worker 停止
await worker.close(); // 拒绝新任务、等待在途任务，再关闭连接
```

关键行为：

- **先回报 running，成功后才执行任务**。终态回报失败时任务进入 `report_unknown`，之后只补传结果，不重新执行。
- 默认任务由 `AgentSessionTaskHandler` 路由到 Flow 会话，同一 Flow 与会话内的任务串行执行；传入 `taskHandler` 可以接管全部任务。
- 认证支持 `WorkerAuth.apiKey`、`WorkerAuth.jwt` 与 `WorkerAuth.persistentToken`。持久令牌只保存在 `EncryptedFileCredentialStore`，其文件必须放在 workspace 与 state 目录之外。
- 身份治理由使用方负责：`identityValidator` 校验失败即拒绝启动，SDK 不会绕过身份治理。
- **同一 `workerId` 同时只运行一个实例。** SDK 不提供主备、选举或 fencing。
- `pause()` / `resume()` 显式停止和恢复接单，重连后保持暂停状态。
- 平台审批是默认通道；配置本地审批回调时仍必须完成平台审计。
- 记忆、任务、结果与检查点以平台为权威，workspace 不保存权威业务结果或长期任务历史。

### 受控子任务

`run_subtask` 工具由 `SubtaskOrchestrator` 提供。子任务不能超出父请求的模式与能力；MCP 服务器只按名称继承，并经 `subtaskMcpResolver` 重新解析配置。创建结果不确定时只做只读对账，找不到对应任务就按 `unknown` 返回，不执行。

### 用配置文件运行

不需要编写代码时，使用 CLI 与 YAML 配置：

```bash
npm install -g taiyiflow-sdk
taiyiflow-worker --config deploy/worker.yml
```

YAML 只引用环境变量的名称（如 `token-secret: TAIYIFLOW_API_KEY`），不写入密钥本身；扩展通过 `path#export` 动态加载。完整模板见仓库的 `deploy/worker.yml`，`TAIYIFLOW_WORKER_CONFIG` 环境变量可以代替 `--config`。

## 协同连接与定时任务

协同连接**默认关闭**：只有显式创建 `CollaborationPlugin` 并调用 `start()` 才会连接平台，`TaiyiAgent` 自身不建立协同连接。连接提供心跳、入站静默检测和有界退避重连。

```ts
import {
  AgentSessionTaskHandler,
  PlatformTaskReporter,
  ScheduleTools,
  TaskExecutor,
} from "taiyiflow-sdk";

// 定时任务工具：模型可以列出、创建、更新、删除、开关定时任务并查询运行记录。
ScheduleTools.register(agent.plugins, rest);

// 执行平台派发的任务：先回报 running，再按 agent / ask / plan / command 路由执行。
const executor = new TaskExecutor(
  new AgentSessionTaskHandler(() => agent),
  new PlatformTaskReporter(rest),
);
const outcome = await executor.run(dispatch);
// outcome.status 为 success、failed、timeout、cancelled 或 report_unknown
```

`ScheduleTools` 注册 `schedule_list`、`schedule_create`、`schedule_update`、`schedule_delete`、`schedule_toggle` 与 `schedule_runs`。command 模式把提示词交给 `shell_exec`，因此命令白名单与危险命令守卫同样生效。

## 日志与可观测性

### 日志

库代码不调用 `console`。传入 `logger` 接收日志，默认不输出任何内容：

```ts
import { TaiyiAgent, createJsonLogger, type Logger } from "taiyiflow-sdk";

// 结构化 JSON 日志，每行一个对象；也可以实现 Logger 接口接入任何日志库。
const logger: Logger = createJsonLogger("info", (line) => process.stdout.write(`${line}\n`));

const agent = new TaiyiAgent({
  baseUrl: process.env["TAIYIFLOW_BASE_URL"]!,
  apiKey: process.env["TAIYIFLOW_API_KEY"]!,
  flowId: process.env["TAIYIFLOW_FLOW_ID"]!,
  logger,
});
```

`withLogContext(logger, { requestId })` 返回一个自动附带固定字段的 logger。日志与异常输出中的 Authorization、凭证头和常见令牌字段都会被脱敏。

### OpenTelemetry（可选）

核心包不依赖任何遥测 SDK，只向 `Telemetry` 接口上报。需要 OpenTelemetry 时安装 `@opentelemetry/api` 并使用子路径 `taiyiflow-sdk/otel`：

```ts
import { TaiyiAgent } from "taiyiflow-sdk";
import { createOtelTelemetry } from "taiyiflow-sdk/otel";

const telemetry = createOtelTelemetry(); // 也可以传入 { tracerProvider, meterProvider }
const agent = new TaiyiAgent({
  baseUrl: process.env["TAIYIFLOW_BASE_URL"]!,
  apiKey: process.env["TAIYIFLOW_API_KEY"]!,
  flowId: process.env["TAIYIFLOW_FLOW_ID"]!,
  telemetry,
});
```

Exporter、采样与 Resource 由应用自己配置，SDK 只使用传入的 provider。

| 类型   | 名称                 | 属性                                                                  |
| ------ | -------------------- | --------------------------------------------------------------------- |
| Span   | `session.chat`       | `session_id`、`run_id`、`execution_mode`、`session.state`             |
| Span   | `tool.execute`       | `tool.name`、`session_id`、`run_id`、`tool.success`、`tool.suspended` |
| Span   | `ws.connect`         | `flow_id`                                                             |
| Span   | `mcp.call`           | `mcp.method`、`mcp.transport`、`mcp.tool`                             |
| Span   | `worker.task`        | `task_id`、`task_kind`、`task.state`                                  |
| 直方图 | `chat_duration`      | `session.state`，单位 ms                                              |
| 直方图 | `tool_duration`      | `tool.name`、`tool.success`，单位 ms                                  |
| 计数器 | `ws_reconnect_count` | `session_id`                                                          |
| 仪表   | `outbox_depth`       | 待补传或待对账的 Outbox 条目数                                        |

Span 之间互不为父子。属性只包含标识符与状态，不包含令牌、凭证头、消息正文或工具结果。失败记录为 `error.type` 与脱敏后的 `exception` 事件；用户取消记录为 `cancelled`，不视为错误。

`DigitalWorker` 同样接受 `telemetry`；MCP 调用的 Span 通过 `registerTools` 的 `telemetry` 选项启用。

## 部署与发布

### 部署数字员工

- **一个 `workerId` 对应一个进程。** 多个实例同时运行会违反单实例约束。
- 使用进程管理器在 `SIGTERM` 之后等待至少 `execution.drain-timeout`，让在途任务结束，再强制终止。
- `health_check.port` 为 `0` 时关闭健康检查端点。
- 凭证通过环境变量或加密凭证存储提供，不要写入镜像、workspace 或 state 目录。
- 仓库提供 `Dockerfile` 与 `deploy/worker.yml` 模板。镜像以非 root 用户运行，配置文件挂载到 `/config/worker.yml`：

```bash
docker build -t taiyiflow-worker .
docker run --rm \
  --env-file worker.env \
  --mount type=bind,source="$PWD/worker.yml,target=/config/worker.yml,readonly \
  --mount type=volume,source=taiyiflow-state,target=/var/lib/taiyiflow/state \
  taiyiflow-worker
```

`worker.env` 只应包含非敏感的配置项或环境变量引用；密钥通过部署平台的密钥管理注入。Dockerfile 尚未在真实环境构建验证。

### 质量门禁与发布流程

```bash
npm run check          # lint、格式、类型、测试、构建、打包冒烟
npm run test:coverage  # 带覆盖率门槛
npm run test:stress    # 长期运行与资源泄漏测试，耗时约 2–3 分钟
npm run bench          # 离线基准
npm run audit          # 依赖审计：存在 critical 漏洞时失败
npm run docs:check     # 校验 API 参考与代码一致
```

发布使用 `scripts/release.sh`，脚本**从不推送**，npm 凭证只来自环境变量或 npm profile：

```bash
scripts/release.sh 0.1.1              # 演练：执行全部质量门禁并验证打包产物，不保留版本变更
scripts/release.sh 0.1.1 --tag        # 另外提交版本文件并创建 tag
scripts/release.sh 0.1.1 --tag --publish   # 另外发布到 npm
```

CI 在 Linux 与 macOS、Node.js 22 与 24 上执行质量门禁，并进行密钥扫描、依赖审计与镜像构建。CI 使用的凭证存放在 CI 的密钥管理中，不写入仓库。

## 协议参考

协议事实以后端代码为准；下表是 SDK 依赖的部分。修改协议模型、事件常量或端点时，必须同步更新契约样本与对照测试。

### 对话端点

| 用途           | 端点                                     |
| -------------- | ---------------------------------------- |
| WebSocket 对话 | `GET /api/v1/run/{flow_id}/websocket`    |
| SSE 对话       | `POST /api/v1/run/{flow_id}/stream`      |
| 工具结果回报   | `POST /api/v1/agents/client/call/result` |
| 平台配置       | `GET /api/v1/config`                     |
| 可恢复检查点   | `GET /api/v1/run/checkpoints/resumable`  |

- WebSocket 的首帧必须在连接后 10 秒内发送；首帧之后服务端不再读取该连接。
- 出站请求的属性使用 camelCase，发送时转换为后端的 snake_case 字段；拼错的属性名会抛出 `ConfigurationError`。

### 关闭码

| 关闭码 | 含义                             |
| ------ | -------------------------------- |
| `1000` | 正常关闭                         |
| `1012` | 服务端重启中，属于可恢复的断线   |
| `4000` | WebSocket 路径无效               |
| `4001` | 认证失败                         |
| `4002` | 首帧超时或请求无效               |
| `4003` | 权限、额度、许可或模型密钥被拒绝 |
| `4004` | Flow 不存在或不可用              |
| `4009` | 会话执行冲突                     |
| `4029` | 会话并发数超限                   |

大于等于 `4000` 的关闭码视为错误。

### 异常层级

所有 SDK 异常继承自 `TaiyiFlowError`。按原因选择捕获范围：

| 异常                     | 含义                                                             |
| ------------------------ | ---------------------------------------------------------------- |
| `ConfigurationError`     | 配置或请求参数不合法，启动前即可发现。                           |
| `TransportError`         | 网络与协议层的基类。                                             |
| `AuthenticationError`    | 认证失败。                                                       |
| `StreamConnectionError`  | 无法建立对话连接。                                               |
| `RequestTimeoutError`    | 请求超时。                                                       |
| `StreamIdleTimeoutError` | 事件流长时间没有事件。                                           |
| `ApiError`               | 平台返回非 2xx，带 `status`、`errorCode` 与 `detail`。           |
| `LicenseError`           | 许可异常，含 `LicenseExpiredError` 等。                          |
| `SessionConflictError`   | 会话数量或并发超限。                                             |
| `ToolExecutionError`     | 工具执行或结果回报失败。                                         |
| `RecoveryError`          | 无法确认执行状态，自动恢复停止。                                 |
| `FlowRunError`           | REST 运行 Flow 失败；`SubmissionUnknownError` 表示受理状态未知。 |

用户通过 `AbortSignal` 取不会被包装成 SDK 异常。

## 故障排查

| 现象                                                           | 排查方向                                                                                       |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| 对话一开始就抛 `ConfigurationError`                            | 检查 `baseUrl`、请求对象的属性拼写；出站请求不接受未知属性。                                   |
| `StreamConnectionError`                                        | 检查网络、代理与 `connectTimeoutMs`；确认平台地址可以从部署环境访问。                          |
| 关闭码 `4001` / `AuthenticationError`                          | 凭证无效或已过期；`onUnauthorized` 只会刷新一次并重试。                                        |
| 关闭码 `4029` / `SessionConflictError`                         | 降低并发会话数，或调整 `maxSessions` 与 `maxSessionConcurrency`。                              |
| 执行停在 `disconnected`                                        | 默认恢复策略为 `manual`，需要调用方选择 `attach()`、`resume()` 或重新开始。                    |
| 工具没有执行                                                   | `confirm` 策略下写操作在等待 `approve()`；`readonly` 策略下工具可能不在白名单内。              |
| `shell_exec` 被拒绝                                            | `allowedShellCommands` 默认为空，需要显式加入可信命令的绝对路径。                              |
| 工具执行了但平台没有收到结果                                   | 检查 Outbox：配置 `stateDirectory` 后重启并调用 `flushResumeReports()` 补传。                  |
| `RecoveryError`                                                | 平台不可达或执行状态无法确认；确认平台恢复后由调用方决定下一步，SDK 不会自动重新开始。         |
| 事件流长时间没有输出后以 `StreamIdleTimeoutError` 结束         | 默认空闲超时为 20 分钟；后台任务较久时调大 `streamIdleTimeoutMs`，设为 `0` 关闭该检查。        |
| 把 `recoveryMinBackoffMs` 与 `recoveryMaxBackoffMs` 都设为 `0` | 两个退避都为 0 时自动恢复会不留间隔地连续重连，持续占用 CPU 与网络；请至少保留一个非零的退避。 |
| Worker 启动即退出                                              | 身份校验失败、凭证缺失，或同一 `workerId` 已有实例在运行。                                     |
| 安装后报找不到 `@opentelemetry/api` 或 `playwright-core`       | 两者是可选同伴依赖，需要使用对应能力时自行安装。                                               |

## 从 Python 或 Java SDK 迁移

三个 SDK 的协议和可靠性语义一致，但 Node SDK 使用 TypeScript 惯用法，不是逐行翻译。

| 方面     | Python SDK                             | Node SDK                                                          |
| -------- | -------------------------------------- | ----------------------------------------------------------------- |
| 对话入口 | `await agent.create_session(...)`      | `agent.createSession()` 返回会话，`session.chat()` 同步返回事件流 |
| 事件流   | `async for event in session.chat(...)` | `for await (const event of session.chat(...))`                    |
| 取消     | `asyncio.CancelledError`               | `AbortSignal`，不转换为 SDK 异常                                  |
| 阻塞等待 | `await session.wait(timeout=...)`      | `await session.wait({ timeoutMs })`                               |
| 命名     | `snake_case`                           | `camelCase`；线上 JSON 字段保持 `snake_case`                      |
| 配置     | 构造参数或 `setup()`                   | 构造参数（`telemetry`、`logger` 等）                              |
| 模型校验 | dataclass / pydantic                   | zod，出站拒绝未知属性，入站保留未知字段                           |
| 错误分支 | `isinstance(e, XxxError)`              | `error instanceof XxxError`，同样依据状态码与 `errorCode`         |
| 遥测     | `setup()` 注入 OpenTelemetry           | `telemetry` 选项加可选子路径 `taiyiflow-sdk/otel`                 |

迁移时的注意事项：

- 会话标识、run 标识与工具调用标识由平台生成且全局唯一。不要在不同会话间复用 run_id 或 call_id，Outbox 按 `run_id + call_id` 去重，复用会让后到的结果被视为重复。
- 消息文本只取文本型 `message` 事件的 `messageText`，不要自行解析 `data.chunk`。
- 相对 Python 与 Java 的刻意偏差登记在实施计划的第 5.6–5.13 节；对某个行为有疑问时以计划为准。

## 已知限制

- **尚未在真实平台联调。** 单元与契约测试通过不代表平台行为已验证；标有「待联调」的能力需要使用方在目标环境验收。
- Dockerfile、CI 矩阵与密钥扫描只能在 CI 环境中验证，本地开发环境没有执行过。
- Shell 与 stdio MCP 的工作目录只是路径约束，不是操作系统沙盒。
- 静态命令守卫不能穷尽所有绕过方式，白名单只应加入可信命令。
- 浏览器工具只支持 Chromium；`set_browser_type` 固定返回不支持。
- 协同连接、定时任务、数字员工、受控子任务与媒体理解依赖平台端能力，可用性以目标平台的实际部署为准。
- 文件 Outbox 的每次写入都会落盘并 fsync，在 fsync 较慢的文件系统上单次写入可能达到数毫秒；对延迟敏感且能接受重启后丢失待补传结果的场景，可以不配置 `stateDirectory`。
- SDK 不提供多实例主备、选举或 fencing；同一 `workerId` 只能运行一个实例。
