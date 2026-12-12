# 变更日志

本文件记录项目的所有重要变更，格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

0.x 阶段的 minor 版本可能包含破坏性变更，并在对应条目标注。包根未导出的内部模块不承诺兼容。

## [Unreleased]

### 文档

- 2026-12-12：制定实施计划（基线、协议清单、Phase 0–10 与决策点 D1–D9），落地 AGENTS.md、README.md、LICENSE、CONTRIBUTING.md、SECURITY.md 等基础文件。

### 工程

- 2026-12-12：完成 Phase 0 工程骨架。建立 TypeScript（仅 ESM，Node.js 22 及以上）、Vitest、ESLint、Prettier 与 CI 配置，提供 `npm run check` 质量门禁和打包安装冒烟脚本。
- 2026-12-12：引入与 Python SDK 共用的契约 fixtures 及结构校验测试；登记协议核查差异（计划第 5.6 节）。包根暂未导出公共 API。
