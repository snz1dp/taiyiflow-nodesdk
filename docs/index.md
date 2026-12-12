---
layout: home

hero:
  name: "太乙智启 Node SDK"
  text: "平台智能体与数字员工开发手册"
  tagline: 用 Promise 与 AsyncIterable 在 Node.js 里驱动 TaiyiFlow 平台上的智能体，或把一个 Node.js 进程部署为接收平台任务、请求审批、回报结果的数字员工
  actions:
    - theme: brand
      text: 快速开始
      link: /getting-started
    - theme: alt
      text: 示例程序
      link: /examples
    - theme: alt
      text: 数字员工
      link: /digital-worker

features:
  - title: 两种接入形态
    details: TaiyiAgent 由你的代码发起对话并消费事件流；DigitalWorker 建立协同连接，被动接收平台派发的任务。两者共用同一套会话、工具与权限实现。
  - title: 模型在平台，执行在本地
    details: 大模型编排、会话历史与检查点由平台负责；SDK 在本地执行平台下发的客户端工具调用，并通过 REST 回报结果。
  - title: 原生异步，多会话隔离
    details: 基于 Promise、AsyncIterable 与 AbortSignal，运行在 Node.js 22 及以上，仅支持 ESM。每个会话有独立连接、有界事件队列和状态机，可单独暂停、恢复、取消与中断。
  - title: 可控的本地工具
    details: 文件、搜索、Shell、媒体理解与可选 Chromium 工具，统一经过 readonly、confirm、auto 三种权限策略与审批等待；Shell 命令默认不在白名单内。
  - title: 不重复执行的恢复
    details: attach 与 checkpoint 恢复不创建新执行；工具结果经有界 Outbox 补传，补传只重发结果，不重新运行工具。
  - title: 可扩展的接入点
    details: 四类 Hook、工具接管、SKILL 供应、Streamable HTTP 与 stdio MCP。OpenTelemetry 追踪从子路径 taiyiflow-sdk/otel 导入，Chromium 浏览器工具从 taiyiflow-sdk/browser 导入，两者都是可选能力，核心包不依赖它们。
---
