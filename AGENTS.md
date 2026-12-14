# AGENTS.md — TaiyiFlow Node SDK

## 当前状态

本仓库 **Phase 0（协议核查与工程骨架）、Phase 1（模型、异常、配置与 Hook 契约）、Phase 2（REST、WS、SSE 与协议解析）、Phase 3（`TaiyiAgent`、多会话与状态机）、Phase 4（工具调度、审批与内置插件）、Phase 5（执行控制、恢复、Outbox 与挂起）、Phase 6（REST 能力全集、SKILL、媒体与 MCP）、Phase 7（协同连接与 Schedule）与 Phase 8（DigitalWorker、认证与受控子任务）、Phase 9（可选浏览器能力）与 Phase 10（发布质量与可观测性）已完成（离线）**，M1 核心对话已具备离线闭环，客户端工具可经权限、Hook 与内置插件执行并回报，执行可暂停、恢复，断线后可对账，未送达的结果经有界 Outbox 补传，REST 能力客户端、SKILL 供应与管理、媒体与交互工具、Streamable HTTP 与 stdio MCP 可用，可选 Chromium 浏览器工具可用，可选协同连接、Schedule 插件与工具、任务执行器、平台回报与 Schedule 任务处理器可用，常驻数字员工 `DigitalWorker`、API Key / JWT / persistentToken 认证、加密凭证存储、Agent 会话任务处理器、`run_subtask` 受控子任务、YAML 配置、Worker CLI 与部署模板可用，覆盖率门槛、长期运行测试、离线基准、Dockerfile、CI 矩阵、依赖审计、发布脚本、可选 OpenTelemetry、开发手册与由代码生成的 API 参考可用，其中镜像构建、密钥扫描与 CI 矩阵待 CI 环境验证。包根已导出 `TaiyiAgent`、`AgentSession`、工具调度、File/Search/Shell/媒体/交互插件、各能力客户端与 FlowRun、SKILL、MCP、恢复、Outbox、挂起结果客户端，以及协同连接、Schedule 插件与工具、任务执行器、平台回报、Agent 会话任务处理器、`DigitalWorker`、`WorkerAuth`、受控子任务、Worker 配置与运行入口，以及遥测类型与 `withLogContext`；OpenTelemetry 适配器从子路径 `taiyiflow-sdk/otel` 导出（`createOtelTelemetry`）；浏览器能力从子路径 `taiyiflow-sdk/browser` 导出（`BrowserSettings`、`BrowserRuntime`、`registerBrowserTools`、`BrowserNetworkPolicy`、`isLoginGate`）；真实平台验收已于 2026-12-13 在本机后端执行，`tests/integration/` 覆盖计划 8.3 的全部检查项，#1–#10 通过，文档理解、MCP、浏览器、授权过期与终态拒绝、已回执通知补投仍待联调，结果与未覆盖范围登记在计划第 8.3 节。决策点 D1–D9 已于 2026-12-12 按建议定案，技术选型见下文「目标技术栈」；协议核查差异登记在计划第 5.6 节，Phase 1–8 冻结的契约分别登记在计划第 4.4–4.11 节，Phase 4 的刻意偏差登记在计划第 5.7 节，Phase 5 相对 Java 的偏差登记在计划第 5.8 节，Phase 6 相对 Python 的偏差登记在计划第 5.9 节，Phase 7 冻结的语义登记在计划第 4.10 节，Phase 7 相对 Python 的偏差登记在计划第 5.10 节，Phase 8 冻结的语义登记在计划第 4.11 节，Phase 8 相对 Python 的偏差登记在计划第 5.11 节，Phase 9 冻结的语义登记在计划第 4.12 节，Phase 9 相对 Python 的偏差登记在计划第 5.12 节，Phase 10 冻结的语义登记在计划第 4.13 节，Phase 10 相对 Python 的偏差登记在计划第 5.13 节。

实施以 [plans/001-node-sdk-implementation.md](plans/001-node-sdk-implementation.md) 为唯一权威总计划，应随实际进度更新计划状态，不得仅修改 README 宣称功能已完成或通过真实验收。

## 项目定位

面向 Node.js 后台、CLI 与服务的 TaiyiFlow SDK：

- `TaiyiAgent` 主动驱动平台智能体，支持多会话并行、WS/SSE 流式对话、REST 能力、工具执行和 Hook。
- `DigitalWorker` 作为常驻数字员工，支持协同任务、身份与认证、审批、状态回报、恢复对账和受控子任务。
- 平台负责 LLM 编排；SDK 不实现前端 UI、语音 dialogue 链路或另一套 Agent 大脑。

以 `../taiyiflow-pythonsdk` 为主要移植来源，`../taiyiflow-javasdk` 为功能与可靠性语义的仲裁方，但不要逐行翻译任何一方。Node 公开 API 使用 TypeScript 惯用法：`camelCase`、`AsyncIterable`、`AbortSignal`、Promise 与幂等 `close()`；线上 JSON 字段和协议字符串保持原样。

## 权威来源与参考顺序

1. **协议事实以 `../taiyiflow-dev` 后端代码为准**，包括路由、schema、事件、关闭码、执行控制与协同封套。
2. **功能与可靠性语义以 `../taiyiflow-pythonsdk` 为准**，其计划与变更日志记录了每项行为的来源提交与刻意偏差；存在疑问时以 `../taiyiflow-javasdk` 仲裁。
3. 桌面端执行控制与工具运行时可参考 `../taiyiflow-electron`，但不能越过后端协议。
4. 文档或注释与代码冲突时，先核查并在计划中登记差异，不得选择更方便实现的一种静默通过。

当前基线：Python SDK `9bc5dfd`、Java SDK `23d92aa`、后端 `58b3d6b66`（2026-12-12 更新，增量核对结论登记在计划第 2.2 节）。

修改协议模型、事件常量或端点时，必须同步更新契约 fixtures、对照测试和相关文档。

## 目标技术栈

以下技术选型已于 2026-12-12 定案（计划第 10 节 D1–D9 均为 A）。

- 分发名为 `taiyiflow-sdk`（D1）；Node.js 22 及以上，仅 ESM（D2）；单包加子路径导出（D3）。
- TypeScript，`strict` 全开，使用 `node:` 协议前缀导入内置模块。
- HTTP 与 SSE 使用 Node 内置 `fetch`，自行严格解析 SSE 帧；WebSocket 使用 `ws`（D5）。
- 数据模型使用 `zod` 定义线上 schema，TypeScript 属性为 `camelCase`（D4）；MCP 客户端自行实现（D6）。
- 测试使用 Vitest，静态检查使用 `tsc --noEmit`、ESLint 与 Prettier（D8）。
- 浏览器能力依赖 `playwright-core`，作为可选同伴依赖（D7），只在第一次使用浏览器工具时动态加载；公开 API 不得出现 `playwright-core` 类型，核心包不依赖它。OpenTelemetry 为可选能力，核心包不依赖。
- 与 `../taiyiflow-jssdk` 相互独立，只复用契约 fixtures，不共享运行时代码（D9）。

## 常用命令

```bash
npm install
npm test                # 单元与契约测试，默认不含集成测试
npm run test:coverage
npm run test:integration  # 仅在真实环境变量与后端就绪后使用
npm run lint
npm run format            # 格式化；format:check 只检查
npm run typecheck
npm run build
npm run smoke:pack        # 在临时目录安装打包产物并验证可导入
npm run check             # 完整质量门禁：以上全部
npm run test:stress       # 长期运行与资源泄漏测试，约 2–3 分钟
npm run bench             # 离线基准，结果记录在 benchmarks/RESULTS.md
npm run audit             # 依赖审计，存在 critical 漏洞时失败
npm run docs:api          # 由 dist 的类型声明生成 docs/api-reference.md
npm run docs:site:dev     # 本地预览文档站点，地址带上下文目录 /taiyi/nodesdk/docs/
npm run docs:site:build   # 构建文档站点，默认上下文目录 /taiyi/nodesdk/docs/
```

`Makefile` 是上述脚本的同名入口（目标名与 Python SDK 的 Makefile 一致，`make help` 列出全部目标），其中 `make sbom` 单独生成 CycloneDX SBOM 到 `dist/sbom.cdx.json`。

`tests/fixtures` 保存与 Python SDK 共用的协议样本副本，修改协议样本时同步核对兄弟仓库，测试运行时不得读取兄弟仓库。

`docs/` 是 VitePress 文档站点（在 `docs/` 内单独安装依赖），其中 `docs/api-reference.md` 是生成文件，不得手工修改；新增或修改公开 API 后运行 `npm run docs:api` 重新生成，CI 会校验它与代码一致。文档契约测试覆盖 `docs/` 下全部页面：代码块只引用真实存在的导出，页面间链接与锚点必须有效，每个页面都要列入站点侧栏或导航。

新增或修改代码时，至少运行受影响测试及静态检查；发布前运行完整质量门禁，并在干净目录安装打包产物做冒烟。真实后端与第三方系统联调由使用方执行，不擅自启动、部署或修改外部服务。

## 目标模块边界

```text
src/
├── index.ts                 # 稳定公共出口
├── agent.ts                 # TaiyiAgent、配置与资源所有权
├── session.ts               # AgentSession、状态机、执行控制
├── hooks.ts                 # 四类 Hook
├── models/                  # 协议模型与线上字段映射
├── errors.ts                # 公共异常层级与脱敏
├── transport/               # REST、WS、SSE、协议解析
├── tools/                   # 插件管理、工具调度、运行时、进程管理、Outbox
├── plugins/                 # File、Search、Shell、媒体与高价值工具
├── skills/                  # SKILL 来源、供应、管理与同步
├── security/                # 命令守卫、权限门控、shell 结构化分析
├── browser/                 # 可选 Chromium 运行时与网络策略
├── mcp/                     # Streamable HTTP 与 stdio MCP
├── collaboration/           # 可选协同连接与定时任务
└── worker/                  # 数字员工、任务、认证、凭证、配置与 CLI
```

模块可按实现规模合并，但传输、会话状态、工具副作用和 Worker 对账不得耦合成难以独立测试的单体。稳定公共 API 从包根显式导出，内部模块不承诺兼容。

## 核心设计约束

### 异步与资源管理

1. 只提供基于 Promise 与 `AsyncIterable` 的原生 API，不为同步调用方另建镜像。
2. `session.chat()` 返回单一异步事件流；Hook 是观察者，不创建竞争消费通道。
3. 一个 Agent 绑定一个 flow；每个会话有独立连接、事件缓冲、RunContext、审批和取消状态。
4. 事件缓冲必须有界并实施背压；慢消费者、Hook 异常和关闭不得导致无界缓冲。
5. 所有定时器、连接和子进程必须有明确所有者；取消与 `close()` 幂等清理，不留后台孤儿任务或遗留句柄。
6. 不在库代码中调用 `console`；通过可注入的 logger 输出，默认不输出，由调用方控制。
7. 用户取消通过 `AbortSignal` 表达，不转换为 SDK 异常；SDK 内部超时与协议关闭使用专用异常类。

### 协议与模型

1. TypeScript 属性命名以计划 D4 定案为准；序列化严格使用线上字段名，出站字段拼写应被校验，入站保留合理前向兼容性。
2. WS 首帧在连接后 10 秒内发送；首帧之后服务端不再读取对话 WS。
3. 工具结果只走 `POST /api/v1/agents/client/call/result`，不得增加 WS 回传旁路。
4. 消息文本只从文本型 `data.chunk` 提取；11 类事件字符串必须与后端一致。
5. AUTO 协议读取 `/api/v1/config`；显式配置优先，SSE 回退不得导致执行被意外重复启动。
6. REST 保留状态码和结构化错误 detail/code，不依赖本地化错误文本分支。

### Hook 与工具安全

1. 工具链顺序固定为 `Permission -> before -> takeover 或插件 -> after -> REST 回报`。
2. `takeover` 只有返回结果才接管；`READONLY` 为只读白名单制，名单外 fail-closed，显式 allow 规则可豁免；`CONFIRM` 写操作转 ASK。
3. ASK 必须等待显式裁决；拒绝或超时形成失败结果并回报；未知或重复回执返回 `false`。
4. File 与 Search 必须限制在 workspace 内，并测试路径穿越与符号链接逃逸。
5. Shell 使用 `spawn` 且不启用 `shell` 选项，命令白名单默认收敛；工作目录不是操作系统沙盒。
6. stdio MCP 不经过 shell，命令与显式环境变量默认全拒绝，cwd 限定 workspace，敏感环境变量不持久化、不写日志。
7. 后台进程句柄是 SDK 私有句柄，不是 taskId 或 PID；停止操作只针对当前注册表内匹配的进程树。
8. HTTP MCP、stdio MCP、内置工具和自定义工具必须经过同一权限、Hook、并发、取消与回报链。

### 执行控制与恢复

1. `pause`/`cancel` 调用服务端；`interrupt` 只取消本地资源。
2. `attach` 和 `resume` 不主动创建新执行；`retry` 和 `repeat` 才明确创建新 run。
3. 默认 MANUAL 恢复；AUTO 按 attach → checkpoint resume → 明确执行丢失后的安全 start。
4. 平台不可达、状态未知或存在不确定工具副作用时禁止自动 start，禁止以重跑任务修复结果回报失败。
5. Outbox 只保存有界瞬态结果与检查点记录；补传不得重新执行工具，容量与重试必须受限，损坏记录隔离并告警。

### Worker、身份与凭证

1. 协同 WS 默认关闭，仅显式启用后建立被动连接。
2. 第三方身份 SPI 负责 workerId、角色、能力与认证主体的登记和绑定；SDK 不自动绕过身份治理。
3. 自定义 task handler 优先；默认任务路由到 flow 会话，同 flow 与 session 串行。
4. 任务必须先成功回报 running 才执行；只有平台明确 pending 且未取消的重连任务可自动执行。
5. 平台审批是默认通道；本地回调必须完成平台审计，缺少必要适配器时写工具失败关闭。
6. 记忆、任务、结果、产物和检查点以平台为权威；workspace 不保存权威业务结果或长期任务历史。
7. API Key、JWT、accessToken、persistentToken 不写入普通 workspace 或 state；持久令牌只放独立加密凭证存储。
8. Authorization、credential headers 和敏感环境变量必须在日志、异常与诊断输出中脱敏。
9. 同一 workerId 仅单实例；不新增主备、选举或 fencing 抽象。

## 编码与测试约定

- 公开函数、方法和模型完整类型标注；避免 `any` 扩散到公共 API。
- 不用空 `catch` 隐藏协议、取消或状态错误；不得把取消吞成普通失败结果。
- 仅在系统边界做校验，内部信任已建立的不变量；不重写 Node 运行时或 `ws` 等依赖已有的能力。
- 测试默认不访问真实网络、不执行任意本机命令、不写用户目录；文件系统使用临时目录。
- 集成测试默认跳过，通过 `TAIYIFLOW_BASE_URL`、`TAIYIFLOW_API_KEY`、`TAIYIFLOW_FLOW_ID` 等环境变量显式启用，不提交真实凭证。
- 测试按 Python 与 Java 的用例移植，不要求文件名一一对应；协议、Hook、恢复、安全和 Worker 关键用例必须能追溯到对照场景。
- 不用 mock 测试通过替代真实平台联调；未联调功能在计划中标记「待联调」。
- 示例只从环境变量读取配置，不硬编码密钥，不打印令牌。

## 文档与变更约束

- 小范围修复直接修改对应模块和测试，不顺带重构无关代码。
- 新需求若改变范围、API 或可靠性语义，先更新权威计划再实施。
- README 只描述已经实现或明确标为目标的能力；示例签名必须与实际 API 一致。
- 每阶段完成需同时满足代码、自动化测试、文档和必要联调条件；不能只按文件数量判断完成。
- 未经用户明确要求，不创建 Git 提交、不推送、不发布包、不部署 Worker。

## 计划入口

- [plans/001-node-sdk-implementation.md](plans/001-node-sdk-implementation.md)：基线、技术选型、公共 API、协议清单、Phase 0–10、里程碑、验收策略与决策点（第 10 节）。
