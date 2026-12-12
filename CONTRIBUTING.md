# 贡献指南

## 开发环境

要求 Node.js 22 及以上。安装依赖后使用 `npm run check` 作为完整质量门禁，其余命令见 [README.md](README.md#开发) 与 AGENTS.md；仓库根目录的 `Makefile` 提供同名入口，`make help` 列出全部目标。

## 质量门禁

提交前至少运行受影响测试与静态检查；合并前完整门禁由 CI 执行。计划确定的门禁包括：

- 单元与契约测试、类型检查、Lint 与格式检查全部通过。
- 测试不访问真实网络、不执行任意本机命令、不写用户目录，文件系统一律使用临时目录。
- 修改协议模型、事件常量或端点时，同步更新契约 fixtures、对照测试与文档。
- 示例与联调脚本只从环境变量读取配置，不硬编码密钥，不打印令牌。

## 代码风格

- 公开 API 使用 `camelCase`、完整类型标注和基于 Promise、`AsyncIterable`、`AbortSignal` 的接口；内部模块不承诺兼容。
- 线上 JSON 字段和协议字符串保持原样，不随 TypeScript 命名转换。
- 库代码不调用 `console`，日志经可注入的 logger 输出。
- 不用空 `catch` 吞掉协议、取消或状态错误。
- 只在系统边界做校验；定时器、连接与子进程必须有明确所有者并在关闭时清理。
- 日志、异常与诊断输出中的令牌和凭证头必须脱敏。
- `docs/api-reference.md` 由 `npm run docs:api` 生成，不要手工修改；新增或修改公开 API 后重新生成。
- `docs/` 是 VitePress 文档站点，各页面的代码块只引用真实存在的导出，示例只从环境变量读取配置；新增页面后加入 `docs/.vitepress/config.mjs` 的侧栏或导航。

## 提交与拉取请求

1. 提交信息使用 `类型: 说明`，类型取 `feat`、`fix`、`docs`、`test`、`refactor`、`ci`、`chore`。
2. 一个拉取请求只做一件事；行为变更在 `CHANGELOG.md` 的 `[Unreleased]` 下补一条。
3. 用户可见的行为变化同步更新对应文档；README 只描述已实现的能力。
4. 范围、公共 API 或可靠性语义的变化，先更新 `plans/001-node-sdk-implementation.md` 再实施。

## 真实环境验证

集成测试默认跳过，只在配置了 `TAIYIFLOW_BASE_URL`、`TAIYIFLOW_API_KEY`、`TAIYIFLOW_FLOW_ID` 的真实后端环境运行。不得提交真实凭证；mock 测试通过不代表已完成平台联调。

## 安全问题

不要在 issue 或拉取请求中公开漏洞细节，按 [SECURITY.md](SECURITY.md) 报告。
