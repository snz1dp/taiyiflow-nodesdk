# TaiyiFlow Node SDK

> 面向 Node.js 后台、CLI 与服务的 TaiyiFlow SDK：通过 `TaiyiAgent` 主动驱动平台智能体，通过 `DigitalWorker` 构建可接活、请示、回报和恢复的数字员工。

**当前状态：Phase 0 已完成，尚无可用 API。** 实施计划、协议核查、工程骨架、契约 fixtures 与 CI 已就绪，`taiyiflow-sdk` 包根暂未导出任何符号。下文的能力与示例均为目标设计，以 [plans/001-node-sdk-implementation.md](plans/001-node-sdk-implementation.md) 为准，实际 API 以 Phase 1 确定后的签名为准。

## 目标特性

- Node.js 22 及以上，TypeScript 编写，基于 `AsyncIterable` 与 `AbortSignal` 的原生异步 API。
- 一个 `TaiyiAgent` 绑定一个 Flow，多会话并行且独立取消、审批和恢复。
- WebSocket/SSE 流式对话、REST 能力面与四类 Hook。
- File/Search/Shell、媒体理解、SKILL、可选 Chromium、Streamable HTTP/stdio MCP。
- `pause`/`cancel`/`attach`/`resume`/`retry`/`repeat`、工具挂起与有界结果 Outbox。
- 可选协同连接、DigitalWorker、身份 SPI、平台审批、加密凭证与受控子任务。

## 目标用法

以下为目标 API，用于说明设计方向，当前尚不可运行。

```ts
import { TaiyiAgent } from "taiyiflow-sdk";

const agent = new TaiyiAgent({
  baseUrl: process.env.TAIYIFLOW_BASE_URL!,
  apiKey: process.env.TAIYIFLOW_API_KEY!,
  flowId: process.env.TAIYIFLOW_FLOW_ID,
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
