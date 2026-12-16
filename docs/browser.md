# 浏览器工具

浏览器是可选能力，默认 `disabled`。启用后，SDK 在工具链中注册 18 个 `taiyiflow-in-chrome__*` 工具，让模型能够打开页面、读取内容、点击和输入、截图，并把结果交回对话。SDK 负责 Chromium 的启动或连接、网络访问限制、资源上限与权限审批；页面内容的理解仍由平台上的模型完成。

## 解决什么问题，何时不用

当任务需要的信息只在网页上（内部系统的查询页、需要交互才能到达的报表、需要截图判断的页面），模型可以通过这些工具自己完成浏览，而不必由调用方为每个站点编写抓取脚本。浏览器工具与其他工具走同一条链路：权限判定、Hook、并发与取消、REST 结果回报，因此审批、超时和审计对它们同样生效。

以下情况应保持禁用：

- 任务不需要访问网页。禁用时不会注册任何浏览器工具，也不会加载 `playwright-core`。
- 运行环境不能或不应运行 Chromium（受限的容器、没有出网能力的内网、系统权限被收紧的服务单元）。
- 目标站点需要由真人完成登录且流程无法由用户中途介入。SDK 不会代填账号、密码或验证码，只会识别登录页并提示模型等待用户。

数字员工的浏览器默认关闭，通过 `tools.browser.mode` 开启。

## 安装

```bash
npm install taiyiflow-sdk playwright-core
```

`playwright-core` 是 `taiyiflow-sdk` 的可选同伴依赖，核心包不依赖它；SDK 只在第一次需要浏览器上下文时动态加载，缺少它时工具调用返回「playwright-core is not installed」而不是在构造 `TaiyiAgent` 时报错。`headless` 模式还需要运行环境里有 Chromium 可执行文件：`playwright-core` 不自带浏览器，由调用方自行安装并在 `executablePath` 中指定，或放在 `playwright-core` 默认查找的位置。

`remote_cdp` 模式不需要本地 Chromium，但运行环境必须能访问远程浏览器端点。

## 两种运行模式

### headless：SDK 自己启动 Chromium

```ts
import { BrowserMode, type BrowserSettingsInit } from "taiyiflow-sdk/browser";
import { TaiyiAgent } from "taiyiflow-sdk";

const browser: BrowserSettingsInit = {
  mode: BrowserMode.HEADLESS,
  allowedHosts: ["example.com"],
};

const agent = new TaiyiAgent({
  baseUrl: process.env.TAIYIFLOW_BASE_URL,
  apiKey: process.env.TAIYIFLOW_API_KEY,
  flowId: process.env.TAIYIFLOW_FLOW_ID,
  browser,
});
```

- 浏览器在第一次调用浏览器工具时才启动，不是在创建 `TaiyiAgent` 时。
- 通过 `playwright-core` 以无头方式启动 Chromium，可指定 `executablePath` 与 `launchArguments`。
- 一个 `TaiyiAgent` 对应一个 `BrowserRuntime`（`agent.browserRuntime`），即最多一个本地浏览器进程；关闭 agent（`await agent.close()`）时关闭它。headless 模式下 SDK 只关闭自己启动的浏览器。
- 启动或连接失败后 30 秒内不会重试，期间的调用直接返回失败（「Browser connection backoff is active」），避免每个工具调用都触发一次启动开销。

`TaiyiAgent` 的 `browser` 选项接受 `BrowserSettingsInit` 对象或 `BrowserSettings` 实例，SDK 内部用 `BrowserSettings.of()` 校验并规范化；省略或 `mode: "disabled"` 等价于不启用。

### remote_cdp：连接外部浏览器

```ts
import { BrowserMode, type BrowserSettingsInit } from "taiyiflow-sdk/browser";

const browser: BrowserSettingsInit = {
  mode: BrowserMode.REMOTE_CDP,
  remoteEndpoint: process.env.TAIYIFLOW_CDP_ENDPOINT,
  remoteHeaders: { Authorization: process.env.TAIYIFLOW_CDP_AUTHORIZATION ?? "" },
};
```

- 通过 Chrome DevTools Protocol 连接远端 Chromium，连接超时等于 `actionTimeoutMs`。
- SDK 只创建并管理自己的 BrowserContext 和页面，不接管既有页签，也不关闭外部 Browser（`close()` 时只关闭上下文）。
- `remoteEndpoint` 只接受 HTTP(S)/WS(S) 地址，不允许 URL 中携带用户名密码。
- 端点与请求头的值不会出现在诊断输出中（`settings.redactedRemoteHost()` 只返回协议、主机与端口）；工具错误信息里出现这些值时会被替换为 `[redacted-endpoint]` / `[redacted-header]`。
- 数字员工 YAML 通过环境变量名称引用端点和 Authorization（`remote-endpoint-secret`、`remote-authorization-secret`），不直接保存值。

### Chromium 如何被启动与连接

两种模式的内部结构相同，差别只在浏览器的来源：

```mermaid
sequenceDiagram
    participant M as 平台模型
    participant S as SDK 工具链
    participant R as BrowserRuntime
    participant N as BrowserNetworkPolicy
    participant C as Chromium
    M->>S: 调用 taiyiflow-in-chrome__navigate
    S->>S: 权限判定（navigate 属于写操作）
    S->>R: 执行工具
    R->>C: 按需加载 playwright-core 并启动浏览器，为该会话创建 BrowserContext
    R->>N: validate 目标 URL
    N->>N: 主机白名单或 DNS 解析后的地址检查
    R->>C: page.goto，期间拦截每个请求并重复校验
    R->>N: 校验跳转后的最终地址
    R->>R: 登录页探测，命中则在结果末尾追加提示
    R-->>S: 工具结果
    S-->>M: 经 REST 回报结果
```

每个 flow + session 拥有独立的 BrowserContext、页签、控制台缓冲与元素引用状态，会话之间互不可见。同一个 agent 内的浏览器操作串行执行：一次只运行一个操作，其他会话的浏览器调用排队等待。会话结束或 `session.close()` 时关闭该会话的上下文，页签随之失效。

## 网络策略

导航只接受 `about:blank` 和不带用户信息（userinfo）的 HTTP(S) URL。默认阻断本地、私网、链路本地、组播、文档示例网段与未指定地址，可以通过 `allowedHosts` 与 `allowedCidrs` 收敛放行。`BrowserNetworkPolicy` 负责判定，`validate(url)` 返回规范化后的地址或抛出 `BrowserNavigationBlockedError`（错误信息不回显被拒绝的地址）。

判定过程：

1. 主机名经 IDNA 规范化并转小写后，命中 `allowedHosts` 即放行，不再做地址检查。
2. 否则解析主机名；解析失败或结果为空视为不可达并拒绝。
3. 解析出的**任一**地址不是公网地址且不在 `allowedCidrs` 内，整个导航被拒绝。CIDR 按地址版本分别匹配，非法的 CIDR 条目在构造 `BrowserSettings` 时抛出 `ConfigurationError`。

两点需要特别注意：

- **检查覆盖页面发出的所有请求。** SDK 在 BrowserContext 上注册了路由拦截，页面的子资源请求（脚本、接口、图片）都要经过同一策略，不通过的请求以 `blockedbyclient` 中止。因此页面依赖的内网接口、私有 CDN 需要显式加入允许列表，否则页面会加载残缺。
- **跳转后的地址同样校验。** 公网地址 302 到内网地址会被拒绝，防止通过重定向绕过检查。

DNS 解析结果可能与 Chromium 实际使用的地址不同（多址域名、浏览器侧 DNS over HTTPS），策略校验的是 SDK 进程解析到的地址集合；需要严格限制时优先使用 `allowedHosts` 精确白名单。

## 登录页探测

`navigate`、`tabs_create`、`click` 成功后，SDK 用 `isLoginGate(url, loginPathPatterns, ssoLoginUrl)` 对当前页面地址做一次只读判断，命中时在结果末尾追加 `LOGIN_GATE_HINT` 系统提示，引导模型调用 `request_user_action` 等待用户本人登录。探测只看地址，不读取页面内容，不改变页面、不自动挂起；探测自身出错时结果保持原样。

命中时结果由对象变为字符串：原结果的 JSON 序列化 + 空行 + 提示，例如 `{"clicked":true}\n\n[系统提示] 当前页面（<地址>）看起来是登录或授权页面…`。按 `result.tab_id` 等字段读取这三个工具结果的调用方需要先判断类型。

判定顺序：

1. 非 http/https 地址与 `about:blank` 不判。
2. 地址带 `ticket` 参数（SSO 登录回跳）不判。
3. 配置了 `loginPathPatterns` 时只按声明匹配（对「路径 + #片段」做包含判断），不再使用后两条规则。
4. 与 SSO 登录地址同源且归一化路径相同则判定命中。
5. 路径（不区分大小写）包含 `/login`、`/signin`、`/logout`。

`BrowserSettings` 的三个相关设置：

| 设置                 | 默认值 | 含义                                                                                                                                             |
| -------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `loginGateDetection` | `true` | 是否探测。关闭后三个工具始终返回原结果对象                                                                                                       |
| `loginPathPatterns`  | 空     | 声明的登录路径片段，例如 `["/auth/oauth"]`；声明后关闭第 4、5 条。适合目标系统登录页路径不在内置列表、或内置片段误报时使用                       |
| `ssoLoginUrl`        | 无     | SSO 登录地址；留空时读取一次平台 `/api/v1/config` 的 `ssoLoginUrl`（读取失败 30 秒内不重试，只用第 5 条）。相对值按平台 `baseUrl` 解析为绝对地址 |

数字员工对应 `tools.browser.login-gate-detection`、`login-path-patterns`、`sso-login-url`。注意 Worker 顶层的 `login-path-patterns` 用于 REST 登录重定向判定，与浏览器登录页探测是两个独立配置。

## BrowserSettings 配置项

```ts
import { BrowserMode, BrowserSettings } from "taiyiflow-sdk/browser";

const settings = new BrowserSettings({
  mode: BrowserMode.HEADLESS,
  actionTimeoutMs: 15_000,
  allowedHosts: ["example.com", "intranet.example.org"],
});
```

| 配置项                  | 默认值     | 取值范围                               | 说明                                                                    |
| ----------------------- | ---------- | -------------------------------------- | ----------------------------------------------------------------------- |
| `mode`                  | `disabled` | `disabled` / `headless` / `remote_cdp` | 运行模式；字符串大小写与 `-`/`_` 不敏感                                 |
| `executablePath`        | 无         | —                                      | headless 使用的 Chromium 可执行文件；未设置时使用调用方环境提供的浏览器 |
| `launchArguments`       | `[]`       | —                                      | headless 启动参数                                                       |
| `actionTimeoutMs`       | `15000`    | 1–120000                               | 单次浏览器操作的上限（毫秒），同时作为页面默认操作超时与 CDP 连接超时   |
| `maxPagesPerSession`    | `10`       | 1–50                                   | 单个会话可创建的页签数上限                                              |
| `maxReadTextCharacters` | `8000`     | 1–100000                               | `read_text` 与元素文本的字符上限                                        |
| `maxConsoleMessages`    | `200`      | 1–200                                  | 每个页签保留的控制台消息条数上限                                        |
| `maxScreenshotBytes`    | 10 MiB     | 1024 字节–20 MiB                       | 单张截图的大小上限                                                      |
| `executeJsEnabled`      | `false`    | —                                      | 是否允许 `execute_js`                                                   |
| `allowedHosts`          | 空         | —                                      | 精确主机白名单，保存时做 IDNA 规范化并转小写                            |
| `allowedCidrs`          | 空         | 合法的 IP 或 CIDR                      | 私网地址放行范围                                                        |
| `remoteEndpoint`        | 无         | HTTP(S)/WS(S)，不含 userinfo           | 仅 remote_cdp；其他模式下设置会报错                                     |
| `remoteHeaders`         | `{}`       | 名称与值不含换行                       | 仅 remote_cdp，连接 CDP 时附带的请求头                                  |
| `loginGateDetection`    | `true`     | —                                      | 是否进行登录页探测                                                      |
| `loginPathPatterns`     | `[]`       | —                                      | 声明的登录路径片段                                                      |
| `ssoLoginUrl`           | 无         | —                                      | SSO 登录地址，保存时去除首尾空白                                        |

越界取值在构造时抛出 `ConfigurationError`（「Browser resource limits are outside supported bounds」等）。数字员工中对应 `tools.browser.*`，时长按毫秒或 ISO-8601 时长（如 `PT15S`）书写。

## 工具一览

| 工具                                   | 作用                                                                             | 权限分类 |
| -------------------------------------- | -------------------------------------------------------------------------------- | -------- |
| `tabs_context`                         | 列出当前会话拥有的页签与活动页签，并返回 `browser_type`（恒为 `chromium`）与模式 | 只读     |
| `tabs_create`                          | 新建页签并导航到给定 URL（默认 `about:blank`）                                   | 写操作   |
| `navigate`                             | 把页签导航到允许的 HTTP(S) URL                                                   | 写操作   |
| `set_view_size`                        | 设置视口：`desktop`（1280×720）、`mobile`（375×812）或 `custom`（200–4096）      | 写操作   |
| `wait_for`                             | 等待元素、页面文本或网络空闲；`timeout_ms` 默认 15000 毫秒，钳制在 1–30000       | 写操作   |
| `click` / `hover` / `scroll`           | 点击、悬停、滚动（滚动量绝对值上限 100000）                                      | 写操作   |
| `type`                                 | 向元素输入文本                                                                   | 写操作   |
| `select_option`                        | 按 `value` 或 `label` 选择下拉选项                                               | 写操作   |
| `press_key`                            | 按键（最长 64 字符），支持 `alt` / `ctrl` / `shift` / `meta` 修饰键              | 写操作   |
| `get_element_info` / `get_element_ref` | 读取元素结构信息；生成与页面 DOM 版本绑定的元素引用                              | 写操作   |
| `read_text`                            | 读取页面或元素的文本，返回 `text` 与 `truncated`                                 | 只读     |
| `read_console`                         | 读取页签的控制台消息                                                             | 只读     |
| `screenshot`                           | 保存 PNG 截图到会话 workspace                                                    | 写操作   |
| `execute_js`                           | 在页面中执行 JavaScript，仅在 `executeJsEnabled` 为 `true` 时可用                | 写操作   |
| `set_browser_type`                     | 占位工具，固定返回不支持                                                         | 写操作   |

几个与实现细节相关的行为：

- **元素引用会过期。** `get_element_ref` 返回的 `element_ref_id` 绑定创建时的 DOM 版本；页面发生导航、`domcontentloaded` 或 DOM 变更后，引用失效，使用时返回「Element reference is stale or belongs to another tab/session」，需要重新获取。引用只在创建它的页签内有效。
- **操作超时或取消会使该会话的浏览器状态失效。** 下一次调用会重建 BrowserContext，之前的页签不再可用。这是为了避免在状态不明的页面上继续操作。已经交给驱动的操作无法被中止，SDK 只是不再等待它。
- **控制台消息有上限。** 每个页签最多保留 `maxConsoleMessages` 条，每条文本截断到 4000 字符；溢出时 `read_console` 的 `truncated` 为 `true`。单次 `read_console` 返回的文本总量不超过 64000 字符。
- **`execute_js` 的代码与返回值都受限。** 代码和序列化后的返回值各不超过 100000 字符。该开关独立于其他设置，因为它可以绕过网络策略在页面内发起请求。

### 截图

截图只能写入 workspace 的 `.snz1dp/browser/` 下，文件名为随机 UUID。`screenshot` 拒绝自定义 `path`：键存在且非空白时直接失败，空白 `path` 静默忽略。整页截图的像素总数上限为 16777216（约 16.8 兆像素），单张文件不超过 `maxScreenshotBytes`。截图需要会话 workspace，没有 workspace 时调用失败。

传入 `understand=true` 时，SDK 把截图交给媒体理解服务，并在结果中加入 `image_understanding` 字段；理解失败时不影响截图本身，错误写入 `image_understanding_error`。截图理解复用媒体理解服务，不占用浏览器 `actionTimeoutMs`。SDK 不提供浏览器下载与上传工具（上下文以 `acceptDownloads: false` 创建）。

## 参数兼容与固定行为

交互工具接受 Electron 风格参数别名，别名只在规范键**缺席**时生效（按键是否存在判断，与值无关），并全部声明在工具 schema 中：

| 工具            | 规范键           | 别名          | 语义                                                                          |
| --------------- | ---------------- | ------------- | ----------------------------------------------------------------------------- |
| `type`          | `clear`          | `append`      | `clear` 缺席时 `clear = !append`（`append` 默认 `false`）                     |
| `type`          | `submit`         | `press_enter` | `submit` 缺席时取 `press_enter`（默认 `false`）                               |
| `select_option` | `label`          | `text`        | `label` 键存在即优先（即使为空串，不回退 `text`）；`value`/`label` 必须二选一 |
| `read_text`     | `max_characters` | `max_chars`   | 钳制在 `[1, maxReadTextCharacters]`                                           |
| `screenshot`    | `input`          | `input_value` | 仅用于理解提示词                                                              |

`set_browser_type` 是注册的占位工具（必填 `os`/`browser`），固定返回失败：Node SDK 浏览器运行时仅支持 Chromium，不能切换浏览器类型或 UserAgent 预设，不应重试。保留它是为了让依赖该工具的技能或提示词得到明确的失败原因，而不是「工具不存在」。

完整示例见[示例程序](examples.md#浏览器-browser-ts)中的 `examples/browser.ts`。

## 权限与安全边界

浏览器工具属于 `browser` 工具类别，经过与其他工具相同的权限判定（见[钩子与权限审批](hooks.md#三档策略)）：

- **只读工具**只有 `tabs_context`、`read_text`、`read_console`，其余都按写操作处理；`get_element_info`、`get_element_ref` 与 `screenshot` 也是写操作。
- 默认的浏览器权限模式为 `ask`：在 `confirm` 总策略下，每个写操作都需要确认；在 `readonly` 总策略或 `browser` 类别为 `readonly` 时，写操作直接拒绝。
- 可以用细粒度规则按工具名指定 `allow` / `deny` / `ask`，规则优先于类别策略。
- `PermissionSettings.browserPermissionMode` 提供另外两种模式：`follow_a_plan`（仅当类别策略为 `confirm` 时询问）与 `skip_all_permission_checks`（跳过浏览器权限检查）。数字员工对应 `tools.browser.permission-mode`，未知值回落为 `ask`。跳过检查意味着模型可以不经确认访问任意允许的站点并执行页面操作，只建议在站点范围已被 `allowedHosts` 严格限定、且页面内容不可信程度可控的环境使用。

边界之外的事情需要调用方自行负责：

- **网络策略不是沙盒。** 它限制的是导航目标与页面请求的地址，不限制页面内容本身。`execute_js` 开启后，页面内脚本可以访问网络策略允许范围内的任何地址。
- **登录状态由用户完成。** 探测命中时 SDK 只追加提示，不会填表、不会等待，也不会替用户扫码；是否挂起取决于 `request_user_action` 是否启用以及平台是否支持挂起。
- **Chromium 的系统权限由部署环境决定。** 使用本机 Chromium 时，需要为运行账号提供必要的设备访问；在 systemd 下可能需要放宽设备与命名空间隔离项（见[部署](deployment.md#使用-systemd-运行)）。

## 常见误区

- **以为启用后模型就能访问任意网站。** 默认拒绝私网与本地地址；公网地址还要能被 SDK 进程解析。目标站点依赖的接口域名也要放行。
- **在 `disabled` 或 `headless` 模式下配置了 `remoteEndpoint`。** 远程 CDP 配置只在 `remote_cdp` 模式下有效，其他模式下设置会抛出 `ConfigurationError`。
- **把 `actionTimeoutMs` 当作页面加载超时单独调大。** 它同时是单次操作上限、页面默认操作超时与 CDP 连接超时；调大会延长所有失败场景的等待时间，上限 120 秒。
- **复用上一次的 `element_ref_id`。** 页面变化后引用失效，需要重新调用 `get_element_ref`。
- **按对象读取 `navigate`、`tabs_create`、`click` 的结果。** 命中登录页时结果是字符串，应先判断类型。
- **在容器里使用默认镜像跑浏览器。** 仓库的 Worker 镜像默认不包含 `playwright-core` 与 Chromium；需要浏览器时加 `--build-arg INSTALL_CHROMIUM=true` 重新构建（见[部署](deployment.md)），或自行扩展镜像，或使用 `remote_cdp`。
- **只安装 `playwright-core` 而没有浏览器二进制。** `playwright-core` 不下载浏览器，headless 模式需要另行准备 Chromium 并通过 `executablePath` 指定。

真实 Chromium、远程 CDP 服务与真实登录流程下的表现需要在目标环境验证，见[质量验证与验收](verification.md)。

## 相关文档

- [内置工具插件](plugins.md)：`request_user_action`
- [钩子与权限审批](hooks.md)：权限策略与细粒度规则
- [部署](deployment.md)：Worker 容器与 systemd 限制
- [数字员工](digital-worker.md)：`tools.browser.*` 配置
