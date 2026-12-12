# 示例程序

仓库 `examples/` 目录下有 6 个 TypeScript 脚本，每个脚本对应 SDK 的一项能力。本页说明每个示例演示什么、内部经历了哪些步骤、需要哪些环境变量以及怎么运行。

所有示例都访问真实平台：它们只从环境变量读取配置，不硬编码密钥，也不打印令牌。示例用于帮助理解用法，不能替代自动化测试或真实环境的验收记录。

## 运行前提

```bash
npm install
npm run build                      # 示例从构建产物导入 taiyiflow-sdk
export TAIYIFLOW_BASE_URL=https://your-platform.example.com
export TAIYIFLOW_API_KEY=your-api-key
export TAIYIFLOW_FLOW_ID=your-flow-id
```

`TAIYIFLOW_FLOW_ID` 在对话类示例中是必填的；想省略 Flow 时在自己的代码里改用 `process.env["TAIYIFLOW_FLOW_ID"]`，SDK 会在首次对话前读取服务端默认 Flow。Node.js 22 运行 TypeScript 文件需要加上 `--experimental-strip-types`。

## 示例一览

| 分组   | 文件                   | 演示内容                          | 运行命令                             |
| ------ | ---------------------- | --------------------------------- | ------------------------------------ |
| 对话   | `minimal.ts`           | 一次流式对话                      | `node examples/minimal.ts`           |
| 对话   | `multi-session.ts`     | 两个会话并行消费，以及本地中断    | `node examples/multi-session.ts`     |
| 工具   | `tools.ts`             | 注册自定义工具并用权限 Hook 裁决  | `node examples/tools.ts`             |
| 扩展   | `browser.ts`           | headless 或 remote_cdp 浏览器工具 | `node examples/browser.ts`           |
| Worker | `worker.ts`            | 用 YAML 配置以库的方式启动 Worker | `node examples/worker.ts`            |
| Worker | `worker-with-tasks.ts` | 自定义 task handler               | `node examples/worker-with-tasks.ts` |

## 最简对话：minimal.ts

```ts
import { TaiyiAgent } from "taiyiflow-sdk";

const agent = new TaiyiAgent({
  baseUrl: process.env["TAIYIFLOW_BASE_URL"]!,
  apiKey: process.env["TAIYIFLOW_API_KEY"]!,
  flowId: process.env["TAIYIFLOW_FLOW_ID"]!,
});

try {
  const session = agent.createSession();
  for await (const event of session.chat("你好，请介绍一下你自己")) {
    if (event.messageText !== undefined) {
      process.stdout.write(event.messageText);
    }
  }
  process.stdout.write("\n");
} finally {
  await agent.close();
}
```

这是 SDK 的最小闭环：`try/finally` 保证 Agent 被关闭，`session.chat()` 返回事件流，`messageText` 取出文本片段。完整的过程说明见[快速开始](getting-started.md#第一次对话的执行过程)。

## 多会话并行：multi-session.ts

脚本用 `Promise.all` 同时驱动两个会话，每个会话各自 `agent.createSession()` 创建，并在结束时打印会话状态：

```ts
import { TaiyiAgent, type AgentSession } from "taiyiflow-sdk";

async function ask(
  agent: TaiyiAgent,
  label: string,
  prompt: string,
  session: AgentSession = agent.createSession(),
): Promise<void> {
  try {
    for await (const event of session.chat(prompt)) {
      if (event.messageText !== undefined) {
        process.stdout.write(`[${label}] ${event.messageText}`);
      }
    }
    process.stdout.write(`\n[${label}] state=${session.state}\n`);
  } catch (error) {
    process.stderr.write(`\n[${label}] failed: ${String(error)}\n`);
  }
}
```

在两个并行会话之后，脚本再创建第三个会话，并在 200 毫秒后调用 `session.interrupt()`，演示本地中断只结束这一个会话的事件流。

需要了解的行为：

- **会话之间彼此隔离**。每个会话有自己的连接、事件队列、运行上下文和状态机，一个会话的暂停或取消不影响另一个。
- **并发执行有上限**。`chat()` 入口会统计处于执行态的会话数，达到上限时抛出 `SessionConflictError`。上限来自显式的 `maxSessionConcurrency`，未设置时取服务端配置的并发配额（配置缺失时为 3）。
- **共享工作区会告警**。多个执行态会话同时运行时，SDK 记录一条告警，提示并行执行可能互相覆盖文件。工具执行上下文里的工作目录是 `<workspace>/<由 flow_id 与 session_id 推导的目录名>`，会话之间并不相同。
- **中断不是取消**。`interrupt()` 之后状态为 `interrupted`，平台上的 run 不会被通知停止；需要停止时调用 `session.cancel()`。
- **慢消费者会产生背压**。事件队列满时生产端等待，不会无限缓冲。

## 自定义工具与审批：tools.ts

```ts
import {
  PermissionDecision,
  PermissionPolicy,
  TaiyiAgent,
  ToolCall,
  ToolResult,
  toolCallArguments,
  toolDefinition,
} from "taiyiflow-sdk";

const agent = new TaiyiAgent({
  baseUrl: process.env["TAIYIFLOW_BASE_URL"]!,
  apiKey: process.env["TAIYIFLOW_API_KEY"]!,
  flowId: process.env["TAIYIFLOW_FLOW_ID"]!,
  // 策略决定哪些工具进入工具目录；每次调用由下面的 Hook 逐个裁决。
  permissionPolicy: PermissionPolicy.AUTO,
  enableBuiltinTools: false,
});

agent
  .registerTool(
    "get_weather",
    (_context, call: ToolCall) => {
      const city = String(toolCallArguments(call)["city"] ?? "");
      return ToolResult.ok(call.id, { city, weather: "晴", temperatureC: 23 });
    },
    {
      definition: toolDefinition(
        "get_weather",
        "查询指定城市的天气",
        { city: { type: "string", description: "城市名称" } },
        { required: ["city"] },
      ),
    },
  )
  .onPermission({
    onPermission: (_sessionId, call: ToolCall) =>
      call.name === "get_weather"
        ? PermissionDecision.ALLOW
        : { decision: PermissionDecision.ASK, reason: `需要确认后才能执行 ${call.name}` },
  });
```

脚本以 `enableBuiltinTools: false` 关闭内置工具，只注册一个自定义工具。要点：

- **只有带 `definition` 的工具才会声明给平台**。`registerTool(name, handler, { definition })` 把处理器与定义一起登记；没有定义的工具不会被模型看到，平台下发同名调用时也不会执行。
- **权限 Hook 可以返回三种裁决**。`PermissionDecision.ALLOW` 直接放行，`PermissionDecision.DENY` 拒绝，`PermissionDecision.ASK` 等待调用方审批。示例对 `get_weather` 放行，对其他工具转为等待确认。
- **审批在消费循环中完成**。ASK 的请求在工具事件进入队列之前就已登记，所以脚本读到工具事件后立即调用 `session.approve(call.id)` 或 `session.deny(call.id, "本示例只允许执行 get_weather")`。
- **处理器返回 `ToolResult`**。`ToolResult.ok(call.id, 结果)` 表示成功，`ToolResult.fail(call.id, 错误)` 表示失败；处理器抛出的异常会被 SDK 记录并转换为失败结果。

工具调用的处理顺序固定为：权限判定 → `ToolExecutionHook.before` → `takeover` 或插件执行 → `after` → REST 结果回报。Hook 的完整用法，包括用 `takeover` 接管工具调用，见[钩子体系与权限审批](hooks.md#一次工具调用的完整时序)。

## 浏览器：browser.ts

未设置 CDP endpoint 时使用 headless 模式，由 SDK 启动本地 Chromium：

```bash
export TAIYIFLOW_WORKSPACE=./workspace
export TAIYIFLOW_BROWSER_ALLOWED_HOSTS=example.com
node examples/browser.ts
```

使用 remote_cdp 模式连接已有的 Chromium：

```bash
export TAIYIFLOW_CDP_ENDPOINT=wss://cdp.example.com/devtools/browser/id
export TAIYIFLOW_CDP_AUTHORIZATION='Bearer your-cdp-token'  # 可选
node examples/browser.ts
```

| 变量                              | 必填 | 说明                                                |
| --------------------------------- | ---- | --------------------------------------------------- |
| `TAIYIFLOW_BASE_URL`              | 是   | 平台地址                                            |
| `TAIYIFLOW_API_KEY`               | 是   | API Key                                             |
| `TAIYIFLOW_FLOW_ID`               | 是   | Flow ID                                             |
| `TAIYIFLOW_WORKSPACE`             | 否   | 工作区根目录，截图保存到其下的 `.snz1dp/browser/`   |
| `TAIYIFLOW_BROWSER_ALLOWED_HOSTS` | 否   | 逗号分隔的允许访问主机列表，默认 `example.com`      |
| `TAIYIFLOW_CDP_ENDPOINT`          | 否   | 设置后使用 remote_cdp 模式连接已有的 Chromium       |
| `TAIYIFLOW_CDP_AUTHORIZATION`     | 否   | CDP 连接的 Authorization 请求头，只通过环境变量注入 |
| `TAIYIFLOW_BROWSER_EXECUTABLE`    | 否   | headless 模式使用的 Chromium 可执行文件路径         |
| `TAIYIFLOW_PROMPT`                | 否   | 发送给模型的提示词                                  |

脚本保留内置工具，并传入 `browser` 配置注册 `taiyiflow-in-chrome__` 前缀的浏览器工具。权限 Hook 把读取页面的工具（`tabs_context`、`read_text`、`read_console`、`get_element_info`）直接放行，其他浏览器动作转为 ASK，再由消费循环自动批准浏览器工具、拒绝其他工具。

运行这个示例前需要安装可选同伴依赖：

```bash
npm install playwright-core
```

headless 模式还需要自行安装 Chromium。浏览器工具的完整说明见[浏览器工具](browser.md)。

## 启动 Worker：worker.ts

```bash
export TAIYIFLOW_WORKER_CONFIG=./worker.yml
node examples/worker.ts
```

```ts
import { createJsonLogger, runWorker } from "taiyiflow-sdk";

// 运行：taiyiflow-worker --config deploy/worker.yml
// 等价的编程方式如下；配置文件只引用环境变量名称，不写入密钥。
const configPath = process.env["TAIYIFLOW_WORKER_CONFIG"] ?? "worker.yml";

await runWorker(configPath, {
  logger: createJsonLogger(process.env["LOG_LEVEL"] ?? "INFO"),
});
```

脚本把配置文件路径交给 `runWorker()`，由后者加载 YAML、构建 `DigitalWorker`、启动健康检查并运行。这演示了如何在已有的 Node.js 应用里以库的方式启动 Worker；不需要编写代码时直接使用命令行 `taiyiflow-worker --config worker.yml`。`LOG_LEVEL` 可取 `DEBUG`、`INFO`、`WARNING`、`ERROR`，默认 `INFO`。

完整 YAML 字段与扩展接口见[数字员工](digital-worker.md)。

## 自定义任务处理：worker-with-tasks.ts

```bash
export TAIYIFLOW_WORKER_ID=registered-worker-id
export TAIYIFLOW_WORKER_STATE_DIR=./worker-state   # 可选
node examples/worker-with-tasks.ts
```

| 变量                         | 必填 | 说明                                         |
| ---------------------------- | ---- | -------------------------------------------- |
| `TAIYIFLOW_BASE_URL`         | 是   | 平台地址                                     |
| `TAIYIFLOW_API_KEY`          | 是   | API Key，经 `WorkerAuth.apiKey` 使用         |
| `TAIYIFLOW_WORKER_ID`        | 是   | 已在平台登记的 Worker ID                     |
| `TAIYIFLOW_WORKSPACE`        | 否   | 工作区根目录，默认为示例目录下的 `workspace` |
| `TAIYIFLOW_WORKER_STATE_DIR` | 否   | 状态目录，用于持久化结果与对账记录           |

脚本构造 `DigitalWorker` 并传入 `taskHandler`。该 handler 接管该 Worker 收到的全部任务：SDK 先向平台回报 `running`，再调用 handler 的 `execute(task, progress)`，返回值作为任务结果回报。`progress` 回调用于上报中间进度。

```ts
import type { ProgressReporter, TaskDispatch, WorkerTaskHandler } from "taiyiflow-sdk";

class EchoHandler implements WorkerTaskHandler {
  async execute(task: TaskDispatch, progress: ProgressReporter) {
    await progress({ stage: "received" });
    return { task_id: task.taskId, input_value: task.inputValue, handled: true };
  }
}
```

`identityValidator` 是使用方必须提供的身份校验入口。示例中的 `ConfiguredIdentityOnly` 只接受与 `TAIYIFLOW_WORKER_ID` 一致的 workerId，用于演示接口形状，不替代平台侧的身份治理。脚本还注册了 `SIGINT` 与 `SIGTERM` 处理，收到信号时调用 `worker.close()` 拒绝新任务并等待在途任务结束。

## 示例与生产代码的差距

示例为了突出主干省略了生产环境通常需要的部分：

- **错误处理**。示例多数直接让异常传播。生产代码应至少区分 `AuthenticationError`、`SessionConflictError` 与 `TransportError`，按 `instanceof` 分支，而不是匹配错误文本。
- **日志**。示例不配置日志，SDK 默认不输出任何内容。生产环境可以传入 `logger`：

  ```ts
  import { createJsonLogger, TaiyiAgent } from "taiyiflow-sdk";

  const agent = new TaiyiAgent({
    baseUrl: process.env["TAIYIFLOW_BASE_URL"]!,
    apiKey: process.env["TAIYIFLOW_API_KEY"]!,
    flowId: process.env["TAIYIFLOW_FLOW_ID"],
    logger: createJsonLogger("info"),
  });
  ```

  见[可观测性](observability.md#日志)。

- **审批**。只有 `tools.ts` 与 `browser.ts` 处理了审批。默认 `confirm` 策略下，模型发起写操作会等待 `permissionTimeoutMs`（默认 5 分钟）后被拒绝。
- **凭证**。示例使用静态 API Key。令牌会过期的环境应改用 `accessToken` 回调并配置 `onUnauthorized`。
- **持久化**。只有 `worker-with-tasks.ts` 设置了状态目录。需要进程重启后补传工具结果的部署应为 `TaiyiAgent` 配置 `stateDirectory`。
