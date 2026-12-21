# TaiyiFlow Node SDK

> 面向 Node.js 后台、CLI 与服务的 TaiyiFlow SDK：通过 `TaiyiAgent` 主动驱动平台智能体，通过 `DigitalWorker` 构建可接活、请示、回报和恢复的数字员工。

**当前状态：Phase 0–Phase 10 已完成（离线），尚未在真实平台上联调。** 开发文档见 [docs/](docs/index.md)（VitePress 站点，入口为[快速开始](docs/getting-started.md)），由代码生成的 API 参考见 [docs/api-reference.md](docs/api-reference.md)。`TaiyiAgent` 已可发起 WS/SSE 流式对话、并行运行多个会话、执行自定义工具与 File/Search/Shell 内置工具，并在写操作前等待确认；执行暂停后可以恢复，断线后可以重接或从检查点续跑，未送达的工具结果会保留并补传。REST 能力客户端、SKILL、媒体理解与用户交互工具、Streamable HTTP 与 stdio MCP 已可用。可选的协同连接、定时任务工具，以及定时任务的执行、回报与断连恢复也已可用。`DigitalWorker` 可以常驻接收平台任务，经身份校验、审批与状态回报执行，并支持受控子任务。下文「目标特性」为设计目标，以 [plans/001-node-sdk-implementation.md](plans/001-node-sdk-implementation.md) 为准。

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

## 已实现（Phase 5）：执行控制与恢复

```ts
import { RecoveryPolicy, TaiyiAgent } from "taiyiflow-sdk";

const agent = new TaiyiAgent({
  baseUrl: process.env.TAIYIFLOW_BASE_URL!,
  apiKey: process.env.TAIYIFLOW_API_KEY!,
  flowId: process.env.TAIYIFLOW_FLOW_ID!,
  // 配置后，未送达的工具结果写入磁盘，进程重启后可以继续补传。
  stateDirectory: process.env.TAIYIFLOW_STATE_DIR,
  // 默认为 manual：断线后停在 disconnected，由调用方决定下一步。
  recoveryPolicy: RecoveryPolicy.AUTO,
});

const session = agent.createSession();
for await (const event of session.chat("帮我整理这份文档")) {
  if (event.messageText !== undefined) {
    process.stdout.write(event.messageText);
  }
}

if (session.state === "paused") {
  // 从暂停检查点继续同一次执行，不创建新的 run。
  for await (const _event of await session.resume()) {
    /* 继续读取事件 */
  }
}
```

使用要点：

- `session.pause()` 请求平台暂停，执行停在 `paused`；`session.cancel()` 取消这次执行。两者都通知平台，`session.interrupt()` 只释放本地资源。
- `session.attach()` 重接仍在执行的 run，`session.resume()` 从检查点继续。两者都不会创建新的 run；`session.retry()` 和 `session.repeat()` 才会以新的 run 重新开始。
- 恢复策略默认为 `manual`：断线后执行停在 `disconnected`，不抛异常，由调用方选择重接、续跑或重新开始。设为 `auto` 后，SDK 在限定次数内依次尝试：从检查点续跑、重接仍在执行的 run、确认执行已丢失后重新开始。状态无法确认时不会重新开始，本次执行以 `RecoveryError` 结束。
- 自动恢复不会重新开始出现过工具调用的执行，避免工具被重复执行。需要重新开始时由调用方显式调用 `retry()`。
- 工具结果先保存再回报。回报失败的结果保存在 Outbox 中，之后原样补传，工具不会重新执行。未配置 `stateDirectory` 时 Outbox 只在内存中。
- 进程重启后调用 `await agent.flushResumeReports()`，补传之前未送达的结果。

## 代码模式（代码编排）

- `new TaiyiAgent({ codeModeEnabled: true })`（默认关闭）让模型通过 `run_code` 提交一段 JavaScript 脚本，在本进程内执行，脚本里用 `call(name, args)` 并行调用本机工具与服务端工具，只把必要结果交回模型。`agent.createSession({ codeModeOverride: 'on' | 'off' })` 或 `session.codeModeOverride` 可按会话覆盖智能体默认值。
- 脚本内的工具调用按预批准派发：权限 Hook 的 `ASK` 视为 `ALLOW`、`DENY` 照常拒绝；`run_code` 自身按变更类工具审批。对话控制工具不能在脚本里调用。
- 单次脚本最多 200 次调用、同时 3 个、默认 600 秒，返回值上限 64 KB；本机子调用在结果之前一次性上报到 `POST /api/v1/agents/client/tool/sub-calls`。详见[代码模式](docs/code-mode.md)。

## 已实现（Phase 6）：REST 能力、SKILL、媒体与 MCP

```ts
import { ApiError, RestClient, StreamableHttpMcpClient, TaiyiAgent } from "taiyiflow-sdk";

const agent = new TaiyiAgent({
  baseUrl: process.env.TAIYIFLOW_BASE_URL!,
  apiKey: process.env.TAIYIFLOW_API_KEY!,
  flowId: process.env.TAIYIFLOW_FLOW_ID!,
});

// REST 能力：以同一个 RestClient 构造，自动附带凭证并结构化地报告错误。
const rest = new RestClient(process.env.TAIYIFLOW_BASE_URL!, {
  apiKey: process.env.TAIYIFLOW_API_KEY!,
});

// MCP：把远端工具注册进 agent，它们与本地工具经过同一条权限、Hook 与回报链。
const mcp = new StreamableHttpMcpClient(process.env.TAIYIFLOW_MCP_URL!, {
  headers: { Authorization: `Bearer ${process.env.TAIYIFLOW_MCP_TOKEN}` },
});
const toolNames = await mcp.registerTools("docs", agent.plugins);
// => ["docs" 服务下的每个工具，名称形如 "c_docs_search"]

try {
  const session = agent.createSession();
  for await (const event of session.chat("帮我查一下报销流程")) {
    if (event.messageText !== undefined) {
      process.stdout.write(event.messageText);
    }
  }
} catch (error) {
  if (error instanceof ApiError) {
    // error.status、error.errorCode 与 error.detail 保留服务端的原始信息。
  }
} finally {
  // agent.close() 会关闭注册进来的 MCP 客户端；这里再调用一次是安全的。
  await agent.close();
}
```

使用要点：

- REST 能力客户端与会话、模型、技能、记忆、配置、文件、定时任务、协同任务、通知、MCP server、主体、额度等相关，均以 `RestClient` 构造，例如 `new SessionClient(rest)`。凭证失效时刷新一次并重试。
- `FlowRunClient` 以 REST 运行 Flow：`run` 同步等待结果，`submitAsync` 加 `awaitTask` 异步提交并轮询。`submitAsync` 抛出 `SubmissionUnknownError` 表示无法确认平台是否已受理，此时应先 `poll` 核对，不要直接重发。
- SKILL：用 `FileSystemSkillProvider`、`BundledSkillProvider` 与 `PlatformSkillProvider` 提供技能，由 `SkillSupplier` 按请求供应，`SkillManager` 与 `SkillSynchronizer` 管理本地与平台技能。把 `skillSupplier` 与 `skillManager` 传给 `TaiyiAgent` 后，模型可以使用 `skill_list`、`skill_fetch` 等内置工具。
- 媒体理解：`document_unstructured`、`image_understanding`、`audio_understanding` 与 `video_understanding` 默认随内置工具注册，只处理会话工作区内的文件；用 `enableMediaTools: false` 关闭。
- 用户交互：传入 `userInteractionHandler` 后注册 `ask_user`，用于向用户提出结构化问题；传入 `enableRequestUserAction: true` 后注册 `request_user_action`，在平台支持挂起时暂停执行，等待用户本人完成登录、扫码等操作。
- MCP：`StreamableHttpMcpClient` 连接 HTTP 服务，`StdioMcpManager` 启动本地 stdio 服务。stdio 默认拒绝所有命令和环境变量，需通过 `StdioMcpPolicy` 的 `allowedCommands` 与 `allowedEnvironment` 显式放行，工作目录限定在 workspace 内。执行被取消时，MCP 调用随之取消，SDK 不会重发 `tools/call`。
- 以上能力的真实平台行为尚未联调。

## 已实现（Phase 7）：协同连接与定时任务

```ts
import {
  RestClient,
  ScheduleTools,
  TaiyiAgent,
  TaskExecutor,
  PlatformTaskReporter,
  AgentSessionTaskHandler,
} from "taiyiflow-sdk";

const agent = new TaiyiAgent({
  baseUrl: process.env.TAIYIFLOW_BASE_URL!,
  apiKey: process.env.TAIYIFLOW_API_KEY!,
  flowId: process.env.TAIYIFLOW_FLOW_ID!,
});

// 定时任务工具：模型可以列出、创建、更新、删除、开关定时任务并查询运行记录。
const rest = new RestClient(process.env.TAIYIFLOW_BASE_URL!, {
  apiKey: process.env.TAIYIFLOW_API_KEY!,
});
ScheduleTools.register(agent.plugins, rest);

// 执行平台派发的定时任务：先回报 running，再按 agent/ask/plan/command 路由执行。
const handler = new AgentSessionTaskHandler(() => agent);
const reporter = new PlatformTaskReporter(rest);
const executor = new TaskExecutor(handler, reporter);

const dispatch = /* 来自协同连接 task 事件的派发 */;
const outcome = await executor.run(dispatch);
// outcome.status 为 success、failed、timeout、cancelled 或 report_unknown。
```

使用要点：

- 协同连接默认关闭：只有显式创建 `CollaborationPlugin` 并调用 `start()` 才会连接，`TaiyiAgent` 自身不建立协同连接。连接提供心跳、入站静默检测和有界退避重连。
- `ScheduleTools` 注册 `schedule_list`、`schedule_create`、`schedule_update`、`schedule_delete`、`schedule_toggle` 与 `schedule_runs`，与其他工具经过同一条权限、Hook 与回报链。
- `TaskExecutor` 只有在平台确认 `running` 之后才执行任务。终态回报失败时任务进入 `report_unknown`，之后调用 `flushUnknownReports()` 只补传结果，不会重新执行任务。
- `AgentSessionTaskHandler` 的 command 模式把提示词交给 `shell_exec`，因此命令白名单与危险命令守卫同样生效。对话中途断连时，处理器在 `timeout_seconds` 预算内从网络检查点续跑，不重新发送提示词，也不取消服务端执行。
- 以上能力的真实平台行为尚未联调。

## 已实现（Phase 8）：数字员工

```ts
import { Ability, DigitalWorker, WorkerAuth, WorkerIdentity } from "taiyiflow-sdk";

const workerId = process.env["TAIYIFLOW_WORKER_ID"]!;
const worker = new DigitalWorker({
  baseUrl: process.env["TAIYIFLOW_BASE_URL"]!,
  auth: WorkerAuth.apiKey(process.env["TAIYIFLOW_API_KEY"]!),
  workspace: process.env["TAIYIFLOW_WORKSPACE"]!,
  identity: new WorkerIdentity(workerId, "taiyiflow-node-worker"),
  // 身份治理由使用方负责；校验失败即拒绝启动。
  identityValidator: {
    validate: (identity) => {
      if (identity.workerId !== workerId) {
        throw new Error("Unexpected worker identity");
      }
    },
  },
});

await worker.start();
// Worker 已连接并等待平台任务；同一 workerId 同时只运行一个实例。
await worker.wait();
// 停止时先拒绝新任务并等待在途任务，再关闭连接。
await worker.close();
```

也可以用配置文件运行 CLI，无需编写代码：

```bash
npm run build
node dist/worker/cli.js --config deploy/worker.yml
# 安装为依赖后：taiyiflow-worker --config deploy/worker.yml
```

使用要点：

- `start()` 建立协同连接；不调用时 Worker 不连接平台。`pause()`/`resume()` 显式停止和恢复接单，重连后保持暂停状态。
- 任务先向平台回报 running，成功后才执行；终态回报失败时进入 `report_unknown`，只补传结果，不重新执行。
- 默认任务由 `AgentSessionTaskHandler` 路由到 flow 会话；传入 `taskHandler` 可接管全部任务。
- 认证支持 `WorkerAuth.apiKey`、`WorkerAuth.jwt` 与 `WorkerAuth.persistentToken`。持久令牌只保存在 `EncryptedFileCredentialStore`，其文件须放在 workspace 与 state 目录之外。
- `run_subtask` 工具由 `SubtaskOrchestrator` 提供：子任务不能超出父请求的模式与能力，MCP 服务器只按名称继承并经 `subtaskMcpResolver` 重新解析配置。创建结果不确定时只做只读对账，找不到对应任务就按 `unknown` 返回，不执行。
- YAML 配置只引用环境变量名称（如 `token-secret: TAIYIFLOW_API_KEY`），扩展通过 `path#export` 动态加载；模板见 [deploy/worker.yml](deploy/worker.yml)。
- 最小部署：每个 workerId 一个进程，使用进程管理器在 SIGTERM 后等待至少 `execution.drain-timeout` 再强杀；`health_check.port` 为 0 时关闭健康检查端点。
- 以上能力的真实平台行为尚未联调。

## 已实现（Phase 9）：可选浏览器工具

```ts
import { TaiyiAgent } from "taiyiflow-sdk";

const agent = new TaiyiAgent({
  baseUrl: process.env.TAIYIFLOW_BASE_URL!,
  apiKey: process.env.TAIYIFLOW_API_KEY!,
  flowId: process.env.TAIYIFLOW_FLOW_ID!,
  // 缺省或 mode 为 "disabled" 时不注册任何浏览器工具
  browser: { mode: "headless", allowedHosts: ["example.com"] },
});
```

使用要点：

- 工具名为 `taiyiflow-in-chrome__*`，共 18 个，覆盖标签页、导航、点击与输入、元素信息、截图、读取文本与控制台、脚本执行；与其他工具走同一条权限、Hook、并发、取消与回报链。
- 模式为 `headless`（启动本地 Chromium）或 `remote_cdp`（连接已有的 Chromium，SDK 只关闭自己创建的上下文）。`set_browser_type` 固定返回不支持，运行时只支持 Chromium。
- `playwright-core` 是可选同伴依赖，第一次使用浏览器工具时才加载；需要时由使用方自行安装（`npm install playwright-core`），核心包不依赖它。浏览器相关的类型与类从子路径 `taiyiflow-sdk/browser` 导出（`BrowserSettings`、`BrowserMode`、`BrowserRuntime`、`registerBrowserTools`、`BrowserNetworkPolicy`、`isLoginGate`）。
- 导航只放行 `about:blank`、`allowedHosts` 中的主机，以及解析结果全部为公网地址或落在 `allowedCidrs` 内的目标；页面后续发出的每个请求都会再校验一次。远端端点与请求头的值不出现在序列化输出和错误信息中。
- `screenshot` 只保存到 `<workspace>/.snz1dp/browser/`，不接受自定义路径；`execute_js` 由 `executeJsEnabled` 单独开启，默认关闭。
- 打开或点击疑似登录页时，`navigate`、`tabs_create` 与 `click` 的结果会附带提示：不得代填账号密码，需要登录状态时调用 `request_user_action`。
- 数字员工在 YAML 中配置 `tools.browser` 段，端点与 `Authorization` 只写环境变量名称；模板见 [deploy/worker.yml](deploy/worker.yml)。
- 可运行的完整示例见 [examples/browser.ts](examples/browser.ts)。真实浏览器与 CDP 连接尚未联调。

## 已实现（Phase 10）：发布质量与可观测性

```ts
import { TaiyiAgent, createJsonLogger } from "taiyiflow-sdk";
import { createOtelTelemetry } from "taiyiflow-sdk/otel";

const agent = new TaiyiAgent({
  baseUrl: process.env.TAIYIFLOW_BASE_URL!,
  apiKey: process.env.TAIYIFLOW_API_KEY!,
  flowId: process.env.TAIYIFLOW_FLOW_ID!,
  // 结构化日志：默认不输出任何内容。
  logger: createJsonLogger("info", (line) => process.stdout.write(`${line}\n`)),
  // 可选遥测：核心包不依赖 OpenTelemetry，该子路径需要自行安装 @opentelemetry/api。
  telemetry: createOtelTelemetry(),
});
```

使用要点：

- 日志经可注入的 `logger` 输出，`withLogContext` 可以为一组日志附带固定字段；Authorization、凭证头和常见令牌字段在日志与异常中都会脱敏。
- `telemetry` 上报 `session.chat`、`tool.execute`、`ws.connect`、`mcp.call` 与 `worker.task` 五类 Span，以及对话与工具耗时、自动重连次数和 Outbox 深度；属性只包含标识符与状态。
- 质量保障：覆盖率门槛、长期运行与资源泄漏测试（`npm run test:stress`）、离线基准（`npm run bench`，说明与结果见 [benchmarks/README.md](benchmarks/README.md)）、依赖审计（`npm run audit`）以及 Linux/macOS × Node.js 22/24 的 CI 矩阵。
- 部署与发布：提供 [Dockerfile](Dockerfile) 与发布脚本 `scripts/release.sh`（从不推送，凭证只来自环境或 npm profile）。
- 镜像构建、密钥扫描与 CI 矩阵只能在 CI 环境中验证；真实平台的验收由使用方完成。

不要把真实密钥写入源码、示例、配置仓库或日志。

## 开发

要求 Node.js 22 及以上。

```bash
npm install
npm test                  # 单元与契约测试
npm run test:integration  # 需要真实后端，默认跳过
npm run test:stress       # 长期运行与资源泄漏测试，约 2–3 分钟
npm run bench             # 离线基准，结果记录在 benchmarks/RESULTS.md
npm run check             # lint、格式、类型、测试、构建与打包冒烟
npm run docs:api          # 由 dist 的类型声明重新生成 docs/api-reference.md
make sbom                # 构建并生成 CycloneDX SBOM 到 dist/sbom.cdx.json
```

仓库根目录的 `Makefile` 为这些命令提供同名入口，目标名与 Python SDK 的 Makefile 一致；`make help` 列出全部目标。

`docs/api-reference.md` 是生成文件，不要手工修改；CI 会校验它与代码一致。`docs/` 下各页面的代码块只引用真实存在的导出，示例只从环境变量读取配置。文档站点在 `docs/` 内单独安装依赖：

```bash
npm --prefix docs install
npm run docs:site:dev     # 本地预览文档站点，地址带上下文目录 /taiyi/nodesdk/docs/
npm run docs:site:build   # 构建到 docs/.vitepress/dist，默认上下文目录 /taiyi/nodesdk/docs/
```

对应的 Make 目标是 `make docs-init`、`make docs-dev`、`make docs-build`、`make docs-build-gh` 与 `make docs-preview`。

`tests/fixtures` 保存与 Python SDK 共用的协议样本副本。

示例只从 `TAIYIFLOW_BASE_URL`、`TAIYIFLOW_API_KEY`、`TAIYIFLOW_FLOW_ID` 读取配置：

```bash
npm run build
node examples/minimal.ts        # Node.js 22 需加 --experimental-strip-types
node examples/browser.ts        # 浏览器示例另读取可选的 TAIYIFLOW_CDP_ENDPOINT 等变量
```

## 安全与可靠性边界

- 默认权限为 `CONFIRM`；Shell 白名单为空，File/Search 限定 workspace。
- Shell 工作目录与 MCP cwd 不是操作系统沙盒，部署者仍需最小权限隔离。
- 工具结果只通过 `POST /api/v1/agents/client/call/result` 回报。
- `attach`/`resume` 不创建新 run；`retry`/`repeat` 才明确创建。
- 状态未知或副作用不确定时禁止自动重跑；Outbox 只补传结果，不重新执行工具。
- 协同 WS 默认关闭，仅显式 `start()` 后建立；同一 workerId 只运行一个 Worker 实例。
- API Key、JWT、persistentToken、Authorization 与敏感环境变量不写入普通 state、workspace 或日志。

## License

[MIT](LICENSE)
