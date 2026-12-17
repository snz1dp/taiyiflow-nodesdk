# MCP 接入

MCP（Model Context Protocol）是一种用统一协议把外部工具暴露给模型的标准。SDK 内置两类 MCP 客户端：**Streamable HTTP**（连接远程 MCP 服务端）和 **stdio**（由 SDK 启动并管理一个本地 MCP 子进程）。两者都把服务端的工具注册为 SDK 工具，注册后的工具与内置工具、自定义工具共用同一条权限、Hook、并发、取消与 REST 结果回报链。

适用场景：业务能力已经以 MCP 服务的形式存在（内部 API 网关、数据库查询、浏览器自动化等），不希望为每个能力重写一个工具函数。如果你能直接用 TypeScript 写出工具，优先使用[自定义工具](hooks.md#注册自定义工具)，链路更短，也不引入额外的进程或网络依赖。

需要先了解一个事实：SDK 不实现 MCP 服务端，也不负责平台侧的 MCP 配置；它只负责「客户端连接，并把工具调用接进统一调度链」。真实 MCP 服务端的兼容性目前只经过离线假服务端测试，接入前请使用方自行联调。

## 两种传输形态

```mermaid
flowchart LR
    subgraph local["你的进程"]
        H["StreamableHttpMcpClient"]
        M["StdioMcpManager"]
        C1["StdioMcpClient 子进程"]
        PM["PluginManager 以 c_ 前缀名称注册处理函数"]
        TD["ToolDispatcher 权限 Hook 执行 回报"]
    end
    S1["远程 MCP 服务端"]
    S2["本地 MCP 可执行程序"]
    TD --> PM
    PM --> H
    PM --> M
    M --> C1
    H -->|"HTTP POST，JSON 或 SSE 响应"| S1
    C1 -->|"stdin 换行分隔 JSON-RPC"| S2
    S2 -->|"stdout 响应帧"| C1
```

| 形态            | 入口                                        | 连接对象             | 何时使用                                              |
| --------------- | ------------------------------------------- | -------------------- | ----------------------------------------------------- |
| Streamable HTTP | `StreamableHttpMcpClient`                   | 远程 HTTP/HTTPS 端点 | MCP 服务端已独立部署，或需要跨机器共享                |
| stdio           | `StdioMcpManager` 加 `StdioMcpServerConfig` | SDK 启动的本地子进程 | MCP 服务以命令行程序形式分发（常见于社区 MCP server） |

SDK 不支持旧式的 SSE 传输型 MCP 服务端（握手到独立 SSE 端点、再经 POST 回传的那一类），只支持上述两类。这与「Streamable HTTP 客户端可以接收 SSE 格式的响应帧」是两回事，后者是支持的。

## 注册后的工具如何被调用

`registerTools(...)` 做三件事：向服务端请求 `tools/list`，为每个工具生成名称 `c_{server}_{tool}`，把处理函数注册进 `PluginManager`。例如 `registerTools("business", ...)` 注册的服务端工具 `lookup` 在 SDK 内叫 `c_business_lookup`。同名注册会直接覆盖先前的处理函数。

### 权限：默认策略下不需要审批

`c_*` 工具名不在写操作名单（`MUTATING_TOOLS`）中，因此各策略下的结论是：

| 场景                   | 结果                                                      |
| ---------------------- | --------------------------------------------------------- |
| 默认的 `confirm` 策略  | 直接放行，不进入审批                                      |
| `auto` 策略            | 直接放行                                                  |
| `readonly` 策略        | 拒绝（不在只读白名单内），除非为该工具名配置 `allow` 规则 |
| `ask`、`plan` 请求模式 | 不过滤，可被调用                                          |

SDK 无法判断一个远端 MCP 工具是否有副作用，所以「默认放行」意味着你需要自行决定哪些 MCP 工具应当逐次确认。做法是为具体的工具名配置规则，详见[细粒度配置](hooks.md#细粒度配置-permissionsettings)：

```ts
import { PermissionPolicy, PermissionRule, PermissionSettings } from "taiyiflow-sdk";

const settings = new PermissionSettings({
  policy: PermissionPolicy.CONFIRM,
  rules: [
    PermissionRule.of("ask", "c_business_send_mail"),
    PermissionRule.of("deny", "c_business_drop_table"),
  ],
});
```

### 工具目录与能力快照

`registerTools` 只注册处理函数，不生成工具定义，因此这样注册的 MCP 工具**不会**出现在 SDK 自动装配的本地工具目录（请求的 `available_tools` 与 `client_mcp_servers`）中。模型能否看到这些工具，取决于平台侧的 MCP 配置以及请求中显式列出的工具名。

平台下发 `mcp_tool` 事件后，SDK 在调度前会按本次请求的工具快照校验工具名：裸名 `c_{server}_{tool}` 或客户端形式 `c_local_c_{server}_{tool}` 任一出现在快照中即可通过，否则调用以 `Tool is not present in the capability snapshot` 失败。

## Streamable HTTP MCP

```ts
import { StreamableHttpMcpClient, TaiyiAgent } from "taiyiflow-sdk";

const token = process.env["TAIYIFLOW_MCP_TOKEN"] ?? "";
const client = new StreamableHttpMcpClient(process.env["TAIYIFLOW_MCP_URL"]!, {
  headers: token ? { Authorization: `Bearer ${token}` } : undefined,
});

const agent = new TaiyiAgent({
  baseUrl: process.env["TAIYIFLOW_BASE_URL"]!,
  apiKey: process.env["TAIYIFLOW_API_KEY"]!,
  flowId: process.env["TAIYIFLOW_FLOW_ID"],
  enableBuiltinTools: false,
});

try {
  const names = await client.registerTools(
    process.env["TAIYIFLOW_MCP_NAME"] ?? "mcp",
    agent.plugins,
  );
  process.stdout.write(`已注册的 MCP 工具：${names.join(", ") || "无"}\n`);

  const session = agent.createSession();
  for await (const event of session.chat("查询今天的待办并发送摘要")) {
    if (event.messageText !== undefined) {
      process.stdout.write(event.messageText);
    }
  }
} finally {
  await agent.close();
}
```

`registerTools` 会把客户端登记为可关闭资源，`agent.close()` 时随 `agent.plugins` 一并关闭；不需要 Agent 时也可以直接 `await client.close()`，它可以安全地重复调用。

### 构造参数

`new StreamableHttpMcpClient(serverUrl, init)`：

| 参数                    | 类型                     | 默认值       | 说明                                                                                           |
| ----------------------- | ------------------------ | ------------ | ---------------------------------------------------------------------------------------------- |
| `serverUrl`             | `string`                 | 必填         | 只接受 `http` 或 `https`，否则抛出 `ConfigurationError`                                        |
| `init.headers`          | `Record<string, string>` | 无           | 每个请求都携带的附加头，通常用于鉴权                                                           |
| `init.timeoutMs`        | `number`                 | `30_000`     | 单次 HTTP 请求的超时（毫秒），必须为正                                                         |
| `init.maxResponseBytes` | `number`                 | `1_048_576`  | 单次响应体上限，超出抛出 `McpError`                                                            |
| `init.fetch`            | `typeof fetch`           | 全局 `fetch` | 替换发送请求的函数，用于测试或自定义网络栈；与 Python SDK 不同，不能传入一个现成的 HTTP 客户端 |
| `init.logger`           | `Logger`                 | 不输出       | 用于输出会话结束失败等警告                                                                     |

### 一次 tools/call 的时序

```mermaid
sequenceDiagram
    participant D as ToolDispatcher
    participant C as StreamableHttpMcpClient
    participant S as MCP 服务端
    D->>D: 能力快照校验与权限检查
    D->>C: callTool(工具名, 参数, signal)
    C->>S: POST initialize（仅首次）
    S-->>C: 结果，可带 Mcp-Session-Id
    C->>S: POST notifications/initialized
    C->>S: POST tools/call（携带 Mcp-Session-Id）
    S-->>C: JSON 或 SSE 响应
    C-->>D: result 对象，包装为 ToolResult
    D->>D: 经 REST 回报平台
```

细节：

- **协议版本**：`initialize` 使用协议版本 `2025-03-26`（`MCP_PROTOCOL_VERSION`），客户端信息为 `taiyiflow-sdk`。初始化由锁保护，并发调用只初始化一次。
- **请求头**：`Accept` 同时带 `application/json` 与 `text/event-stream`；服务端在任意响应中返回 `Mcp-Session-Id` 时，后续请求都会回带该头。
- **响应格式**：按 `Content-Type` 区分。JSON 直接解析；SSE 则在所有事件中查找 `id` 等于本次请求 id 的那条，进度通知等其他事件被忽略。响应 `id` 不匹配、JSON-RPC `error`、非 2xx 状态码、非法 JSON 都抛出 `McpError`。
- **不跟随重定向**：请求以 `redirect: "manual"` 发送，3xx 按 HTTP 错误处理。
- **会话结束**：`close()` 时若已初始化且持有会话 id，会向服务端发 `DELETE` 终止会话；失败只记警告。
- **取消与超时不重放**：调用被取消或超时时，请求直接中止，SDK 不会自动重新发送 `tools/call`。远端工具可能已经执行，是否重试由你的业务决定。
- **结果原样透传**：服务端返回的 `result` 对象（通常是 `content` 数组）作为工具结果载荷原样交给回报链，SDK 不解析其中的文本或资源块。

## stdio MCP

```ts
import { StdioMcpManager, StdioMcpPolicy, StdioMcpServerConfig, TaiyiAgent } from "taiyiflow-sdk";

const workspace = process.env["TAIYIFLOW_WORKSPACE"]!;
const policy = new StdioMcpPolicy({
  workspace,
  allowedCommands: ["my-mcp-server"],
  allowedEnvironment: ["MCP_MODE"],
});
const manager = new StdioMcpManager(policy);
const config = new StdioMcpServerConfig("my-mcp-server", ["--readonly"], { MCP_MODE: "safe" });

const agent = new TaiyiAgent({
  baseUrl: process.env["TAIYIFLOW_BASE_URL"]!,
  apiKey: process.env["TAIYIFLOW_API_KEY"]!,
  flowId: process.env["TAIYIFLOW_FLOW_ID"],
  workspace,
  enableBuiltinTools: false,
});

try {
  const names = await manager.registerTools("local", config, agent.plugins);
  process.stdout.write(`已注册的 stdio MCP 工具：${names.join(", ") || "无"}\n`);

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

`StdioMcpManager` 以配置内容的哈希为键复用子进程：相同配置多次注册或调用共享同一个进程，不同配置各起一个。`registerTools` 会把管理器登记为可关闭资源，Agent 关闭时全部子进程一并结束。

### 为什么默认全部拒绝

stdio 形态会在你的机器上启动一个可执行程序，并把模型生成的参数交给它。SDK 无法审查这个程序做什么，因此策略采用白名单：命令与显式环境变量都必须逐项放行。这与 [Shell 工具](plugins.md#shell-与后台进程)的白名单思路一致。

### 默认拒绝项与限制

- **命令默认全部拒绝**：`command` 必须精确出现在 `allowedCommands` 中。
- **显式环境变量默认全部拒绝**：`env` 中的每个键都必须在 `allowedEnvironment` 中。
- **配置来自可信来源时可免白名单**：`trustServerConfig: true` 表示服务配置来自应用信任的来源，命令与环境变量不再逐项放行，其余限制照常生效。Worker 自动装配平台 MCP 服务时使用这一方式，与桌面端按平台配置原样启动一致。
- **不经过 shell**：命令与参数直接交给 `spawn`，并固定关闭 `shell` 选项，不解释引号、转义、管道或重定向。
- **环境变量最小化**：子进程只继承 `HOME`、`LOGNAME`、`PATH`、`SHELL`、`TERM`、`USER`（存在时）与已放行的显式变量，其余一律不传。
- **工作目录限定在 workspace 内**：`cwd` 未指定时为策略的 `workspace`；指定时必须解析到 workspace 之内的已存在目录。这是应用层的路径约束，不是操作系统沙盒，已放行的程序仍拥有当前系统用户的全部权限。
- **敏感值不落日志**：`StdioMcpServerConfig` 的值保存在私有字段中，转换为字符串时只显示参数与变量的数量，不输出内容；配置不写入任何持久化存储。子进程的 stderr 只被排空，不保存也不写日志。
- **上限**：见下表。

| `StdioMcpPolicy` 字段  | 默认值                                             | 含义                               |
| ---------------------- | -------------------------------------------------- | ---------------------------------- |
| `workspace`            | 必填                                               | 工作目录约束的根                   |
| `allowedCommands`      | 空                                                 | 允许启动的命令名                   |
| `allowedEnvironment`   | 空                                                 | 允许传入的环境变量名               |
| `trustServerConfig`    | `false`                                            | 服务配置来自可信来源，命令与环境变量免白名单 |
| `inheritedEnvironment` | `HOME`、`LOGNAME`、`PATH`、`SHELL`、`TERM`、`USER` | 从当前进程继承的变量名             |
| `maxServers`           | `16`                                               | 管理器同时持有的子进程数           |
| `maxArguments`         | `64`                                               | 参数个数上限                       |
| `maxArgumentChars`     | `16_384`                                           | 单个参数长度上限                   |
| `maxFrameBytes`        | `1_048_576`                                        | 单个 stdout 协议帧上限，超出即断开 |
| `maxLifetimeMs`        | `1_800_000`（30 分钟）                             | 子进程最长运行时间，到期后关闭     |
| `stopTimeoutMs`        | `2_000`                                            | 关闭时先终止进程，超时后强制结束   |

`new StdioMcpManager(policy, init)` 的 `init.requestTimeoutMs` 是单次请求等待响应的时间，默认 `30_000` 毫秒。所有时长都以毫秒计，这与 Python SDK 以秒计不同。

### 子进程的生命周期

子进程在首次 `listTools` 或 `callTool` 时才启动，启动前先执行策略校验，初始化握手失败会立即关闭进程并抛错。请求以换行分隔的 JSON-RPC 写入 stdin，响应按 `id` 从 stdout 分发；stdout 也接受 `Content-Length` 头分帧。

- 请求超时抛出 `McpError`，对应的迟到响应会被丢弃，进程保持运行。
- 进程退出、输出非法帧或帧超限时，所有挂起请求以错误结束；管理器会移除该实例，下一次调用重新启动。
- 运行满 `maxLifetimeMs` 后进程被关闭，挂起请求失败，后续调用重新启动。
- 请求被取消时，等待中的调用以中止原因拒绝，SDK 不会重放请求。

### StdioMcpServerConfig

`new StdioMcpServerConfig(command, args?, env?, cwd?)`：

| 参数      | 类型                     | 默认值 | 说明                       |
| --------- | ------------------------ | ------ | -------------------------- |
| `command` | `string`                 | 必填   | 可执行程序名，不能为空     |
| `args`    | `readonly string[]`      | `[]`   | 参数，逐项传递             |
| `env`     | `Record<string, string>` | `{}`   | 显式环境变量               |
| `cwd`     | `string \| undefined`    | 无     | 工作目录，缺省为 workspace |

除直接构造外，还有两种从配置文本创建的方法：

- `StdioMcpServerConfig.parse(value, environment?)` 读取 `stdio://<命令> [参数...]`（按空白切分，不做引号处理），或以 `data:` 开头、内容为 JSON 对象的 URI（支持 base64）。
- `StdioMcpServerConfig.fromDict(value)` 接受含 `command`、`args`、`env`、`cwd` 的对象。

这两种形式用于把平台 MCP 配置中的 stdio 描述转换为本地配置；得到的配置仍要通过策略校验才会真正启动。

## 平台 MCP 配置管理

`agent.mcpServers`（`McpServerClient`，对应平台的 `/api/v1/agents/mcp/servers`）用于管理平台侧的 MCP server 配置：列出某个 Flow 可用的配置、新建、更新、启用或停用、删除。请求与响应的字段以后端为准。

平台配置只决定模型侧可用的来源，不会改变 SDK 的本地权限链，也不会自动扩大请求的工具集合。平台经 `mcp_tool` 事件下发到客户端的调用，只有名称通过能力快照校验且匹配到本地已注册的处理函数时才由 SDK 执行。

SDK 不提供让模型在运行时增删 MCP 配置的工具。配置权在部署者：`TaiyiAgent` 的构造代码或数字员工的扩展。SDK 也不做基于系统负载的工具节流，只有并发上限控制。

## 数字员工子任务的 MCP 配置

`run_subtask` 派发子任务时，父请求只把 MCP server 的**名称**写入能力快照，不传递含凭证的配置。数字员工执行带 MCP 名称的对话型子任务时，必须通过扩展 `subtask-mcp-resolver` 提供一个 `SubtaskMcpResolver`，否则任务以配置错误失败。解析器的 `resolve(flowId, serverNames)` 返回「server 名称到配置对象」的映射，SDK 只保留名称在允许集合内的条目，写入子请求的 `client_mcp_servers`。配置方法见[数字员工](digital-worker.md#受控子任务)。

## 常见误区

- **注册了工具，模型却看不到**：`registerTools` 不生成工具定义，不会进入自动装配的本地工具目录。请检查平台侧 MCP 配置或请求中显式列出的工具名。
- **以为 MCP 工具会弹审批**：默认的 `confirm` 策略对 `c_*` 工具直接放行；有副作用的工具请配置 `ask` 规则。
- **`readonly` 下 MCP 工具全部被拒**：这是有意的保守设计，需要时为具体的工具名配置 `allow` 规则。
- **把 stdio 的 workspace 约束当成沙盒**：它只约束工作目录，不限制程序的系统权限。
- **超时后以为远端没有执行**：SDK 不重放请求，但服务端可能已经完成调用；重试前请确认工具是否幂等。
- **把同一个 MCP 客户端交给多个 Agent**：客户端被登记为可关闭资源，先关闭的 Agent 会关闭它，影响其他使用者。每个 Agent 使用独立的客户端，或自行管理生命周期。

## 相关文档

- [Hook 体系与权限审批](hooks.md)
- [内置工具插件](plugins.md)
- [数字员工](digital-worker.md)
- [故障排查](troubleshooting.md)
