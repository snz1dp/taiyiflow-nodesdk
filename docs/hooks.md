# 钩子（Hook）体系与权限审批

平台上的模型决定「要调用哪个工具」，而工具本身在你的 Node.js 进程里执行。SDK 在这两点之间提供两类扩展点：**Hook** 让你观察事件流、改写或接管工具调用；**权限策略**决定一次工具调用是直接放行、需要人工确认还是拒绝。两者都位于同一条工具调度链上，内置工具、自定义工具和 MCP 工具没有旁路。

适用场景：需要把工具调用接入内部审计、用本地实现替换某个工具、把审批委托给平台或自建审批系统，或者需要为无人值守的部署收紧默认权限。如果只是想让模型调用本地文件或 Shell，先读[内置工具插件](plugins.md)，再回到本页了解默认权限行为。

## 概念模型

```mermaid
flowchart LR
    P["平台事件流"] --> S["AgentSession 生产任务"]
    S -->|"每个事件"| SH["StreamHook<br/>onEvent / onChunk"]
    S -->|"工具事件"| D["ToolDispatcher"]
    D --> N1{"能力快照与<br/>请求模式检查"}
    N1 -->|"通过"| N2{"权限判定<br/>PermissionGate 或 permissionHook<br/>+ 追加 permissionHooks"}
    N2 -->|"allow"| B["ToolExecutionHook.before"]
    N2 -->|"ask"| W["等待 approve / deny"]
    W -->|"批准"| B
    N2 -->|"deny"| F["失败结果"]
    B --> T["takeover 或插件执行"]
    T --> A["ToolExecutionHook.after"]
    A --> R["REST 回报结果"]
    F --> R
    S -->|"生命周期"| SH2["SessionHook<br/>onStart / onFinish / onClose"]
```

| Hook                | 方法                                            | 触发时机                                          | 能否改变结果                           | 方法抛异常时                                                  |
| ------------------- | ----------------------------------------------- | ------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------- |
| `StreamHook`        | `onEvent`、`onChunk`、`onError`、`onClose`      | 每个流事件；`onChunk` 仅对带文本的 `message` 事件 | 否，纯观察                             | 记录日志，事件照常入队                                        |
| `SessionHook`       | `onStart`、`onFinish`、`onInterrupt`、`onClose` | 会话开始、到达终态、本地中断、关闭                | 否，纯观察                             | 记录日志                                                      |
| `ToolExecutionHook` | `before`、`takeover`、`after`                   | 权限判定通过之后、执行前后                        | 是：取消或改写调用、替代执行、改写结果 | `before`/`takeover` 异常变成失败结果；`after` 异常只记录日志  |
| `PermissionHook`    | `onPermission`                                  | 每次工具调用的权限判定                            | 是：返回 `allow`/`deny`/`ask`          | 判定按 `deny` 处理，原因文本为 `Permission check failed: ...` |

Hook 是普通的 TypeScript 对象：四个接口的方法全部可选（`PermissionHook.onPermission` 除外），既可以同步返回，也可以返回 Promise，调度链统一 `await`。Hook 可以注册在 Agent 级（`new TaiyiAgent({ streamHooks, sessionHooks, toolHooks, permissionHooks })`，或 `agent.onStream()` / `onLifecycle()` / `onToolExecution()` / `onPermission()`），也可以注册在会话级（`agent.createSession({ toolHooks: [...] })` 等同名字段）。同一类 Hook 按「Agent 级在前、会话级在后」的顺序执行。

Hook 是观察者与受信扩展代码，不是并发消费通道：注册 `StreamHook` 后，调用方仍然通过 `for await (const event of session.chat(...))` 消费同一个事件流；SDK 不为 Hook 另建无界后台任务，观察类 Hook 抛出的异常只经 logger 记录，不会中断会话。

## 流与会话 Hook

```ts
import { TaiyiAgent } from "taiyiflow-sdk";
import type { SessionHook, StreamHook } from "taiyiflow-sdk";

const loggingStreamHook: StreamHook = {
  onChunk(sessionId, chunk) {
    process.stdout.write(chunk);
  },
  onError(sessionId, error) {
    console.error(`stream failed: ${error instanceof Error ? error.name : "unknown"}`);
  },
};

const lifecycleHook: SessionHook = {
  onStart(sessionId) {
    console.log(`session started: ${sessionId}`);
  },
  onFinish(sessionId) {
    console.log(`session finished: ${sessionId}`);
  },
};

const agent = new TaiyiAgent({
  baseUrl: process.env["TAIYIFLOW_BASE_URL"] ?? "",
  apiKey: process.env["TAIYIFLOW_API_KEY"] ?? "",
  flowId: process.env["TAIYIFLOW_FLOW_ID"],
});
agent.onStream(loggingStreamHook).onLifecycle(lifecycleHook);

const session = agent.createSession();
for await (const event of session.chat("你好")) {
  void event; // 事件仍由这里消费；StreamHook 只是同时观察
}
await agent.close();
```

- `onEvent` 先于 `onChunk` 触发；`onChunk` 只在 `event.messageText !== undefined` 时触发，文本只来自文本型 `data.chunk`。
- `onClose(sessionId, reason)` 在流关闭时触发，`reason` 为 `Paused`、`Cancelled by user`、`Execution interrupted`、`Cancelled on server` 之一或 `null`；`onError` 在流错误时触发，随后通常还有一次 `onClose`。
- `onFinish` 在会话到达终态时触发（早于 `onClose`），此时后台进程仍可被后续运行读取；`onClose` 对应会话真正关闭。
- 会话状态、事件类型与流式消费的细节见[智能体与会话](agent-and-session.md)。

## 一次工具调用的完整时序

工具事件（`client_tool`、`mcp_tool`、`built_in`）到达后，会话状态转为 `tool_calling`，调度在一个独立的异步任务中并发进行，生产任务继续读取事件流——否则等待审批的工具会阻塞生产者，调用方在消费回调里调用 `pause()`/`cancel()` 时会死锁。

```mermaid
sequenceDiagram
    participant M as 平台/模型
    participant S as AgentSession 生产任务
    participant D as ToolDispatcher
    participant G as 权限判定
    participant C as 调用方消费循环
    participant X as 插件或 takeover
    participant O as Outbox 与 REST
    M->>S: client_tool 事件
    S->>D: 创建调度任务
    D->>G: 能力快照、请求模式检查、权限判定
    G->>G: 判定为 ask，登记待审批
    S->>C: 工具事件入队（审批已登记）
    C->>G: session.approve(callId)
    G-->>D: allow
    D->>D: ToolExecutionHook.before
    D->>X: takeover 或插件执行
    D->>D: ToolExecutionHook.after
    D->>O: 先写 Outbox，再 POST 结果
    O-->>M: /api/v1/agents/client/call/result
```

上图以 `ask` 为例；判定为 `allow` 时没有审批环节，判定为 `deny` 时直接得到失败结果并进入回报。

调度链各环节按固定顺序执行，任一环节产生失败结果即直接进入回报，不再执行后续环节：

1. **能力快照**：工具名必须出现在本次请求的 `availableTools` 快照里（接受 `c_local_<name>` 写法），否则失败：`Tool is not present in the capability snapshot`。
2. **请求模式**：`ask`/`plan` 模式下，写操作类工具直接失败：`Mutating tools are disabled in ask mode`。写操作的判定使用黑名单（见下文），不受 `READONLY` 白名单影响。
3. **权限判定**：策略级判定（默认 `PermissionGate`）与追加的 `PermissionHook` 依次判定，任一返回 `deny` 即失败，失败文本就是判定的 `reason`（缺省为 `Permission denied`）。`ask` 在此处阻塞等待 `approve()`/`deny()`。
4. **`before`**：按注册顺序执行；返回 `undefined` 表示取消调用（`Tool call cancelled by before hook`），返回新的 `ToolCall` 则替换后续执行所用的调用；抛异常则失败（`Before hook failed: ...`，异常文本经脱敏）。
5. **`takeover` 或插件执行**：按注册顺序调用 `takeover`，第一个返回结果的 Hook 生效并停止；全部返回 `undefined` 时交给 `PluginManager` 执行已注册的处理函数。
6. **`after`**：按注册顺序执行，返回结果则替换当前结果；抛异常只记录日志，当前结果保留。
7. **回报**：结果先写入有界 Outbox，再经 `POST /api/v1/agents/client/call/result` 回报平台。工具结果只走这条 REST 通路，不在对话 WebSocket 上增加回传旁路。

工具事件进入调用方队列之前，调度任务会先让审批请求登记完成（有界让步几轮事件循环），因此消费循环读到工具事件后可以立即 `session.approve(callId)`。

### ToolExecutionHook：before、takeover、after

| 方法                                 | 入参                                       | 返回值语义                                                                      |
| ------------------------------------ | ------------------------------------------ | ------------------------------------------------------------------------------- |
| `before(sessionId, toolCall)`        | 模型发出的原始调用（权限判定所依据的对象） | 返回 `ToolCall`：替换后续执行用的调用；返回 `undefined`：取消调用并形成失败结果 |
| `takeover(sessionId, toolCall)`      | `before` 改写后的调用                      | 返回 `ToolResult`：以它作为最终结果，不再执行插件；返回 `undefined`：不接管     |
| `after(sessionId, toolCall, result)` | 实际执行的调用与当前结果                   | 返回 `ToolResult`：替换结果；返回 `undefined`：保留原结果                       |

`takeover` 返回 `undefined` 与返回结果的差别是「是否接管执行」：返回 `undefined` 时同一个 Hook 对后续 Hook 与插件执行不产生任何影响；返回结果时插件处理函数根本不会被调用，适合把某个工具名映射到本地实现、缓存或内部系统。

```ts
import { ToolResult } from "taiyiflow-sdk";
import type { TaiyiAgent, ToolCall, ToolExecutionHook } from "taiyiflow-sdk";

const localToolHook: ToolExecutionHook = {
  async takeover(sessionId, toolCall) {
    if (toolCall.name !== "local_echo") {
      return undefined; // 不接管，交给其他 Hook 或已注册的处理函数
    }
    return ToolResult.ok(toolCall.id, { echo: toolCall.arguments });
  },
};

declare const agent: TaiyiAgent;
agent.onToolExecution(localToolHook);
```

`ToolResult` 有三个构造入口：`ToolResult.ok(callId, result)`（成功）、`ToolResult.fail(callId, error)`（失败，`error` 文本会回传给模型）、`ToolResult.suspended(callId, {...})`（挂起，见[内置工具插件](plugins.md)）。非挂起结果必须带明确的 `success`，否则回报阶段抛 `ToolExecutionError`（`Tool result for call ... must set success or suspend`）并使会话失败。

### 注册自定义工具

```ts
import { TaiyiAgent, ToolResult, toolDefinition } from "taiyiflow-sdk";
import type { ToolCall, ToolExecutionContext } from "taiyiflow-sdk";

async function businessLookup(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult> {
  // 同步函数同样可用；返回非 ToolResult 的值会被包装为成功结果
  return ToolResult.ok(call.id, { session: context.sessionId });
}

const agent = new TaiyiAgent({
  baseUrl: process.env["TAIYIFLOW_BASE_URL"] ?? "",
  apiKey: process.env["TAIYIFLOW_API_KEY"] ?? "",
  flowId: process.env["TAIYIFLOW_FLOW_ID"],
  workspace: "./workspace",
});
agent.registerTool("business_lookup", businessLookup, {
  definition: toolDefinition(
    "business_lookup",
    "查询内部业务系统",
    { keyword: { type: "string" } },
    { required: ["keyword"] },
  ),
  maxExecutionTimeMs: 120_000, // 可选，必须为正数
});
await agent.close();
```

Node SDK 要求自定义工具提供 `definition` 才会进入发给模型的工具目录：只注册处理函数而不提供定义的工具可以被执行（例如由平台 MCP 配置下发调用），但不会被 SDK 自动声明给模型。

`ToolExecutionContext` 携带本次调用的运行上下文，处理函数据此定位资源：

| 字段                                | 说明                                                               |
| ----------------------------------- | ------------------------------------------------------------------ |
| `sessionId` / `runId` / `messageId` | 会话、运行与消息标识（后两者可能为空）                             |
| `taskId`                            | 本次工具调用的 `call.id`                                           |
| `flowId`                            | 当前业务 Flow                                                      |
| `requestMode`                       | `ask` / `plan` / `agent`                                           |
| `chatRequest`                       | 本次运行的首帧请求快照（只读使用）                                 |
| `allowedTools`                      | 能力快照中的工具名集合                                             |
| `workspace`                         | 本会话的工作目录（配置根目录下的会话子目录）                       |
| `cancellationRequested`             | 返回当前运行是否已请求取消的函数                                   |
| `signal`                            | 运行被取消或中断时触发的 `AbortSignal`，长操作应据此停止并释放资源 |
| `capabilities`                      | 附加能力信息（技能名、推理与模型快照等）                           |

自定义工具与内置工具、HTTP MCP、stdio MCP 使用同一权限、Hook、并发、取消和回报链。自定义工具名不在只读白名单内：`readonly` 策略下它不会出现在工具目录里，模型若发出该调用也会被拒绝（显式 `allow` 规则只豁免执行判定，不改变目录过滤）。自定义工具若产生外部副作用，必须自行保证幂等并与平台对账，不能依赖「结果回报失败后重跑」来修复。

## 权限判定

### 三档策略

| 策略              | 只读白名单内工具 | 写操作（黑名单）                                                                               | 未分类工具（MCP `c_*`、自定义注册等）            |
| ----------------- | ---------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| `readonly`        | 放行             | 拒绝                                                                                           | **拒绝**（fail-closed），显式 `allow` 规则可豁免 |
| `confirm`（默认） | 放行             | ASK，等待裁决                                                                                  | 放行                                             |
| `auto`            | 放行             | Shell 过高危守卫后放行；`write_file`/`file_edit` 仍按 `writeConfirmation` 决定；其余写操作放行 | 放行                                             |

写操作黑名单（`MUTATING_TOOLS`，判定函数 `isMutatingTool`）：`shell`、`bash`、`execute_command`、`shell_exec`、`process_stop`、`process_cleanup`、`task_stop`、`task_delete`、`task_cleanup`、`todo_write`、`schedule_create`、`schedule_update`、`schedule_delete`、`schedule_toggle`、`skill_create`、`skill_upload`、`skill_delete`、`file_edit`、`write_file`、`document_unstructured`、`run_subtask`、`request_user_action`。

`readonly` 采用只读白名单（`READONLY_TOOLS`，判定函数 `isReadOnlyTool`）而不是黑名单，原因在于黑名单只能列出 SDK 已知的写工具：MCP 工具、自定义注册工具和将来新增的工具都不在名单里，黑名单语义下它们会被静默放行。白名单收录 SDK 实际注册的只读工具：`read_file`、`glob_files`、`search_files`、`list_files`、`search`、`grep`、`task_list`、`task_output`、`process_list`、`process_output`、`ask_user`、`skill_list`、`skill_fetch`、`image_understanding`、`audio_understanding`、`video_understanding`、`schedule_list`、`schedule_runs`、`session_context`，以及浏览器/桌面端的只读后缀工具（`taiyiflow-in-chrome__` 前缀下的 `tabs_context`、`read_text`、`read_console`，`taiyiflow-computer__` 前缀下的 `displays_context`、`windows_context`、`screenshot`）。名单外的名称一律拒绝，并且不会出现在发给模型的工具目录里。

逃生通道是显式 `allow` 规则：`PermissionRule.of("allow", "c_server_tool")`。它的作用范围需要看清——白名单拒绝位于规则匹配之后，所以规则能豁免**未分类工具**的执行判定；但黑名单内的写工具（如 `shell`）在规则匹配之前就已被 `readonly` 拒绝，`allow` 规则对它们无效。另外工具目录的过滤不读取规则：`readonly` 下名单外工具仍然不会提供给模型。因此要在只读部署里使用 MCP 或自定义工具，实际可行的方式是提供自定义 `permissionHook`、按类别放宽 `categoryPolicies`，或改用其他档位并辅以 `deny`/`ask` 规则收紧。

### PermissionGate 的判定顺序

`TaiyiAgent` 默认安装内置 `PermissionGate` 作为策略级判定，按下面的顺序做出第一个决定：

```mermaid
flowchart TD
    A["工具调用"] --> B{"浏览器/桌面工具?"}
    B -->|"是"| BR["deny/ask 规则 → 只读后缀放行 →<br/>readonly 拒绝 → allow 规则 → browserPermissionMode"]
    B -->|"否"| C{"readonly 且为写工具?"}
    C -->|"是"| D1["deny"]
    C -->|"否"| E{"write_file / file_edit?"}
    E -->|"是"| WC["deny 规则 → deny<br/>writeConfirmation=direct → allow<br/>否则 ask"]
    E -->|"否"| F{"显式 deny / ask 规则?"}
    F -->|"deny"| D2["deny"]
    F -->|"ask"| K1["ask"]
    F -->|"无"| G{"命令不可完全解析?"}
    G -->|"是"| OP["auto：只过高危守卫<br/>其他档位：ask"]
    G -->|"否"| H{"显式 allow 规则?"}
    H -->|"是"| L1["allow"]
    H -->|"否"| I{"readonly 名单外?"}
    I -->|"是"| D3["deny"]
    I -->|"否"| J{"auto?"}
    J -->|"是"| AU["过高危守卫与加载器 env 守卫<br/>通过则 allow"]
    J -->|"否"| K{"写操作?"}
    K -->|"否"| L2["allow"]
    K -->|"是"| K2["ask"]
```

几点直接来自这个顺序的事实：

- `write_file`/`file_edit` 走独立分支：`confirm` 档下即使配置了 `allow` 规则也会 ASK，只有 `writeConfirmation: "direct"` 才直接放行；`auto` 档同样如此。想让自动模式真正自动写文件，必须同时设置 `writeConfirmation: "direct"`。
- 显式 `deny`/`ask` 规则先于 AUTO 守卫和 `allow` 规则，优先级最高；规则命中 `deny` 时，原因文本（形如 `命令 "..." 命中权限规则 (deny)`）作为工具失败文案回传模型。
- 显式 `allow` 规则命中时跳过 AUTO 守卫，但前提是命令可被完全解析；不可解析的命令在 AUTO 下仍要过高危守卫，在其他档位下一律 ASK 并附原因（`命令无法完全解析 (...)，需确认未覆盖的命令规则`）。
- 工具目录的可见性与判定同步：`readonly` 下名单外工具不提供给模型，`ask`/`plan` 模式下写操作类工具不提供，需要平台特性支持的工具（如媒体理解）在 Flow 元数据不满足时也不提供。

### 细粒度配置：PermissionSettings

```ts
import { PermissionPolicy, PermissionRule, PermissionSettings } from "taiyiflow-sdk";
import type { TaiyiAgent } from "taiyiflow-sdk";

const agent: TaiyiAgent = new TaiyiAgent({
  baseUrl: process.env["TAIYIFLOW_BASE_URL"] ?? "",
  apiKey: process.env["TAIYIFLOW_API_KEY"] ?? "",
  flowId: process.env["TAIYIFLOW_FLOW_ID"],
  permissionPolicy: PermissionPolicy.CONFIRM,
  permissionSettings: new PermissionSettings({
    policy: PermissionPolicy.CONFIRM,
    rules: [PermissionRule.of("deny", "shell", "rm "), PermissionRule.of("allow", "shell", "git ")],
    categoryPolicies: { shell: PermissionPolicy.AUTO },
  }),
});
```

| 字段                    | 类型                                                       | 默认值       | 说明                                                                                                                                                                                                                                                                         |
| ----------------------- | ---------------------------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `policy`                | `PermissionPolicy`                                         | `"readonly"` | 基础档位。`TaiyiAgent` 构造门禁时以 `permissionPolicy`（默认 `"confirm"`）为兜底，再应用 `permissionSettings` 中显式给出的字段                                                                                                                                               |
| `rules`                 | `PermissionRule` 序列                                      | 空           | 规则列表；原始字符串配置可用 `PermissionRule.of(action, toolName?, commandPrefix?)` 归一（未知 action 按 `"ask"`，两个选择器都为空的条目丢弃）                                                                                                                               |
| `writeConfirmation`     | `"confirm" \| "direct"`                                    | `"confirm"`  | `file_edit`/`write_file` 的写确认：`"direct"` 直接放行，`"confirm"` 进入 ASK                                                                                                                                                                                                 |
| `browserPermissionMode` | `"ask" \| "follow_a_plan" \| "skip_all_permission_checks"` | `"ask"`      | 浏览器写操作：`"ask"`、`"follow_a_plan"`（仅在 `confirm` 档下 ASK）、`"skip_all_permission_checks"`                                                                                                                                                                          |
| `categoryPolicies`      | `{ [category]: PermissionPolicy }`                         | 空           | 按类别覆盖基础档位，类别由工具名前缀推导：`shell`（`shell*`、`process_*`、`task_stop/delete/cleanup`）、`file`（`read_file`、`write_file`、`file_edit`、`glob_files`、`search_files`、`document_unstructured`）、`browser`、`skill`（`skill_*`）、`schedule`（`schedule_*`） |

规则匹配与优先级：

- `PermissionRule.of(action, toolName?, commandPrefix?)`。`toolName` 精确匹配（不区分大小写）；`commandPrefix` 会按分词拆成「可执行名 + 前若干个参数」，与命令分析得到的每个候选逐一比对，参数逐项相等即命中。只带 `commandPrefix` 的规则只对带命令文本的调用（Shell 类工具）生效。
- 多条规则命中时，任一 `deny` 即为 `deny`；否则任一 `ask` 即为 `ask`；否则取 `allow`。
- `categoryPolicies` 不影响 `write_file`/`file_edit` 的写确认分支。

设置不可变：`PermissionSettings` 在构造时拷贝规则与映射并冻结，只能在构造层或 Worker YAML 中修改；技能正文、模型参数和运行中的会话都没有修改权限的通道。需要注意，传入 `permissionSettings.policy` 后门禁判定以它为准，而工具目录过滤仍按 `permissionPolicy` 执行——两者应保持一致，否则会出现「目录里给了模型、调用时却被拒绝」或相反的情况。

### Shell 命令的静态分析与 AUTO 守卫

权限判定不执行命令，而是对调用参数做静态分析（`extractCommand` 与 `analyzeCommandArguments` 均从包根导出）：结构化形式（`command` + `args`）直接把 argv 作为字面量；字符串形式按 shell 分词规则切分引号与转义，并按 `;`、`|`、`&&`、换行拆成多段，对 `env`、`command`、`exec`、`nohup`、`time`、`builtin` 做解包，对 `sh -c`、`bash -c`、`cmd /c`、`powershell -Command` 的脚本体递归分析。出现未闭合引号、命令替换、命令位置的变量展开、子 shell、超出分析预算等情况时，命令被标记为「不可完全解析」并带上原因。

`auto` 档对分析出的每个候选命令应用高危守卫：关机/重启、`sudo`、`dd` 写设备文件、递归删除系统目录或用户目录、fork bomb、反向 shell、下载外部文件、覆盖或截断敏感文件、全局可读写权限变更等，并覆盖 Windows 与 PowerShell 的对应形式。间接执行载荷同样拦截：

- `find -exec/-execdir/-ok/-okdir` 与 `find -delete` 一律拒绝——实际执行的子命令无法可靠核实。
- `git -c` / `--config-env` 注入可执行配置键按三层矩阵拒绝（大小写不敏感）：固定的可执行键（`core.editor/pager/sshCommand/fsmonitor/askpass/gitProxy/hooksPath/alternateRefsCommand`、`diff.external`、`sequence.editor`、`interactive.diffFilter`、`gpg.program`、`gpg.ssh.program`、`sendemail.sendmailcmd`、`uploadpack.packObjectsHook`、`instaweb.httpd`、`man.cmd`）；整段前缀 `alias.`、`credential.`、`pager.`；若干子键族（`filter.*.clean/smudge/process`、`diff.*.textconv/command`、`difftool.*.cmd`、`mergetool.*.cmd/path`、`browser.*.cmd/path`、`man.*.cmd/path`、`merge.*.driver`、`tar.*.command`）。`--config-env` 命中即拒，因为它的值是环境变量名，真实载荷不在 argv 中。
- 显式 `env` 参数中的加载器类变量（`LD_*`、`DYLD_*`、`NODE_OPTIONS`、`NODE_PATH`、`PYTHON*`、`PERL5*`、`BASH_ENV`、`GIT_CONFIG_*`、`GIT_SSH*` 等）命中即拒绝：这类变量能在被分析的命令之外加载任意代码。

良性用法（`find . -name '*.ts'`、`git -c color.ui=always status`、`git --config-env user.name=NAME_ENV commit`）不受影响。确需被拦形式时切换到 `confirm` 档由用户裁决，或配置显式 `allow` 规则。守卫只在 `auto` 档生效，它是对已知危险形式的拦截，不是沙盒。

### 本地 ASK 审批

默认策略返回 `ask` 后，调用在会话级登记等待，直到收到裁决或超时：

```ts
import { EventType } from "taiyiflow-sdk";
import type { AgentSession } from "taiyiflow-sdk";

declare const session: AgentSession;

for await (const event of session.chat("把当前目录的文件整理成清单并保存为 list.md")) {
  if (event.messageText !== undefined) {
    process.stdout.write(event.messageText);
    continue;
  }
  if (!event.isTool) {
    continue;
  }
  const data = event.data as Record<string, unknown>;
  const fn = (data["function"] ?? data["command"]) as Record<string, unknown>;
  const callId = String(fn["id"]);
  if (fn["name"] === "write_file") {
    session.approve(callId);
  } else {
    session.deny(callId, "only write_file is allowed in this demo");
  }
}
```

| 结局                                                 | 工具收到的结果                               | 说明                                                                                                  |
| ---------------------------------------------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `session.approve(callId)`                            | 正常执行                                     | 审批请求在工具事件对消费者可见之前已登记，读到事件即可裁决                                            |
| `session.deny(callId, reason)`                       | 失败，错误文本为 `reason`                    | `reason` 为空白时使用 `Permission denied by user`；该文本回传模型                                     |
| 等待超时（`permissionTimeoutMs`，默认 300,000 毫秒） | 失败，错误文本为带工具名与等待时长的超时说明 | 文案提示模型换用不需要确认的方案；`permissionTimeoutMs: 0` 表示永不超时                               |
| 会话被暂停、取消、本地中断或失败                     | 不再执行，结果不回报                         | 所有待审批项一并拒绝，在途调度任务同时取消；平台上未完成的调用由服务端在其暂停/取消检查点标记为已取消 |
| 未知或重复的 `callId`                                | `approve()`/`deny()` 返回 `false`            | `false` 表示回执无效，不表示「拒绝成功」                                                              |

超时在实现上按拒绝处理，但对模型表现为一段明确的超时说明（`confirmationTimeoutMessage`）而不是用户拒绝，模型可据此选择其他方案。等待期间流保持打开，流看门狗改用工具周期（不低于 31 分钟），不会因等待审批而触发空闲超时。

### 策略级 permissionHook 与追加 permissionHooks

两者不是同一层：

- `new TaiyiAgent({ permissionHook })` 是**策略级**入口，完全替换内置 `PermissionGate`：此后 `permissionSettings` 的规则与档位不再参与判定，`permissionPolicy` 只剩工具目录过滤。`DigitalWorker` 用这个入口接入平台审批，避免平台裁决之前被本地 ASK 等待阻断。
- `agent.onPermission(hook)` / `new TaiyiAgent({ permissionHooks: [...] })` 是**追加**的 Hook，在策略级判定未拒绝之后才执行。策略级返回 `ask` 时，等待裁决发生在追加 Hook 之前；因此追加 Hook 只能「更严」（把放行改为拒绝），不能把 `ask` 或 `deny` 放宽为放行。每个追加 Hook 同样受 `permissionTimeoutMs` 约束。

```ts
import { PermissionDecision } from "taiyiflow-sdk";
import type { PermissionHook, TaiyiAgent } from "taiyiflow-sdk";

const denyShell: PermissionHook = {
  onPermission(sessionId, toolCall) {
    if (
      toolCall.name &&
      ["shell", "bash", "execute_command", "shell_exec"].includes(toolCall.name)
    ) {
      return PermissionDecision.DENY;
    }
    return PermissionDecision.ALLOW;
  },
};

declare const agent: TaiyiAgent;
// 追加：在默认 PermissionGate 之后执行，只用于额外收紧
agent.onPermission(denyShell);
```

`onPermission` 是必选方法，可以直接返回 `"allow"`/`"deny"`/`"ask"` 之一，也可以返回 `{ decision, reason }` 以携带原因文本（`reason` 会作为工具失败文案回传模型）。作为策略级 `permissionHook` 使用时，它必须自己给出完整的判定，SDK 不会补默认值。平台侧的审批、待办与通知流程见[数字员工](digital-worker.md)。

## 工具结果回报

回报载荷包含 `flow_id`、`session_id`、`message_id`、`run_id`、`call_id` 以及 `success`/`result`/`error_message`；挂起结果只携带 `suspend` 节点。回报先写入 Outbox 再发送，网络失败时补传的是已保存的结果，不会重新执行工具：

- 平台返回 400 且错误码为 `tool_call_paused` 或 `tool_call_cancelled`：该调用已被平台作废（用户暂停或取消），记录直接丢弃。
- 401、403、408、429、5xx 及网络错误：重试。单次回报最多连续重试 3 次，间隔从 500 毫秒起指数退避；记录级重试预算为 32 次，耗尽后进入死信。
- 其他 4xx（如 `tool_call_success_required`、`invalid_suspend_payload`、`invalid_approval_rule`）：确定性的请求缺陷，直接进入死信，不重试。
- 同一 `call_id` 的结果冲突时进入死信。会话在暂停、取消或中断之后产生的迟到结果不会回报。

Outbox 默认在内存中，容量 1000 条、单条 1 MiB、总量 16 MiB（`OUTBOX_LIMIT_DEFAULTS`）；配置 `stateDirectory` 后落盘。死信对账、补传与 `stateDirectory` 的使用见[执行控制与恢复](execution-control.md)，报错排查见[故障排查](troubleshooting.md)。不得通过重跑工具来修复回报失败。

## 安全要点与常见误区

- **把 workspace 路径限制当作沙盒**。File/Search 的工作目录限制与 Shell 的 `cwd` 限制只是 SDK 自身的路径校验；一个已放行的程序仍能访问其操作系统权限范围内的任何资源。生产部署需要独立低权限用户与进程隔离，见[部署](deployment.md)。
- **以为 `auto` 等于全自动**。`auto` 只对 Shell 应用高危守卫，`write_file`/`file_edit` 在默认 `writeConfirmation` 下仍会 ASK；被守卫拦截的命令在 `auto` 下直接拒绝而不是转人工。
- **在 `readonly` 下期望 MCP 或自定义工具可用**。它们不在只读白名单内：工具目录不提供，调用也会被拒绝；`allow` 规则只豁免执行判定。需要使用时应替换或放宽判定入口，见[三档策略](#三档策略)。
- **以为 `before` 能放宽权限**。权限判定依据的是模型发出的原始调用；`before` 改写后的调用不再重新判定。因此 `ToolExecutionHook` 属于受信代码，不要用它把调用改写为权限更宽的工具。
- **同时配置 `permissionSettings` 与不一致的 `permissionPolicy`**。门禁按前者、目录过滤按后者，不一致会让模型看到的工具与实际可调用的工具不一致。
- **用追加的 `permissionHooks` 实现「放行」**。追加 Hook 在策略级判定之后运行，无法把 `ask`/`deny` 改为放行；需要替换判定逻辑时使用策略级 `permissionHook`。
- **让处理函数返回不带 `success` 的 `ToolResult`**。非挂起结果必须经 `ToolResult.ok` 或 `ToolResult.fail` 构造，否则回报阶段抛 `ToolExecutionError` 并使会话失败。
