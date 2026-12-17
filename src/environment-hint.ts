import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ChatRequest } from "./models/chat-request.js";

/**
 * 客户端环境提示：随新发起的流请求放在 tweaks.taiyiflow_environment 里，让服务端模型知道
 * 客户端的操作系统、架构与可用工具。格式与桌面端、CLI 一致。
 */
export const ENVIRONMENT_TWEAK_KEY = "taiyiflow_environment";

/** 协作端类型：Worker 按凭证形态传入（主体凭证 assistant、人类账号 text、其余 agentbot），其他调用方不传。 */
export const CLIENT_KINDS = ["assistant", "agentbot", "text"] as const;
export type ClientKind = (typeof CLIENT_KINDS)[number];

const execFileAsync = promisify(execFile);
const PROBE_TIMEOUT_MS = 3000;

interface RuntimeToolProbe {
  readonly label: string;
  readonly candidates: readonly string[];
}

const PROBED_TOOLS: readonly RuntimeToolProbe[] = [
  { label: "node", candidates: ["node"] },
  { label: "python3", candidates: ["python3", "python"] },
  { label: "rg", candidates: ["rg"] },
  { label: "uv", candidates: ["uv"] },
];

let runtimeToolsCache: string | undefined;
let runtimeToolsPromise: Promise<string> | undefined;

/** 与 Go 的 runtime.GOOS 取值对齐（win32 → windows）。 */
function goos(): string {
  if (process.platform === "win32") return "windows";
  return process.platform;
}

/** 与 Go 的 runtime.GOARCH 取值对齐（x64 → amd64、ia32 → 386）。 */
function goarch(): string {
  if (process.arch === "x64") return "amd64";
  if (process.arch === "ia32") return "386";
  return process.arch;
}

export function buildEnvironmentHint(
  workingDir: string | undefined,
  toolsInline: string,
  clientKind: ClientKind | undefined = undefined,
): string {
  const lines = [
    "<taiyiflow_environment>",
    `操作系统: ${goos()}`,
    `CPU架构: ${goarch()}`,
    `工作目录: ${workingDir || "(未设置)"}`,
    "执行目标: client",
  ];
  if (clientKind) lines.push(`客户端类型: ${clientKind}`);
  if (toolsInline) lines.push(`可用工具: ${toolsInline}`);
  lines.push("</taiyiflow_environment>");
  return lines.join("\n");
}

/** 探测 PATH 上的 node、python3、rg、uv 及其版本，如 "node v20.19.4, rg ripgrep 15.1.0"。 */
async function detectRuntimeToolsInline(): Promise<string> {
  const parts: string[] = [];
  for (const probe of PROBED_TOOLS) {
    for (const name of probe.candidates) {
      try {
        const { stdout } = await execFileAsync(name, ["--version"], { timeout: PROBE_TIMEOUT_MS });
        const version = stdout.trim().split("\n", 1)[0]?.trim() ?? "";
        parts.push(version ? `${name} ${version}` : name);
        break;
      } catch {
        // 未安装或无法运行，尝试下一个候选命令名
      }
    }
  }
  return parts.join(", ");
}

/** 进程内只探测一次工具；调用方自带的同名键会被覆盖。 */
export async function applyEnvironmentHint(
  request: ChatRequest,
  workingDir: string,
  clientKind: ClientKind | undefined = undefined,
): Promise<void> {
  let toolsInline = runtimeToolsCache;
  if (toolsInline === undefined) {
    runtimeToolsPromise ??= detectRuntimeToolsInline().then((result) => (runtimeToolsCache = result));
    toolsInline = await runtimeToolsPromise;
  }
  request.tweaks = {
    ...request.tweaks,
    [ENVIRONMENT_TWEAK_KEY]: buildEnvironmentHint(workingDir, toolsInline, clientKind),
  };
}
