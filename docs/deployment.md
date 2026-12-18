# 部署

本页面向要把 `taiyiflow-sdk` 投入运行环境的 Node.js 开发者：把 SDK 作为库嵌入已有服务，或把 `DigitalWorker` 作为常驻进程运行。仓库提供容器镜像定义、Worker 配置模板与 CLI；目标拓扑、网络策略与密钥管理由使用方在自己的基础设施上确定。

## 部署形态

SDK 有两种运行形态，它们共用同一套协议实现，区别只在于由谁负责进程生命周期：

| 形态             | 入口                                                                        | 适用场景                                                                        | 进程由谁管理                |
| ---------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | --------------------------- |
| 作为库嵌入       | `TaiyiAgent`、`AgentSession`                                                | 已有 Node.js 服务需要调用平台智能体（对话、工具、媒体理解），不需要接收平台派单 | 宿主应用                    |
| 独立 Worker 进程 | `taiyiflow-worker` 命令，或在自己的入口里调用 `runWorker` / `DigitalWorker` | 数字员工：常驻在线，接收平台派单、定时任务、通知与子任务                        | systemd、容器编排或应用自身 |

Worker 进程可以裸跑（systemd 管理一个 `node` 进程），也可以运行在容器中（仓库的 `Dockerfile`）或 Kubernetes 上。几种方式运行的是同一份 CLI，读取同一份 `worker.yml`，差别只在挂载、权限和停止宽限的配置方式。

下图是一个典型的 Worker 部署拓扑。Worker 主动向平台发起出站连接，平台不主动连入 Worker：

```mermaid
flowchart LR
    subgraph client["使用方内网"]
        envfile["环境变量：密钥所在"]
        yml["worker.yml：非敏感配置"]
        ext["/extensions：身份与任务适配器（.mjs，只读）"]
        ws["workspace / state 目录"]
        worker["taiyiflow-worker 进程（单实例）"]
        probe["探针 / 监控：GET /health"]
    end
    envfile -.-> worker
    yml -.-> worker
    ext -.-> worker
    worker --- ws
    probe -->|"127.0.0.1:8081"| worker
    worker -->|"HTTPS REST /api/v1/*"| platform["TaiyiFlow 平台或网关"]
    worker -->|"WSS 协同通道"| platform
    platform -->|"任务派发、通知、恢复指令"| worker
```

## 进程生命周期

`taiyiflow-worker` 从启动到退出的顺序是固定的，理解它有助于配置探针、停止宽限与告警：

1. 解析命令行：`--config <路径>`，省略时取环境变量 `TAIYIFLOW_WORKER_CONFIG`，再默认为当前目录的 `worker.yml`。参数不合法时向 stderr 输出用法并以退出码 `2` 结束。
2. 按环境变量 `LOG_LEVEL`（默认 `INFO`）创建 JSON 日志并输出到 stdout；取值非法以退出码 `2` 结束。
3. 读取并校验 YAML 配置。时长、并发、Outbox 上限等不合法时直接拒绝启动，不会回落到默认值。
4. 用 `import()` 加载 `extensions` 中引用的模块；模块不存在、缺少导出或缺少必需方法都以退出码 `2` 结束。
5. 构造 Worker：此时才从**进程环境变量**解析 `auth.token-secret` 等引用的密钥。密钥缺失或为空以退出码 `2` 结束。
6. 若 `health_check.port` 不为 `0`，先启动健康检查端点，再继续启动。
7. 执行启动序列：认证 → 身份登记与校验 → 建立协同连接 → 等待平台 `connection.ready`。该序列整体受 `execution.connect-timeout`（默认 15 秒）约束，超时以退出码 `2` 结束。
8. 进入在线状态：接收派单、执行任务、回报状态；平台断连时按内置策略重连并对账。
9. 收到 `SIGTERM` / `SIGINT`，或被平台踢出下线时，进入关闭序列（见[信号处理与优雅停机](#信号处理与优雅停机)）。

退出码约定：

| 退出码 | 含义                                                                                                          |
| ------ | ------------------------------------------------------------------------------------------------------------- |
| `0`    | 正常退出：收到停止信号（含启动阶段收到信号），或被平台踢出后本地关闭                                          |
| `2`    | 启动失败：命令行或 `LOG_LEVEL` 非法、配置非法、扩展加载失败、密钥缺失、平台在连接超时内未就绪、网络或系统错误 |
| `1`    | 未归类的异常向上抛出。出现即表示缺陷，应保留日志并反馈                                                        |

systemd 样例使用 `Restart=on-failure`，因此退出码 `2` 会在 `RestartSec` 后重启，而退出码 `0` 不会。

## 运行环境与网络要求

- Node.js 22 或更高版本，仅支持 ESM。运行时依赖只有 `ws`、`zod`、`yaml` 与 `adm-zip`。
- `playwright-core`（浏览器工具）与 `@opentelemetry/api`（OpenTelemetry）是可选同伴依赖，需要对应能力时自行安装，核心包不依赖它们。
- Worker 只需要**出站**访问，不需要任何入站端口（健康检查端口只建议对编排层开放）。需要可达的目标：

| 目标                                                               | 用途                                                                                                                                            |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `base-url` 下的 `/api/v1/*`                                        | REST：认证、`/api/v1/config`、任务与检查点查询、工具结果回填、文件上传                                                                          |
| `base-url` 下的协同 WebSocket（`/api/v1/agents/client/websocket`） | 任务派发、状态回报、通知、恢复指令；连接需保持长连接                                                                                            |
| `auth-base-url`（可选）                                            | persistentToken 的 SSO 盐值、交换与 401 换牌；须写到 `/xeai`（如 `https://gateway.example.com/xeai`），未配置时使用 `base-url` 源站下的 `/xeai` |
| 允许访问的公网地址                                                 | 仅当启用浏览器工具时，Chromium 的导航与页面子资源请求                                                                                           |

工具结果只通过 `base-url` 回报，没有单独的服务通道地址；配置 `service-base-url` 会直接报错。

经网关接入平台时的鉴权约定见[经网关接入平台](#经网关接入平台)。

## 配置参考

`worker.yml` 的键使用 kebab-case（写成 snake_case 也可以）。时长类字段接受两种写法：纯数字按**毫秒**解释，字符串必须是 ISO-8601 时长（如 `PT30S`、`PT20M`、`PT1H`）。下面的默认值来自 `WorkerConfig` 的解析逻辑：

| 键                                                                           | 默认值                                 | 说明                                                                                                                              |
| ---------------------------------------------------------------------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `base-url`                                                                   | 必填                                   | 平台地址                                                                                                                          |
| `workspace`                                                                  | 必填                                   | 会话工作区根目录；文件、Shell、截图与技能都在其下                                                                                 |
| `state-dir`                                                                  | 无                                     | Outbox 落盘目录；不配置时 Outbox 仅在内存中，进程重启即丢失待补传记录。应位于 workspace 之外                                      |
| `auth-base-url`                                                              | 空                                     | 见上节                                                                                                                            |
| `login-path-patterns`                                                        | `/login`                               | REST 登录重定向判定使用的登录路径片段；声明后替换内置值                                                                           |
| `collaboration-client-type`                                                  | 按认证形态推导                         | 协同握手类型：`text` / `agentbot` / `assistant`。带接入凭证时为 `assistant`，persistentToken 为 `text`，其余为 `agentbot`         |
| `client-id` / `device-id`                                                    | 自动生成                               | 终端标识；留空时 `client-id` 取随机 UUID，`device-id` 取认证的设备标识                                                            |
| `recovery-policy`                                                            | `auto`                                 | 任务会话断连后的恢复策略                                                                                                          |
| `permission-policy`                                                          | `confirm`                              | 工具权限总策略                                                                                                                    |
| `permission.rules` / `write-confirmation` / `categories`                     | 空                                     | 权限规则、写操作确认方式与分类策略，传给会话的权限门控                                                                            |
| `approval.channel`                                                           | `platform`                             | 审批通道：平台审批为默认；`local` 需要自行提供 `extensions.approval-handler` 与 `approval-audit`，缺少适配器时写工具失败关闭      |
| `auth.type`                                                                  | 必填                                   | `api_key` / `jwt` / `persistent_token` / `sso_ticket` / `rs256_private_key`                                                       |
| `auth.token-secret`                                                          | 空                                     | **环境变量名**，其值才是令牌；YAML 不保存令牌本身。`persistent_token`、`sso_ticket` 之外的形式必填                                |
| `auth.device-id`                                                             | 空                                     | persistentToken 的设备标识；留空时取顶层的 `device-id`（`sso_ticket` 仍为空时由 SDK 生成）                                        |
| `auth.credential-file` / `auth.key-file`                                     | 无                                     | `persistent_token`、`sso_ticket` 必填：加密凭证文件与密钥文件，应位于 workspace 与 state 之外                                     |
| `auth.principal-credential-secret`                                           | 空                                     | 可选的接入凭证环境变量名（`tyac-` 开头的主体凭证）                                                                                |
| `auth.private-key-secret`                                                    | 空                                     | `rs256_private_key` 必填：RSA 私钥（PKCS#8 或 PKCS#1 PEM）的环境变量名；Worker 用它自签 5 分钟有效的 RS256 网关令牌，过期自动重签 |
| `identity.worker-id`                                                         | 空                                     | 为空时需要 `extensions.worker-registrar` 向平台登记并取得身份                                                                     |
| `identity.display-name`                                                      | 空                                     | 平台展示名；没有固定 `worker-id` 时必填                                                                                           |
| `identity.role`                                                              | `collaboration_worker`                 | 角色                                                                                                                              |
| `identity.abilities`                                                         | 空                                     | 能力声明；只声明已实现的能力                                                                                                      |
| `identity.device-name`                                                       | 主机名截断到 64 字符                   | 协同握手显示的设备名                                                                                                              |
| `identity.principal-id`                                                      | 按认证形态                             | 会话归属主体；留空时使用平台在 `connection.ready` 宣告的主体                                                                      |
| `execution.concurrency`                                                      | `3`                                    | 同时执行的任务数；之外还有固定 128 的排队容量，排满后新派单被拒收                                                                 |
| `execution.connect-timeout`                                                  | `15` 秒                                | 启动阶段等待协同连接就绪的上限                                                                                                    |
| `execution.drain-timeout`                                                    | `30` 秒                                | 停止时等待在途任务本地收尾的上限                                                                                                  |
| `execution.request-timeout`                                                  | `30` 秒                                | REST 请求超时                                                                                                                     |
| `execution.stream-idle-timeout`                                              | `1200` 秒                              | 对话流允许的最长空闲时间；`0` 表示不限制                                                                                          |
| `execution.tool-execution-timeout`                                           | 无                                     | 单个工具调用的统一超时；不配置则由各工具自身决定                                                                                  |
| `outbox.max-entries` / `max-entry-bytes` / `max-total-bytes` / `max-retries` | `1000` / `1048576` / `16777216` / `32` | Outbox 容量与重试上限                                                                                                             |
| `request.*`                                                                  | 见 `deploy/worker.yml`                 | 任务会话首帧的默认请求字段（模型、推理、知识库、`default-flow-id` 等）                                                            |
| `tools.*`                                                                    | 全部关闭                               | 内置工具、媒体、技能、浏览器、子任务与 `request_user_action` 的开关与限额                                                         |
| `health_check.port` / `host`                                                 | `0` / `127.0.0.1`                      | 端口为 `0` 时不启动健康检查端点                                                                                                   |
| `extensions.*`                                                               | `identity-validator` 必填，其余为空    | 适配器的 ESM 模块引用，格式 `路径#导出名`，省略 `#` 时取默认导出                                                                  |

要点：

- 密钥通过**环境变量名**间接引用。`token-secret: TAIYIFLOW_API_KEY` 表示启动时读取名为 `TAIYIFLOW_API_KEY` 的环境变量，缺失或为空会以退出码 `2` 结束。
- 数值有下界校验：并发、超时、Outbox 上限必须为正；非法值不会回落到默认值，而是直接拒绝启动。
- 不支持的键会直接报错而不是被忽略：`service-base-url`、`request.instruction-directories`、`request.client-type`，以及 `tools.skills.sync-mode` 的非 `DISABLED` 取值。
- 扩展的加载方式与 ESM 一致：`extensions.task-handler: /extensions/worker-extensions.mjs#EchoHandler` 表示 `import("/extensions/worker-extensions.mjs")` 后取 `EchoHandler` 导出。导出是类时无参实例化，是对象时直接使用；相对路径相对于进程工作目录解析。`extensions.hooks` 中的每一项都必须提供 `onReady` 方法，其余回调可选。
- 保持各项有界。把并发、队列、Outbox 或超时改成无界或极大的值，会把平台限流与本地资源问题推迟成进程级故障。

`tools.*` 的主要子键：

| 键                                                        | 默认值                | 说明                                                                                           |
| --------------------------------------------------------- | --------------------- | ---------------------------------------------------------------------------------------------- |
| `tools.builtin-tools`                                     | `false`               | 注册 File、Search、Shell 等内置工具                                                            |
| `tools.allowed-shell-commands`                            | 空                    | Shell 命令白名单（绝对路径）；为空时任何命令都不会执行                                         |
| `tools.shell.command-timeout`                             | `30` 秒               | 单条 Shell 命令的超时                                                                          |
| `tools.media`                                             | `false`               | 媒体理解工具                                                                                   |
| `tools.request-user-action.enabled`                       | `false`               | 注册 `request_user_action`；实际能否挂起取决于平台功能开关                                     |
| `tools.skills.*`                                          | 关闭                  | `enabled: true` 时为每个 Worker 会话供应客户端技能；目录只读，其余子键见 `deploy/worker.yml`   |
| `tools.subtask.max-tasks` / `max-parallelism` / `timeout` | `16` / `4` / `1` 小时 | `run_subtask` 的限额；平台配额为 0 时不注册该工具                                              |
| `tools.browser.mode`                                      | `disabled`            | `headless` 启动本地 Chromium，`remote_cdp` 连接已有的 Chromium；其余子键见 `deploy/worker.yml` |

## 容器镜像

`Dockerfile` 是三阶段构建：

1. **构建阶段**：在 `node:22-bookworm-slim` 中执行 `npm ci` 与 `npm run build`，把 `src/` 编译为 `dist/`。
2. **依赖阶段**：执行 `npm ci --omit=dev`，只保留运行时依赖。
3. **运行阶段**：新的 `node:22-bookworm-slim`，创建系统用户 `taiyiflow`（uid/gid 10001，无登录 shell），复制 `dist/`、`node_modules/` 与 `package.json`，把 `deploy/worker.yml` 模板放到 `/config/worker.yml`，把 `deploy/worker-extensions.mjs` 放到 `/extensions/`，`STOPSIGNAL` 为 `SIGTERM`，入口为 `node dist/worker/cli.js`。

`.dockerignore` 是白名单：只有 `package.json`、`package-lock.json`、两个 tsconfig、`src/`、`deploy/worker.yml` 与 `deploy/worker-extensions.mjs` 进入构建上下文，其余文件都不会被发送到守护进程。

运行时约定：

| 项                        | 值                                                      | 说明                                                                                      |
| ------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 用户                      | `taiyiflow`（10001）                                    | 非 root；`/var/lib/taiyiflow` 与 `/var/lib/taiyiflow-credentials`（加密凭证目录）归它所有 |
| `NODE_ENV`                | `production`                                            |                                                                                           |
| `TAIYIFLOW_WORKER_CONFIG` | `/config/worker.yml`                                    | 把实际配置以只读方式挂载到该路径；也可以用 `--config` 覆盖                                |
| 卷                        | `/var/lib/taiyiflow/worker`、`/var/lib/taiyiflow/state` | workspace 与 Outbox 状态                                                                  |
| 端口                      | `8081`                                                  | 仅当 `health_check.port: 8081` 时监听                                                     |

镜像构建默认使用国内镜像源，可按网络环境用 `--build-arg` 覆盖：

| 参数                       | 默认值                                               | 用途                                                                                                              |
| -------------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `BASE_IMAGE`               | `docker.m.daocloud.io/library/node:22-bookworm-slim` | 基础镜像；境外可改为 `node:22-bookworm-slim`                                                                      |
| `NPM_REGISTRY`             | `https://registry.npmmirror.com/`                    | npm 安装依赖的仓库；境外可改为 `https://registry.npmjs.org/`                                                      |
| `PIP_INDEX_URL`            | `https://pypi.tuna.tsinghua.edu.cn/simple`           | pip 安装 `uv` 的包索引；境外可改为 `https://pypi.org/simple`                                                      |
| `APT_MIRROR`               | `mirrors.tuna.tsinghua.edu.cn`                       | apt 换源用的主机名；境外可改为 `deb.debian.org`                                                                   |
| `INSTALL_CHROMIUM`         | `true`                                               | 设为 `false` 时不安装 `playwright-core` 与 Chromium（见下文）                                                     |
| `PLAYWRIGHT_DOWNLOAD_HOST` | `https://cdn.playwright.dev`                         | Chromium 下载源，走官方 CDN：`cdn.npmmirror.com` 上缺少该版本无头模式需要的 `chromium-headless-shell`，不要改成它 |

镜像默认自带与桌面端一致的常用工具：`git`、`node` 22、`python` 3、`rg`、`uv`（含 `uvx`），后台助理在容器里可以直接使用。默认构建参数 `INSTALL_CHROMIUM=true`，镜像同时自带 `playwright-core` 与 Chromium（与 Java、Python SDK 一致），`tools.browser.mode: headless` 开箱可用。

不需要浏览器时，构建时显式去掉以缩小镜像：

```bash
docker build --build-arg INSTALL_CHROMIUM=false -t taiyiflow-worker:slim .
```

默认构建会安装 `playwright-core` 和它配套的 Chromium，版本与 Java SDK 的 Playwright 1.49.0 匹配。浏览器固定安装在 `PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers`，运行期不会联网下载。也可以自行扩展镜像安装 `playwright-core` 与 Chromium 运行依赖，或使用 `remote_cdp` 模式连接外部浏览器（见[浏览器工具](browser.md)）。

## 健康检查

健康检查端点默认关闭，由 `health_check` 段启用：

```yaml
health_check:
  port: 8081 # 0 为禁用（默认）
  host: 127.0.0.1 # 默认仅监听本机回环地址
```

端点由 `HealthServer` 提供，只响应 `GET /health`（含 `/health/`），其他路径或方法返回 404；请求头超过 8 KiB 由 Node 的 HTTP 解析器以 431 拒绝，10 秒内未发完的请求会被断开。

- 进程存活期间始终返回 200，平台不可达时为 `degraded`。它只表示进程存活，不表示可以接任务；就绪状态以 `connected` 为 `true` 和平台 presence 为准。
- 响应为 JSON，不含令牌与凭证：

| 字段                | 说明                                                               |
| ------------------- | ------------------------------------------------------------------ |
| `status`            | `ok`（协同连接在线）、`degraded`（未连接）、`stopping`（正在关闭） |
| `state`             | Worker 状态机状态：`online`、`busy`、`paused`、`offline`           |
| `connected`         | 协同连接是否在线                                                   |
| `active_tasks`      | 已受理的任务数，含仍在等待执行槽位的任务                           |
| `outbox_pending`    | 待补传的 Outbox 记录数                                             |
| `last_heartbeat_at` | 最近一次建连成功或收到协同数据的 UTC 时间；从未连上时为 `null`     |

在自己的进程里运行 `DigitalWorker` 时，可以用 `worker.healthStatus()` 作为状态来源单独启动 `HealthServer`，见[可观测性](observability.md#健康检查)。

容器内默认的 `127.0.0.1` 无法经端口映射访问，需改为 `host: 0.0.0.0` 并只在编排层限制暴露范围（`deploy/worker.yml` 已这样设置）。

## 信号处理与优雅停机

`taiyiflow-worker` 为 `SIGTERM` 与 `SIGINT` 注册处理函数。收到信号后不再接收新任务，并按下面的顺序关闭：

```mermaid
sequenceDiagram
    participant P as 平台
    participant W as Worker 进程
    participant T as 在途任务
    Note over W: 收到 SIGTERM，停止接单
    W->>W: detachAll：本地脱离在途任务
    W->>T: 中断本地会话执行（不向平台发起取消）
    Note over W,T: 冻结中的运行保持服务端冻结状态
    W->>W: 等待在途任务收尾，上限 drain-timeout
    alt 超时
        W->>W: 触发 onError("drain", RequestTimeoutError)
        W->>W: 中止剩余任务（最多再等 5 秒）
    end
    W->>P: 关闭协同连接
    W->>W: 释放会话、Outbox、REST 客户端与认证资源
    Note over W: 调用 onStop，退出码 0
```

关于这条链路，需要明确三点：

1. **停机不取消平台任务，也不回报终态。** 停止或重启单实例时，SDK 只做本地脱离：在途任务在平台侧保持 `running`（冻结中的保持冻结），重启后由对账与恢复机制重新接管。只有用户或平台发起的取消才会走取消通道并回报 `cancelled`。因此「先停再起」不会把进行中的任务判成失败。
2. **drain 只等待本地收尾。** `execution.drain-timeout` 是等待在途任务退出、刷新 Outbox 的时间，不是任务继续执行的时间。超时会触发 `drain` 阶段的错误事件，随后剩余任务被本地中止；平台任务状态不受影响。
3. **宽限期要留足。** 容器 `stop_grace_period` 与 systemd `TimeoutStopSec` 应大于 `execution.drain-timeout` 加上关闭连接与刷新 Outbox 的时间。drain 为默认 30 秒时建议取 45 到 60 秒；调大 `drain-timeout` 时必须同步调大这两项，否则进程会被强杀，未及落盘的 Outbox 记录只能依赖平台对账。

启动阶段收到停止信号会取消连接等待并正常退出（退出码 0）；平台在 `execution.connect-timeout` 内不可达时以退出码 2 结束。

## 单实例约束

同一个 `workerId` 只能运行一个实例。原因有三：

- **平台按 workerId 维持一条协同连接。** 第二个实例以相同身份建连时，平台会向旧连接发送踢出指令，旧实例随即本地关闭并退出。两个实例会互相踢出，连接反复中断。
- **本地状态没有跨进程协调。** 会话句柄、后台进程注册表、工具检查点与 Outbox 都保存在进程内或该实例的 state 目录中，SDK 不提供选主、fencing 或分布式锁，两个实例同时写同一目录会互相破坏。
- **任务按 flow + session 串行。** 两个实例同时认领同一会话的任务会产生执行竞争与重复副作用。

部署层必须保证单实例：systemd 每个实例名一个单元；Kubernetes 使用 `replicas: 1` 且 `strategy.type: Recreate`，或每个 workerId 一个单副本 StatefulSet；滚动更新策略会短暂出现两个实例。需要扩容时新增 workerId，而不是给同一个 workerId 加副本。

## 使用 systemd 运行

仓库不提供 systemd 单元文件。为 Worker 建立专用用户与目录，全局安装包后，为每个实例准备一份 YAML 与一个密钥文件即可：

```bash
sudo useradd --system --home-dir /var/lib/taiyiflow-worker --shell /usr/sbin/nologin taiyiflow
sudo mkdir -p /opt/taiyiflow-worker /var/lib/taiyiflow-worker /var/lib/taiyiflow-worker-state /etc/taiyiflow-worker
sudo npm install -g taiyiflow-sdk
# /etc/taiyiflow-worker/<实例>.yml 为非敏感配置；<实例>.env 由密钥系统生成，属主 taiyiflow，权限 0600
```

单元文件的关键设置：

| 设置                                                               | 作用                                                              |
| ------------------------------------------------------------------ | ----------------------------------------------------------------- |
| `Environment=TAIYIFLOW_WORKER_CONFIG=/etc/taiyiflow-worker/%i.yml` | 每个实例一份配置                                                  |
| `EnvironmentFile=/etc/taiyiflow-worker/%i.env`                     | 密钥以环境变量注入，不出现在单元文件中                            |
| `ExecStart=/usr/bin/env taiyiflow-worker`                          | 使用全局安装的 CLI；`--config` 可省略                             |
| `TimeoutStopSec=45`、`KillSignal=SIGTERM`、`KillMode=mixed`        | 停止宽限大于默认 drain（30 秒）；先发 SIGTERM，超时后再发 SIGKILL |
| `Restart=on-failure`、`RestartSec=5`                               | 异常退出后重启；正常退出不重启                                    |
| `ProtectSystem=strict`、`ReadWritePaths=...`                       | 根文件系统只读，仅列出的目录可写                                  |

使用 Shell、MCP 工作目录或技能目录时，需要把相应目录加入 `ReadWritePaths`；使用本机 Chromium 时还需要放宽设备与命名空间隔离项。

## 在 Kubernetes 上运行

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: taiyiflow-worker-1
spec:
  replicas: 1 # 同一 workerId 只允许一个 Pod
  strategy:
    type: Recreate # 先停旧 Pod 再起新 Pod，避免短暂双实例
  selector:
    matchLabels: { app: taiyiflow-worker-1 }
  template:
    metadata:
      labels: { app: taiyiflow-worker-1 }
    spec:
      terminationGracePeriodSeconds: 60 # 大于 drain-timeout（30 秒）加收尾时间
      containers:
        - name: worker
          image: your-registry/taiyiflow-worker:0.1.0
          ports:
            - containerPort: 8081
          livenessProbe: # 存活只看 HTTP 200
            httpGet: { path: /health, port: 8081 }
            periodSeconds: 30
            failureThreshold: 3
          readinessProbe: # 就绪必须读响应体的 connected 字段
            exec:
              command:
                - node
                - -e
                - |
                  fetch("http://127.0.0.1:8081/health")
                    .then((response) => response.json())
                    .then((body) => process.exit(body.connected ? 0 : 1))
                    .catch(() => process.exit(1));
            periodSeconds: 15
            failureThreshold: 4
          envFrom:
            - secretRef: { name: taiyiflow-worker-secrets }
          volumeMounts:
            - { name: config, mountPath: /config/worker.yml, subPath: worker.yml, readOnly: true }
            - { name: extensions, mountPath: /extensions, readOnly: true }
            - { name: workspace, mountPath: /var/lib/taiyiflow/worker }
            - { name: state, mountPath: /var/lib/taiyiflow/state }
      volumes:
        - { name: config, configMap: { name: taiyiflow-worker-config } }
        - { name: extensions, configMap: { name: taiyiflow-worker-extensions } }
        - { name: workspace, emptyDir: {} }
        - { name: state, emptyDir: {} }
```

配置时的取舍：

- **探针语义**：`/health` 返回 200 只表示进程存活。存活探针看 HTTP 200 即可；就绪探针必须检查响应体 `connected` 字段，否则平台断连期间流量调度会误判就绪。
- **`health_check.host` 需为 `0.0.0.0`**：容器内回环地址无法被 kubelet 探测。暴露范围由 NetworkPolicy/Service 限制。
- **state 用 `emptyDir` 是可接受的**：Pod 重建即丢失 Outbox 与会话目录归属记录（`session-owners.json`），但平台是任务与结果的权威，重启后靠对账恢复；丢失归属记录只影响目录位置，恢复的会话退回一会话一目录。若希望减少重启后的补传窗口，可为 state 使用持久卷，但同一 workerId 的卷不可被两个 Pod 同时挂载。
- **目录分离**：workspace、state、加密凭证分别挂载；凭证 Secret 只读挂载到 workspace 外路径。

## 完整部署示例

下面是一份面向生产环境的 `worker.yml`，以仓库的 `deploy/worker.yml` 为基础，只保留了需要按环境决定的部分：

```yaml
base-url: https://gateway.example.com # 平台或网关地址；Worker 只需出站访问
workspace: /var/lib/taiyiflow/worker # 会话工作区，独立卷
state-dir: /var/lib/taiyiflow/state # Outbox 落盘；独立于 workspace
client-id: node-worker-1 # 固定终端标识，便于在平台侧识别

identity:
  worker-id: node-worker-1 # 固定 workerId，部署层保证单实例
  display-name: Node Digital Worker
  role: collaboration_worker
  abilities: [] # 只声明已实现的能力

auth:
  type: api_key
  token-secret: TAIYIFLOW_API_KEY # 环境变量名，令牌由密钥系统注入

recovery-policy: auto # 任务会话断连后按内置策略恢复
permission-policy: confirm # 写操作需要确认
approval:
  channel: platform # 审批走平台通道，形成平台审计

execution:
  concurrency: 3 # 与平台配额和机器资源匹配
  connect-timeout: PT15S
  drain-timeout: PT30S # 必须小于容器 stop_grace_period 与 systemd TimeoutStopSec
  request-timeout: PT30S
  stream-idle-timeout: PT20M

outbox:
  max-entries: 1000 # 保持有界；积压说明回报链路异常，应告警而非扩容
  max-entry-bytes: 1048576
  max-total-bytes: 16777216
  max-retries: 32

health_check:
  port: 8081 # 容器内监听所有接口，暴露范围交给编排层
  host: 0.0.0.0

extensions:
  identity-validator: /extensions/worker-extensions.mjs#identityValidator # 必填
  # task-handler: /extensions/worker-extensions.mjs#EchoHandler # 可选：自定义任务处理
  hooks: []
```

这样配置的理由：

- **非敏感配置进 YAML，敏感值只以环境变量名出现。** YAML 可以进镜像或 ConfigMap，Secret 才承载令牌。
- **workspace 与 state 分目录。** workspace 会被模型写的文件填充，state 只保存有界的瞬态记录和一份会话目录归属记录（`session-owners.json`，大小随执行过的会话数增长）；分开挂载便于分别设置配额与清理策略。文件 Outbox 的每次写入都会落盘并 fsync，在 fsync 较慢的文件系统上单次写入可能达到数毫秒；对延迟敏感且能接受重启后丢失待补传结果的场景，可以不配置 `state-dir`，让 Outbox 只保存在内存中。
- **drain 取默认 30 秒。** 停机只等待本地收尾，不等待任务完成，通常不需要更长的 drain；调大它只会延长滚动更新的停机时间。
- **健康检查监听 `0.0.0.0`。** 这是容器与 Kubernetes 环境下探针可达的前提；裸机 systemd 部署保留 `127.0.0.1`。
- **`identity-validator` 必填。** 身份校验适配器由使用方实现，用于把平台登记的身份与本地身份治理对接。镜像自带的 `deploy/worker-extensions.mjs` 只接受与环境变量 `TAIYIFLOW_WORKER_ID` 一致的 `workerId`，生产环境应替换为自己的实现，见[数字员工](digital-worker.md)。

本地验证镜像与停止流程：

```bash
docker build -t taiyiflow-worker:local .
docker run --rm \
  --env-file worker.env \
  --mount type=bind,source="$PWD/worker.yml,target=/config/worker.yml,readonly \
  --mount type=volume,source=taiyiflow-state,target=/var/lib/taiyiflow/state \
  taiyiflow-worker:local
# 另一个终端发送 SIGTERM；进程应在 drain-timeout 内退出，退出码为 0
docker stop -t 45 <容器 ID>
```

`worker.env` 由密钥系统生成并设置严格的文件权限，至少包含 `TAIYIFLOW_API_KEY`，使用自带身份校验器时还要包含 `TAIYIFLOW_WORKER_ID`；不要把它提交到仓库。

## 日志收集与监控告警

### 日志收集

`taiyiflow-worker` 把日志以每行一个 JSON 对象输出到 stdout，级别由环境变量 `LOG_LEVEL` 控制，默认 `INFO`。作为库嵌入时 SDK 不输出任何日志，由调用方通过 `logger` 选项接入（见[可观测性](observability.md#日志)）。

| 字段                                                  | 说明                                               |
| ----------------------------------------------------- | -------------------------------------------------- |
| `timestamp`                                           | UTC ISO 8601 时间（毫秒）                          |
| `level`                                               | `DEBUG`、`INFO`、`WARNING`、`ERROR`                |
| `message`                                             | 已脱敏的日志文本                                   |
| `exception`                                           | 仅在上下文带异常时出现，已脱敏                     |
| `session_id` / `run_id` / `tool_name` / `duration_ms` | 仅在日志调用显式提供时出现；其他上下文字段不会输出 |

容器与 systemd 环境无需额外配置：

- **Kubernetes**：由节点日志代理（Fluent Bit / Vector 等）按 JSON 解析 `timestamp`、`level`、`message`；`exception` 字段保留为独立字段便于检索。
- **systemd**：journald 直接收录，`journalctl -u <单元名> -o cat` 输出原始 JSON 行。
- 作为库嵌入时，把注入的 `Logger` 接到自己的日志管线。

脱敏在 SDK 侧完成，但只覆盖已知模式；业务扩展与 Hook 不得把令牌写入日志，收集侧无需也不应尝试「还原」脱敏字段。

### 监控指标与告警建议

SDK 提供可选的 OpenTelemetry 适配器（子路径 `taiyiflow-sdk/otel`），导出 `chat_duration`、`tool_duration`、`ws_reconnect_count`、`outbox_depth` 四个指标与五类 span，需通过构造选项 `telemetry` 显式注入，详见[可观测性](observability.md#opentelemetry)。未启用时可先基于健康检查与日志建立基线监控：

| 信号           | 来源                                                     | 告警建议                                            |
| -------------- | -------------------------------------------------------- | --------------------------------------------------- |
| 协同连接断开   | `/health` 的 `connected=false` 持续                      | 超过重连窗口（如 5 分钟）告警                       |
| 在途任务堆积   | `/health` 的 `active_tasks` 逼近 `execution.concurrency` | 持续打满且平台派单积压时扩容 workerId（不是加副本） |
| Outbox 积压    | `/health` 的 `outbox_pending` 持续增长                   | 说明回报链路长期不可用，优先修连接                  |
| 心跳陈旧       | `/health` 的 `last_heartbeat_at`                         | 与当前时间差超过静默检测窗口时告警                  |
| 终态回报不确定 | `task` 事件的 `state=report_unknown`                     | 出现即告警，人工对账，禁止自动重跑                  |
| 授权拒绝       | `license` 阶段的错误事件                                 | 出现即通知运维，SDK 不会自动重试                    |
| drain 超时     | `drain` 阶段的错误事件                                   | 出现即检查停止宽限配置                              |

通过 YAML 运行时，把告警逻辑写成 `WorkerHook` 并在 `extensions.hooks` 中引用；嵌入应用可以直接把 Hook 传给 `DigitalWorker` 的 `workerHooks` 选项。除 `onReady`、`onTaskStart`、`onTaskFinish`、`onTaskWaiting`、`onError`、`onStop` 等回调外，统一观察点 `onEvent(WorkerEvent)` 覆盖四类事件（`WorkerEventKind`）。`onTaskWaiting(taskId, waitingCallIds)` 在默认任务路由的会话进入工具挂起冻结时本地单次通知（任务保持 `running`，见[数字员工](digital-worker.md)）：

| kind         | action                                                             | detail 关键字段                                                                             |
| ------------ | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `connection` | `connected` / `disconnected` / `kicked` / `refused`                | `reason`（kicked）、`error` + 脱敏 `message`（refused）                                     |
| `task`       | `started` / `finished`                                             | `task_id`、`task_kind`、`state`（finished）                                                 |
| `outbox`     | `flushed` / `flush_failed`                                         | `reported` / `pending` / `dead_letter` / `reconciled` 计数；失败时 `error` + 脱敏 `message` |
| `error`      | 阶段名（`start` / `task` / `drain` / `report-outbox` / `hook` 等） | `error` 类名 + 脱敏 `message`                                                               |

```ts
import { WorkerEventKind, type WorkerEvent, type WorkerHook } from "taiyiflow-sdk";

/** 保存为 alerts.mjs，在 worker.yml 中写 extensions.hooks: [/extensions/alerts.mjs#alertHook]。 */
export const alertHook: WorkerHook = {
  onReady() {
    // 加载器要求每个 Hook 提供 onReady；不需要时留空即可。
  },
  async onEvent(event: WorkerEvent) {
    if (event.kind === WorkerEventKind.OUTBOX && event.action === "flushed") {
      if (Number(event.detail["dead_letter"]) > 0) {
        await notifyOps("outbox dead letters", event.detail); // 接入自己的告警通道
      }
    } else if (event.kind === WorkerEventKind.ERROR && event.action === "drain") {
      await notifyOps("drain timed out", event.detail);
    }
  },
};
```

事件是只读快照，不含令牌、凭证或工具结果正文；回调异常只记警告，不影响执行、重连与回报。上表信号既可从 `onEvent` 订阅，也可继续用 `/health` 轮询。事件与错误阶段的完整列表见[可观测性](observability.md#worker-事件回调)。

## 升级与回滚

1. **升级前**：阅读 `CHANGELOG.md`；0.x 阶段 minor 版本可能含破坏性变更。确认新版本与后端协议兼容（见[传输协议参考](protocol.md)）。
2. **排空再切换**：先停止旧实例（SIGTERM → 本地脱离 → 有界 drain → 关闭连接），再启动新版本。在途任务不会被取消，重启后由对账与恢复接管；不要直接强杀，否则未落盘的 Outbox 记录与正在收尾的工具结果会丢失。
3. **状态兼容**：workspace 不保存权威业务结果；state 中的 Outbox 记录是瞬态的，跨版本不保证格式兼容。升级窗口内让 Outbox 尽量清空（`outbox_pending=0`），残留记录由平台对账兜底。加密凭证存储独立于版本升级，不要删除或迁移进 workspace。
4. **回滚**：保留旧版本镜像或全局安装包。回滚同样走「排空 → 切换」；任务与结果以平台为权威，回滚后 Worker 重连对账即可，不需要本地数据迁移。
5. **验证**：升级后确认 `/health` 的 `connected=true`、平台 presence 在线、一次真实任务的派单-执行-回报闭环，再视为完成。

## 平台支持矩阵

**Linux 与 macOS 优先，Windows 仅建议开发调试使用。** Windows 下后台进程只结束主进程，不杀进程树；仓库没有在 Windows 上验证过部署、停止与恢复流程。生产部署建议 Linux（容器或 systemd）。

## SDK 包构建、持续集成与发布

### 本地构建与质量门禁

```bash
npm install
npm run check # lint、格式检查、类型检查、测试、构建与打包冒烟
npm run test:coverage # 带覆盖率门槛：语句 88%、分支 82%、函数 90%、行 88%
npm run test:stress # 长期运行与资源泄漏测试，约 2–3 分钟
npm run bench # 离线基准，结果记录在 benchmarks/RESULTS.md
npm run audit # 依赖审计：存在 critical 漏洞时失败
npm run smoke:pack # 在临时目录安装打包产物并验证可导入
```

构建产物位于 `dist/`，`npm pack` 生成发布用的 tarball。不要把当前开发环境测试通过等同于目标部署平台验证。

### 持续集成

`.github/workflows/` 提供两条流水线：

| 工作流     | 触发                                                                    | 内容                                                                                                                                                                                                                                         |
| ---------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ci.yml`   | 推送 main、拉取请求、手动                                               | Ubuntu/macOS × Node.js 22/24 矩阵：lint、格式、类型、带覆盖率门槛的测试、构建、打包冒烟与 API 参考一致性校验；另有提交历史密钥扫描（直接安装固定版本的 gitleaks）与依赖审计（critical 阻断，其余列出）；以及 Worker 镜像构建与 `--help` 冒烟 |
| `docs.yml` | 推送 main 的 `docs/**`、`src/**` 等路径，涉及这些路径的拉取请求，或手动 | 构建文档站点；只有非拉取请求触发时部署到 GitHub Pages                                                                                                                                                                                        |

镜像构建、密钥扫描与 CI 矩阵尚未在 CI 环境验证，流水线状态以实际运行结果为准。仓库镜像到其他托管平台时，GitHub 工作流不会随之运行。

### 发布流程

发布使用 `scripts/release.sh`，脚本**从不推送**，npm 凭证只来自环境变量或 npm profile：

1. 在 main 分支、工作区干净时执行 `scripts/release.sh <版本号>`。脚本依次完成：更新 `package.json`、`package-lock.json` 与 `CHANGELOG.md` → lint、格式与类型检查 → 带覆盖率门槛的测试 → 构建并在干净目录安装打包产物 → `npm pack`、校验 tarball 版本并生成 CycloneDX SBOM。演练模式下版本文件会还原，只保留 `dist/` 与 `dist-tarball/`。
2. 确认后执行 `scripts/release.sh <版本号> --tag`：重复上述步骤，提交版本文件并创建注解标签 `v<版本号>`。
3. 手动推送提交与标签。本地直接发布使用 `--tag --publish`。

发布前应完成[质量验证与验收](verification.md)中的真实环境验证；0.x 版本的破坏性变更须在 `CHANGELOG.md` 中标注。安全问题按仓库 `SECURITY.md` 的流程私密报告。

### 文档站点

文档使用 VitePress、本地搜索与 Mermaid，界面文案和导航为中文。文档站点的依赖单独安装在 `docs/` 目录：

```bash
npm --prefix docs install
npm --prefix docs run docs:dev
npm --prefix docs run docs:build
npm --prefix docs run docs:preview
```

默认的上下文目录为 `/taiyi/nodesdk/docs/`，与 Python、Java SDK 的文档站点同一风格，本地开发服务器的地址也是 `http://localhost:5173/taiyi/nodesdk/docs/`。发布到 GitHub Pages 时使用 `docs:build:gh`，它把站点放在 `/taiyiflow-nodesdk/` 下；需要其他子路径时通过环境变量覆盖：

```bash
VITEPRESS_BASE_PATH=/your-docs-path/ npm --prefix docs run docs:build
```

构建输出为 `docs/.vitepress/dist`。无 `.git` 的构建环境自动禁用最后更新时间，避免调用 git 失败。

## 经网关接入平台

经融合网关接入平台时，SDK 的鉴权方式统一：REST、对话 WS 与协同 WS 均使用 `Authorization: Bearer` 头，令牌不会进入 URL。网关负责注入身份头，SDK 与 Worker 不伪造这些头；直连后端（不经网关）且平台需要附加凭证头时，通过构造选项 `credentialHeaders` 提供，`DigitalWorker` 会把这些头同时用于它的 REST、对话与协同连接。`X-Taiyi-Principal-Credential` 只承载 `auth.principal-credential-secret` 引用的接入凭证，由 SDK 自行附加，调用方不要手工设置。

`credentialHeaders` 的值属于凭证：不要写入配置文件、镜像或日志。

## 部署边界

本仓库提供 Worker 镜像定义、配置模板、CLI 与文档构建脚本，不包含反向代理、文档站点容器或目标平台的中间件配置。SDK 尚未在真实平台联调：真实平台上的 drain、回报与恢复，以及真实 Chromium/CDP、MCP server、第三方身份与 SSO，都需要在目标环境验证，见[质量验证与验收](verification.md)。

## 相关文档

- [数字员工](digital-worker.md)：运行模型、最小配置、身份与扩展
- [可观测性](observability.md)：日志、Worker 事件与 OpenTelemetry
- [故障排查](troubleshooting.md)：启动退出、连接、任务状态等问题的定位
- [版本策略](versioning.md)：版本号与破坏性变更约定
