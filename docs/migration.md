# 从 Python 或 Java SDK 迁移

本文面向已经使用 TaiyiFlow Python SDK 或 Java SDK、准备改用 Node SDK 的开发者。Node SDK 的包名是 `taiyiflow-sdk`，要求 Node.js 22 及以上，只支持 ESM。下文说明三个 SDK 在哪些层面一致、哪些层面不同，以及每个主题该怎么迁移。

## 一致的层面与不同的层面

三个 SDK 面向同一个 TaiyiFlow 平台，平台协议与可靠性语义是对齐的；差别集中在 API 形态上。

| 层面                      | 状态 | 说明                                                                                                                                                                                          |
| ------------------------- | ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| REST、WebSocket、SSE 契约 | 一致 | 同一套端点、事件字符串、关闭码与请求、响应字段；线上 JSON 字段名在三个 SDK 中都保持原样                                                                                                       |
| 执行控制与恢复语义        | 一致 | `pause()`、`cancel()` 调用服务端，`interrupt()` 只停止本地资源；`attach()`、`resume()` 不创建新执行，`retry()`、`repeat()` 才创建新 run；自动恢复在平台不可达或工具副作用不确定时不会重新开始 |
| 工具调用链                | 一致 | 顺序固定为权限、执行前 Hook、接管或插件执行、执行后 Hook、REST 回报；工具结果只走 `POST /api/v1/agents/client/call/result`；未送达的结果进入有界 Outbox，补传不重新运行工具                   |
| 权限三档与只读白名单      | 一致 | `auto`、`confirm`、`readonly`；`readonly` 为只读白名单，名单外的工具一律拒绝，显式的允许规则可以豁免                                                                                          |
| 数字员工契约              | 一致 | 先回报 running 才执行；平台审批是默认通道；同一个 `workerId` 只能运行一个实例；持久令牌只保存在独立的加密凭证存储中                                                                           |
| 命名风格                  | 不同 | Node 的公开 API 用 `camelCase`；Python 用 `snake_case`；Java 用 Builder 与 getter                                                                                                             |
| 异步模型                  | 不同 | Node 只有基于 `Promise` 与 `AsyncIterable` 的 API；Python 是 `asyncio`；Java 是线程加阻塞调用或回调                                                                                           |
| 事件消费                  | 不同 | Node 的 `chat()` 同步返回事件流，用 `for await` 消费，Hook 是观察者；Python 返回异步迭代器；Java 先注册回调再等待                                                                             |
| 取消                      | 不同 | Node 用 `AbortSignal`，取消不会转换为 SDK 异常；Python 靠取消异步任务；Java 靠中断线程                                                                                                        |
| 时长                      | 不同 | Node 的时长以毫秒计，参数名以 `Ms` 结尾；Python 以秒计；Java 用 `Duration`                                                                                                                    |
| 包结构                    | 不同 | Node 是单一包加子路径 `taiyiflow-sdk/otel` 与 `taiyiflow-sdk/browser`；Java 按模块拆成多个 artifact；Python 的 Worker 与协同在子模块中                                                        |
| 日志与遥测                | 不同 | Node 的日志与遥测始终由调用方注入，库默认不输出；Python 与 Java 可以接入各自的日志框架                                                                                                        |

## 写法对照

### 创建与关闭

```ts
import { TaiyiAgent } from "taiyiflow-sdk";

const agent = new TaiyiAgent({
  baseUrl: process.env["TAIYIFLOW_BASE_URL"]!,
  apiKey: process.env["TAIYIFLOW_API_KEY"]!,
  flowId: process.env["TAIYIFLOW_FLOW_ID"], // 省略时使用服务端默认 Flow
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

| Python                                  | Java                             | Node                                          |
| --------------------------------------- | -------------------------------- | --------------------------------------------- |
| `TaiyiAgent(base_url=..., api_key=...)` | `TaiyiAgent.builder()...build()` | `new TaiyiAgent({ baseUrl, apiKey, ... })`    |
| `async with TaiyiAgent(...) as agent:`  | `try` 加 `agent.shutdown()`      | `try` 加 `finally` 中的 `await agent.close()` |
| `await agent.aclose()`                  | `agent.shutdown()`               | `await agent.close()`，幂等                   |
| `agent.session()`                       | `agent.newSession()`             | `agent.createSession()`                       |
| `await session.aclose()`                | —                                | `await session.close()`，停止该会话的后台进程 |

### 对话、等待与取消

```ts
const controller = new AbortController();

// 读取事件流就是在消费这次执行；提前跳出循环不会停止执行。
const stream = session.chat("总结这份文档", { signal: controller.signal });
for await (const event of stream) {
  if (event.messageText !== undefined) {
    process.stdout.write(event.messageText);
  }
}

// 不读取事件流也能等待执行结束：结束返回 true，超时返回 false。
const finished = await session.wait({ timeoutMs: 30_000 });
```

| 场景         | Python                                            | Java                                    | Node                                                                       |
| ------------ | ------------------------------------------------- | --------------------------------------- | -------------------------------------------------------------------------- |
| 发起对话     | `async for event in session.chat(message):`       | `session.chat(message)` 加回调          | `for await (const event of session.chat(message))`                         |
| 传入完整请求 | `session.chat(ChatRequest(...))`                  | `session.chat(request)`                 | `session.chat({ inputValue, requestType, ... })`                           |
| 等待结束     | `await session.wait(timeout=30)`                  | `session.await(Duration.ofSeconds(30))` | `await session.wait({ timeoutMs: 30_000 })` 或 `await stream.wait(30_000)` |
| 取消本次执行 | 取消 `asyncio` 任务                               | 中断线程                                | `controller.abort()`，信号通过 `chat()` 的 `signal` 选项传入               |
| 暂停与取消   | `await session.pause()`、`await session.cancel()` | 同名                                    | `await session.pause()`、`await session.cancel()`                          |
| 只停本地     | `await session.interrupt()`                       | `session.interrupt()`                   | `await session.interrupt()`                                                |
| 审批         | `session.approve(call_id)`                        | `session.approve(id)`                   | `session.approve(callId)`、`session.deny(callId, reason)`                  |

### Hook

三个 SDK 的四类 Hook（流、工具执行、权限、会话生命周期）与三个观察点（执行前、接管、执行后）一致。Node 的 Hook 是带可选方法的对象，不需要继承基类。

```ts
import { type StreamHook, TaiyiAgent } from "taiyiflow-sdk";

const loggerHook: StreamHook = {
  async onChunk(sessionId, chunk) {
    process.stdout.write(chunk);
  },
};

const agent = new TaiyiAgent({
  baseUrl: process.env["TAIYIFLOW_BASE_URL"]!,
  apiKey: process.env["TAIYIFLOW_API_KEY"]!,
  streamHooks: [loggerHook],
});
```

| Python                                          | Java                         | Node                                                             |
| ----------------------------------------------- | ---------------------------- | ---------------------------------------------------------------- |
| `class MyHook(StreamHook)` 并覆盖方法           | 实现接口并注册               | 实现 `StreamHook` 等接口的对象                                   |
| `agent.on_stream(hook)`                         | 会话级 `onStream` 等注册方法 | `agent.onStream(hook)` 或构造项 `streamHooks`                    |
| `agent.session(session_id, stream_hooks=[...])` | 会话级注册                   | `agent.createSession({ streamHooks: [...] })`                    |
| 工具执行前、接管、执行后                        | 同名回调                     | `before`、`takeover`、`after`；`takeover` 返回结果才接管         |
| 权限裁决                                        | 返回裁决对象                 | `onPermission()` 返回 `PermissionDecision` 或 `PermissionResult` |

### 注册工具

```ts
import { TaiyiAgent, ToolResult, toolCallArguments, toolDefinition } from "taiyiflow-sdk";

const agent = new TaiyiAgent({
  baseUrl: process.env["TAIYIFLOW_BASE_URL"]!,
  apiKey: process.env["TAIYIFLOW_API_KEY"]!,
});

agent.registerTool(
  "lookup_order",
  (_context, call) => ToolResult.ok(call.id, { orderId: toolCallArguments(call)["orderId"] }),
  {
    definition: toolDefinition(
      "lookup_order",
      "按订单号查询订单",
      { orderId: { type: "string" } },
      { required: ["orderId"] },
    ),
  },
);
```

处理器收到执行上下文与工具调用，返回 `ToolResult`。Python 的 `register_tool` 可以只传名称与处理器；Node 传入 `definition` 后工具才会向平台声明，没有定义的工具既不声明也不能被执行。

### 时长与配置

| Python                          | Java                     | Node                              |
| ------------------------------- | ------------------------ | --------------------------------- |
| `timeout=30`                    | `Duration.ofSeconds(30)` | `timeoutMs: 30_000`               |
| `heartbeat_interval=20`         | `Duration`               | `heartbeatIntervalMs: 20_000`     |
| `worker.yml` 中写秒数或 `PT30S` | `worker.yml`             | `worker.yml` 中写毫秒数或 `PT30S` |
| `recovery_policy="manual"`      | `RecoveryPolicy.MANUAL`  | `recoveryPolicy: "manual"`        |

### 错误处理

```ts
import { ApiError, RestClient } from "taiyiflow-sdk";

const rest = new RestClient(process.env["TAIYIFLOW_BASE_URL"]!, {
  apiKey: process.env["TAIYIFLOW_API_KEY"]!,
});

try {
  await rest.get("/api/v1/config");
} catch (error) {
  if (error instanceof ApiError) {
    // 依据状态码与错误码分支，不要依赖错误文本。
    process.stdout.write(`${error.status} ${error.errorCode ?? error.detailCode ?? ""}\n`);
  }
}
```

异常类名在三个 SDK 中基本同名（`ConfigurationError`、`ApiError`、`SessionConflictError`、`ToolExecutionError`、`RecoveryError` 等），Node 用 `instanceof` 判断。字段名的对应关系：Python 的 `status_code`、`detail_code` 对应 Node 的 `status`、`detailCode`；关闭码在 `StreamClosedError.code` 中。完整层级见[API 参考](api.md#异常层级)。

## 入口与客户端对照

REST 客户端在 Node 中挂在 `TaiyiAgent` 的属性上，不需要单独构造。

| Python `taiyiagent`                                             | Java `TaiyiAgent`                     | Node `TaiyiAgent`                                                         |
| --------------------------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------- |
| `agent.session_api`                                             | `agent.sessions()`                    | `agent.sessions`（会话登记表）                                            |
| 消息、会话分组等 REST 客户端                                    | `agent.sessions()`                    | `SessionClient`、`agent.sessionGroups`                                    |
| `agent.config`、`agent.get_flow_metadata()`                     | `agent.config()`、`getFlowMetadata()` | `agent.config`、`agent.flowMetadataApi`                                   |
| `agent.models`、`agent.memories`、`agent.skills`、`agent.files` | 同名的 getter                         | `agent.models`、`agent.memories`、`agent.skills`、`agent.files`           |
| `agent.schedules`、`agent.notifications`                        | 同名的 getter                         | `agent.schedules`、`agent.notifications()`                                |
| `agent.tool_call_records`、`agent.suspended_tools`              | 同名的 getter                         | `agent.toolCallRecords`、`agent.suspendedTools`                           |
| `agent.execution`                                               | `agent.executionControl()`            | `agent.execution`                                                         |
| `agent.get_plugin_manager()`                                    | `agent.getPluginManager()`            | `agent.plugins`                                                           |
| `agent.flush_resume_reports()`                                  | `agent.flushResumeReports()`          | `agent.flushResumeReports()`                                              |
| `FlowRunClient(...)`                                            | `agent.flowRuns()`                    | `FlowRunClient`，用 `RestClient` 构造                                     |
| `StreamableHttpMcpClient`、`StdioMcpClient`                     | `McpToolClient`、`StdioMcpClient`     | `StreamableHttpMcpClient`、`StdioMcpClient`                               |
| `CollaborationPlugin`、`SchedulePlugin`                         | `enableCollaboration()`               | `new CollaborationPlugin(baseUrl, init)`、`SchedulePlugin`                |
| `worker.DigitalWorker`                                          | `worker.DigitalWorker`                | `DigitalWorker`，从包根导入                                               |
| `WorkerAuth.api_key()`、`.jwt()`、`.persistent_token()`         | `WorkerAuth.apiKey()` 等              | `WorkerAuth.apiKey()`、`WorkerAuth.jwt()`、`WorkerAuth.persistentToken()` |
| `WorkerConfig.load(path)`                                       | `WorkerConfigLoader`                  | `WorkerConfig.load(path)`                                                 |
| `taiyiagent-worker`                                             | `DigitalWorkerMain`                   | `taiyiflow-worker --config <path>`                                        |
| `setup()` 注入 OpenTelemetry                                    | OpenTelemetry starter                 | 构造项 `telemetry` 加 `createOtelTelemetry()`                             |

## Node 特有的行为

以下行为与 Python 或 Java 不同，迁移时需要留意：

- **数字员工默认自动恢复。** `DigitalWorker` 的默认恢复策略是 `auto`，而 `TaiyiAgent` 与其他 SDK 的数字员工默认是 `manual`。常驻进程需要在重启后自行对账；如果希望由人工决定，显式设置 `recoveryPolicy`。
- **数字员工可以自行创建协同连接。** 没有传入协同连接时，`DigitalWorker` 会按配置创建一个；Python 要求调用方必须传入。
- **日志默认不输出。** 库代码不调用 `console`，日志通过构造项 `logger` 注入，日志上下文只输出白名单内的字段。
- **不支持的配置项会直接报错。** Node 尚未实现的 Worker 配置项（`service_base_url`、`request.instruction-directories`、`request.client-type`）在加载时抛出 `ConfigurationError`，不会被静默忽略。
- **命令行退出码有三种。** `taiyiflow-worker` 正常停止返回 `0`，用法、配置或启动失败返回 `2`，未被归类的异常返回 `1`。
- **内置技能目录不做隐式发现。** `BundledSkillProvider` 只读取调用方显式给出的目录。
- **扩展的引用方式。** Worker 扩展写成 `路径#导出名`，与 ESM 的动态 `import()` 一致，而不是 Python 的 `module:attr`。
- **MCP 与浏览器是可选能力。** 浏览器工具只支持 Chromium，并且需要自行安装 `playwright-core`；OpenTelemetry 适配器需要自行安装 `@opentelemetry/api`。

## 迁移检查清单

1. 确认运行环境是 Node.js 22 及以上，并以 ESM 方式加载（`import`，或在 `package.json` 中声明 `"type": "module"`）。
2. 把 `snake_case` 的参数名改为 `camelCase`，秒改为毫秒，并把所有时长参数加上 `Ms` 后缀。
3. 把 `async with` 改为 `try` 加 `finally` 中的 `close()`；确认所有退出路径都会关闭 Agent、会话与数字员工。
4. 把基于取消异步任务或中断线程的取消逻辑改为传递 `AbortSignal`。
5. 异常分支改为 `instanceof` 判断，并改用 `status`、`detailCode`、`errorCode`、`code` 等字段。
6. 不要在不同会话之间复用 run 标识或工具调用标识。Outbox 按 run 标识加调用标识去重，复用会让后到的结果被当作重复而丢弃。
7. 消息文本只取文本型 `message` 事件的 `messageText`，不要自行解析 `data.chunk`。

## 相关文档

- [快速开始](getting-started.md)
- [智能体与会话](agent-and-session.md)
- [Hook 体系与权限审批](hooks.md)
- [执行控制与恢复](execution-control.md)
- [数字员工](digital-worker.md)
- [可观测性](observability.md)
