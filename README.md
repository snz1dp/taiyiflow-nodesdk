# TaiyiFlow Node SDK

> 面向 Node.js 后台、CLI 与服务的 TaiyiFlow SDK：通过 `TaiyiAgent` 主动驱动平台智能体，通过 `DigitalWorker` 构建可接活、请示、回报和恢复的数字员工。

**当前状态：Phase 0–Phase 4 已完成（离线），尚未在真实平台上联调。** `TaiyiAgent` 已可发起 WS/SSE 流式对话、并行运行多个会话、执行自定义工具与 File/Search/Shell 内置工具，并在写操作前等待确认。当前还没有 `pause`/`resume` 等执行控制、断线恢复与持久化的结果补传。下文「目标特性」为设计目标，以 [plans/001-node-sdk-implementation.md](plans/001-node-sdk-implementation.md) 为准。

## 已实现（Phase 1）

```ts
import { ChatRequest, CloseCode, StreamEvent, resolveAgentOptions } from "taiyiflow-sdk";

// 出站请求：camelCase 属性映射为后端字段，拼错的属性名直接抛 ConfigurationError。
ChatRequest.toWire({ inputValue: "你好", model: "model-a" });
// => { input_value: "你好", model: "model-a" }

// 入站事件：未知字段保留在 extra 中，消息文本只取文本型 data.chunk。
const event = StreamEvent.fromWire({ event: "message", data: { chunk: "你好" } });
event.messageText; // "你好"

// 关闭码与 Agent 配置校验。
CloseCode.AUTH_FAILED; // 4001
resolveAgentOptions({
  baseUrl: process.env.TAIYIFLOW_BASE_URL!,
  apiKey: process.env.TAIYIFLOW_API_KEY!,
});
```

## 已实现（Phase 2）

```ts
import { ChatRequest, RestClient, WebSocketStreamClient } from "taiyiflow-sdk";

// REST：自动附带凭证；凭证失效时刷新一次并重试；非 2xx 抛出带状态码和 detail 的 ApiError。
const rest = new RestClient(process.env.TAIYIFLOW_BASE_URL!, {
  apiKey: process.env.TAIYIFLOW_API_KEY!,
  onUnauthorized: async () => {
    /* 重新获取凭证 */
  },
});
const config = await rest.get("/api/v1/config", { signal: AbortSignal.timeout(5000) });

// 对话请求：属性用 camelCase，发送时转换为后端字段名。
const request = ChatRequest.fromWire(ChatRequest.toWire({ inputValue: "你好" }));

// 对话事件流：AsyncIterable。传入 AbortSignal 取消后，事件流结束且连接随即释放。
const controller = new AbortController();
const events = new WebSocketStreamClient(
  process.env.TAIYIFLOW_BASE_URL!,
  () => process.env.TAIYIFLOW_API_KEY!,
  process.env.TAIYIFLOW_FLOW_ID!,
).stream(request, { signal: controller.signal });
for await (const event of events) {
  if (event.messageText) {
    process.stdout.write(event.messageText);
  }
}
```

## 已实现（Phase 3）

```ts
import { TaiyiAgent } from "taiyiflow-sdk";

const agent = new TaiyiAgent({
  baseUrl: process.env.TAIYIFLOW_BASE_URL!,
  apiKey: process.env.TAIYIFLOW_API_KEY!,
  flowId: process.env.TAIYIFLOW_FLOW_ID,
});

try {
  // 对话：chat() 立即开始执行，返回本次执行的唯一事件流。
  const session = agent.createSession();
  for await (const event of session.chat("你好，请介绍一下你自己")) {
    if (event.messageText !== undefined) {
      process.stdout.write(event.messageText);
    }
  }

  // 等待：wait() 在本次执行结束时返回 true，超时返回 false。
  const other = agent.createSession();
  const stream = other.chat("再讲详细一些");
  const finished = await other.wait({ timeoutMs: 5_000 });
} finally {
  // 幂等：中断全部会话并关闭连接。
  await agent.close();
}
```

使用要点：

- 每个 `AgentSession` 有独立的连接、事件队列和状态；同一会话同一时刻只能有一个执行。
- 提前退出 `for await` 不会停止执行。需要停止时调用 `stream.close()`、`session.interrupt()` 或触发 `AbortSignal`。
- 事件队列有界（默认 256）。消费者过慢时生产者会等待，队列满时先丢弃心跳。
- Hook 是观察者：Hook 抛出的异常不会中断事件流。
- 可运行的完整示例见 [examples/minimal.ts](examples/minimal.ts) 与 [examples/multi-session.ts](examples/multi-session.ts)。

## 已实现（Phase 4）：工具与审批

```ts
import {
  PermissionDecision,
  TaiyiAgent,
  ToolResult,
  toolCallArguments,
  toolDefinition,
} from "taiyiflow-sdk";

const agent = new TaiyiAgent({
  baseUrl: process.env.TAIYIFLOW_BASE_URL!,
  apiKey: process.env.TAIYIFLOW_API_KEY!,
  flowId: process.env.TAIYIFLOW_FLOW_ID!,
  // 工作区：File、Search、Shell 只能访问这个目录及其子目录。
  workspace: process.env.TAIYIFLOW_WORKSPACE!,
  // Shell 只能启动这里列出的程序；默认为空，即任何命令都不会执行。
  allowedShellCommands: [process.env.TAIYIFLOW_NODE!],
});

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

使用要点：

- 只有带 `definition` 的工具才会声明给平台；平台下发的工具事件按「权限 → before → takeover 或插件 → after」执行，结果通过 REST 回报。
- 默认策略下，`write_file` 与 `file_edit` 需要用户确认：读取到工具事件后调用 `session.approve(callId)` 或 `session.deny(callId, reason)`，超时按失败回报。
- 可用 `permissionHook` 自定义全部权限判定，或用 `permissionSettings` 添加规则。`readonly` 策略只放行白名单内的只读工具。
- 后台进程用 `process_list`、`process_output`、`process_stop`、`process_cleanup` 与 `task_delete` 管理；句柄只在创建它的会话内有效。
- 只使用自定义工具时传入 `enableBuiltinTools: false`，不注册内置插件。
- 可运行的完整示例见 [examples/tools.ts](examples/tools.ts)。

## 目标特性

- 媒体理解、SKILL、可选 Chromium、Streamable HTTP/stdio MCP（File/Search/Shell 已实现）。
- `pause`/`cancel`/`attach`/`resume`/`retry`/`repeat`、工具挂起与有界结果 Outbox。
- REST 能力面全集。
- 可选协同连接、DigitalWorker、身份 SPI、平台审批、加密凭证与受控子任务。

不要把真实密钥写入源码、示例、配置仓库或日志。

## 开发

要求 Node.js 22 及以上。

```bash
npm install
npm test                  # 单元与契约测试
npm run test:integration  # 需要真实后端，默认跳过
npm run check             # lint、格式、类型、测试、构建与打包冒烟
```

`tests/fixtures` 保存与 Python SDK 共用的协议样本副本。

示例只从 `TAIYIFLOW_BASE_URL`、`TAIYIFLOW_API_KEY`、`TAIYIFLOW_FLOW_ID` 读取配置：

```bash
npm run build
node examples/minimal.ts        # Node.js 22 需加 --experimental-strip-types
```

## 安全与可靠性边界（目标）

- 默认权限为 `CONFIRM`；Shell 白名单为空，File/Search 限定 workspace。
- Shell 工作目录与 MCP cwd 不是操作系统沙盒，部署者仍需最小权限隔离。
- 工具结果只通过 `POST /api/v1/agents/client/call/result` 回报。
- `attach`/`resume` 不创建新 run；`retry`/`repeat` 才明确创建。
- 状态未知或副作用不确定时禁止自动重跑；Outbox 只补传结果，不重新执行工具。
- 协同 WS 默认关闭；同一 workerId 只运行一个 Worker 实例。
- API Key、JWT、persistentToken、Authorization 与敏感环境变量不写入普通 state、workspace 或日志。

## License

[MIT](LICENSE)
