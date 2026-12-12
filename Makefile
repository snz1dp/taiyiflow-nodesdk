.DEFAULT_GOAL := help

.PHONY: help install audit sbom test test-integration test-stress lint format format-check typecheck check build clean docs-init docs-api docs-dev docs-build docs-build-gh docs-preview bench

ROOT_DIR := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))
DOCS_DIR := $(ROOT_DIR)/docs
NPM ?= npm
DOCS_HOST ?= 127.0.0.1
DOCS_PORT ?= 5173

help:
	@printf '%s\n' \
		'make install          安装依赖（开发、测试与可选能力一并安装）' \
		'make audit            审计依赖漏洞（存在 critical 时失败）' \
		'make sbom             构建并生成 CycloneDX SBOM 到 dist/sbom.cdx.json' \
		'make test             运行单元、契约与传输测试（不含集成与长期运行测试）' \
		'make test-integration 运行真实环境集成测试（需显式配置）' \
		'make test-stress      运行长期运行与资源泄漏测试（约 2–3 分钟）' \
		'make lint             运行 ESLint 静态检查' \
		'make format           格式化代码' \
		'make format-check     检查格式' \
		'make typecheck        运行 TypeScript 严格类型检查' \
		'make check            运行完整质量门禁（lint、格式、类型、测试、构建与打包冒烟）' \
		'make build            编译到 dist/' \
		'make clean            清理构建产物、覆盖率与文档站点缓存' \
		'make bench            运行离线性能基准（趋势参考，非门禁）' \
		'make docs-init        安装文档站点依赖' \
		'make docs-api         由 dist 的类型声明重新生成 docs/api-reference.md' \
		'make docs-dev         启动文档站点开发服务器' \
		'make docs-build       构建文档站点（上下文目录 /taiyi/nodesdk/docs/）' \
		'make docs-build-gh    构建 GitHub Pages 文档' \
		'make docs-preview     预览已构建的文档站点'

install:
	cd "$(ROOT_DIR)" && "$(NPM)" install

audit:
	cd "$(ROOT_DIR)" && "$(NPM)" run audit

sbom:
	cd "$(ROOT_DIR)" && "$(NPM)" run build && "$(NPM)" sbom --sbom-format cyclonedx > dist/sbom.cdx.json

test:
	cd "$(ROOT_DIR)" && "$(NPM)" test

test-integration:
	cd "$(ROOT_DIR)" && "$(NPM)" run test:integration

test-stress:
	cd "$(ROOT_DIR)" && "$(NPM)" run test:stress

lint:
	cd "$(ROOT_DIR)" && "$(NPM)" run lint

format:
	cd "$(ROOT_DIR)" && "$(NPM)" run format

format-check:
	cd "$(ROOT_DIR)" && "$(NPM)" run format:check

typecheck:
	cd "$(ROOT_DIR)" && "$(NPM)" run typecheck

check:
	cd "$(ROOT_DIR)" && "$(NPM)" run check

build:
	cd "$(ROOT_DIR)" && "$(NPM)" run build

clean:
	rm -rf "$(ROOT_DIR)/dist" "$(ROOT_DIR)/dist-bench" "$(ROOT_DIR)/coverage"
	rm -rf "$(DOCS_DIR)/.vitepress/dist" "$(DOCS_DIR)/.vitepress/cache"

docs-init:
	cd "$(DOCS_DIR)" && "$(NPM)" install

docs-api:
	cd "$(ROOT_DIR)" && "$(NPM)" run docs:api

docs-dev:
	cd "$(DOCS_DIR)" && "$(NPM)" run docs:dev -- --host "$(DOCS_HOST)" --port "$(DOCS_PORT)"

docs-build:
	cd "$(DOCS_DIR)" && "$(NPM)" run docs:build

docs-build-gh:
	cd "$(DOCS_DIR)" && "$(NPM)" run docs:build:gh

docs-preview:
	cd "$(DOCS_DIR)" && "$(NPM)" run docs:preview -- --host "$(DOCS_HOST)" --port "$(DOCS_PORT)"

bench:
	cd "$(ROOT_DIR)" && "$(NPM)" run bench
