import type { RestClient } from "../transport/rest.js";

export const RUN_CODE_TOOL_NAME = "run_code";
export const LOCAL_TOOL_SERVER = "local";
export const CODE_MODE_MAX_CALLS = 200;
export const CODE_MODE_MAX_PARALLEL_CALLS = 3;
export const CODE_MODE_DEFAULT_TIMEOUT_SECONDS = 600;
export const CODE_MODE_MAX_SCRIPT_BYTES = 128 * 1024;
export const CODE_MODE_MAX_RESULT_BYTES = 64 * 1024;
export const CODE_MODE_REPORT_ARGS_LIMIT = 4000;
export const CODE_MODE_REPORT_ERROR_LIMIT = 2000;

const CODE_MODE_CONTROL_TOOLS: ReadonlySet<string> = new Set([
  RUN_CODE_TOOL_NAME,
  "ask_user",
  "run_subtask",
  "switch_to_agent",
  "request_user_action",
]);

export const RUN_CODE_DESCRIPTION =
  "执行一段 JavaScript 脚本编排客户端与服务端工具。脚本内使用 await call(name, args)，可用 Promise.all 并行；文件助手 read/glob/grep/write/edit 与 Shell 助手 $ 均为异步。最多 200 次调用、同时最多 3 个工具调用，默认 10 分钟超时。";

export type CodeModeOverride = "on" | "off" | undefined;

/** Resolves a session override (`"on"`/`"off"`) against the agent-level default. */
export function resolveCodeModeEnabled(
  defaultEnabled: boolean,
  override: CodeModeOverride,
): boolean {
  switch (override) {
    case "on":
      return true;
    case "off":
      return false;
    default:
      return defaultEnabled;
  }
}

export function runCodeToolDefinition(): Record<string, unknown> {
  return {
    name: RUN_CODE_TOOL_NAME,
    description: RUN_CODE_DESCRIPTION,
    waiting_for_response: true,
    input_schema: { ...RUN_CODE_INPUT_SCHEMA },
  };
}

export const RUN_CODE_INPUT_SCHEMA = {
  type: "object",
  properties: {
    code: { type: "string", description: "脚本函数体，使用 return 返回必要结果。" },
    timeout: {
      type: "integer",
      minimum: 1,
      maximum: 600,
      description: "可选超时秒数，默认 600。",
    },
  },
  required: ["code"],
  additionalProperties: false,
};

export function isCodeModeDirectToolName(name: string): boolean {
  return CODE_MODE_CONTROL_TOOLS.has(name) || name.startsWith("schedule_");
}

export function isCodeModeScriptForbiddenTool(name: string): boolean {
  return CODE_MODE_CONTROL_TOOLS.has(name) || name.startsWith("schedule_");
}

/** The `input_schema` of a wire tool definition; tolerates the camelCase and MCP spellings. */
export function toolDefinitionSchema(definition: Record<string, unknown>): unknown {
  return definition["input_schema"] ?? definition["inputSchema"] ?? definition["parameters"];
}

export function codeModeToolDefinitions(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter(isRecord);
}

export function filterCodeModeDirectTools(
  servers: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const local = codeModeToolDefinitions(servers[LOCAL_TOOL_SERVER]).filter((definition) =>
    isCodeModeDirectToolName(toolName(definition)),
  );
  return local.length === 0 ? {} : { [LOCAL_TOOL_SERVER]: local };
}

export function buildScriptClientToolName(serverName: string, toolName: string): string {
  if (serverName === LOCAL_TOOL_SERVER) {
    return `c_local_${toolName}`;
  }
  return `c_${(serverName + "-" + toolName).replaceAll("-", "_")}`;
}

/** Every script-callable tool name of the supply, server names in lexical order. */
export function codeModeAvailableTools(servers: Readonly<Record<string, unknown>>): string[] {
  const result: string[] = [];
  for (const serverName of Object.keys(servers).sort()) {
    for (const definition of codeModeToolDefinitions(servers[serverName])) {
      const name = toolName(definition).trim();
      if (name !== "") {
        result.push(buildScriptClientToolName(serverName, name));
      }
    }
  }
  return result;
}

export interface CodeModeServerTool {
  readonly name: string;
  readonly description?: string;
  readonly parameters?: unknown;
}

export function buildCodeModeInstructions(
  serverTools: readonly CodeModeServerTool[],
  clientTools: Readonly<Record<string, unknown>>,
  subtask = false,
): string {
  const controlRule = subtask
    ? "- 目标达成即 return；当前可用的定时任务等对话控制工具不能在脚本里调用，需要时直接调用。"
    : "- 目标达成即 return；ask_user、run_subtask、switch_to_agent 等对话控制工具不能在脚本里调用，需要时直接调用。";
  const lines = [
    "## 代码模式",
    "本会话已启用代码模式。执行类工具必须通过 run_code 编写 JavaScript 脚本调用；模型直调目录仅保留 run_code 与当前可用的对话控制工具。",
    "- 脚本内通过 call(name, args) 调用工具，客户端工具使用下方目录的完整名，本机工具也可以使用原名。",
    "- 所有工具与文件助手（call、read、glob、grep、write、edit）都是异步的，必须 await 才能拿到结果；不 await 得到的是 Promise 对象。",
    "- 服务端工具同样用 call 调用（p_ 开头为服务端内置工具，s_ 开头为服务端 MCP 工具），它们不在直接调用的工具列表里，清单见下。",
    "- 用 return 返回完成任务所需的内容（字符串或对象），不要把整份文件内容或大段原始输出作为结果。",
    "- 执行 shell 命令用 $ 模板字符串：await $`ls -la`.text()，$ 后面直接跟反引号，不要写成 $. 再跟反引号（语法错误）；await $`cmd` 直接得到文本字符串，链式方法（.text()/.json()/.lines()/.nothrow()）要跟在后面再 await，不要先 await 再调方法；预期会失败的命令用 .nothrow() 或 try/catch，否则非零退出会抛异常中断脚本。",
    "- 单次工具调用被拒绝或出错会抛出异常，不影响脚本其余部分；需要继续时用 try/catch，不要因为一次失败就放弃整个任务。",
    controlRule,
  ];
  const clientLines: string[] = [];
  for (const serverName of Object.keys(clientTools).sort()) {
    for (const definition of codeModeToolDefinitions(clientTools[serverName])) {
      const name = toolName(definition);
      if (serverName === LOCAL_TOOL_SERVER && isCodeModeDirectToolName(name)) {
        continue;
      }
      clientLines.push(
        `- ${buildScriptClientToolName(serverName, name)}：${text(definition["description"])}${schemaSuffix(toolDefinitionSchema(definition))}`,
      );
    }
  }
  if (clientLines.length > 0) {
    lines.push("", "### 脚本可调的客户端工具", ...clientLines);
  }
  if (serverTools.length > 0) {
    lines.push("", "### 可调的服务端工具");
    for (const tool of serverTools) {
      lines.push(`- ${tool.name}：${tool.description ?? ""}${schemaSuffix(tool.parameters)}`);
    }
  } else {
    lines.push("", "当前没有可调的服务端工具。");
  }
  return lines.join("\n");
}

/** Adds the code-mode layer to a client_instructions value, which may be text or a package. */
export function appendCodeModeInstructions(
  existing: unknown,
  content: string,
): Record<string, unknown> {
  const pkg: Record<string, unknown> = isRecord(existing)
    ? structuredClone(existing)
    : { merged: typeof existing === "string" ? existing : undefined };
  const layers = Array.isArray(pkg["layers"]) ? [...pkg["layers"]] : [];
  layers.push({ scope: "code_mode", file_path: "code-mode", content, priority: 14 });
  pkg["layers"] = layers;
  const header = `[Instructions from code-mode (code_mode, priority 14)]\n${content}`;
  const existingMerged = pkg["merged"];
  const merged = typeof existingMerged === "string" ? existingMerged.trim() : "";
  pkg["merged"] = merged === "" ? header : `${merged}\n\n${header}`;
  return pkg;
}

/** Caps the serialized value; an oversized value becomes `{text, truncated, max_bytes}`. */
export function normalizeCodeModeResult(value: unknown): unknown {
  let encoded: string | undefined;
  try {
    encoded = JSON.stringify(value === undefined ? null : value);
  } catch {
    throw new CodeModeError("代码模式返回值无法序列化");
  }
  if (encoded === undefined) {
    throw new CodeModeError("代码模式返回值无法序列化");
  }
  if (Buffer.byteLength(encoded, "utf8") <= CODE_MODE_MAX_RESULT_BYTES) {
    return JSON.parse(encoded);
  }
  let text = typeof value === "string" ? value : encoded;
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length > CODE_MODE_MAX_RESULT_BYTES) {
    // The byte cut may split a character; drop the replacement it decoded to.
    text = bytes.subarray(0, CODE_MODE_MAX_RESULT_BYTES).toString("utf8");
    while (Buffer.byteLength(text, "utf8") > CODE_MODE_MAX_RESULT_BYTES) {
      text = text.slice(0, -1);
    }
  }
  return { text, truncated: true, max_bytes: CODE_MODE_MAX_RESULT_BYTES };
}

/** The script budget: the requested limit, narrowed to 30 s below the server's run timeout. */
export function computeCodeModeScriptTimeoutMs(
  serverTimeoutSeconds: unknown,
  configuredMs: number,
): number {
  const fromServer =
    typeof serverTimeoutSeconds === "number" && Number.isFinite(serverTimeoutSeconds)
      ? Math.max(1000, serverTimeoutSeconds * 1000 - 30_000)
      : Infinity;
  return Math.max(1000, Math.min(configuredMs, fromServer));
}

export function summarizeCodeModeReportArgs(
  args: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const encoded = JSON.stringify(args);
  if (encoded === undefined || encoded.length <= CODE_MODE_REPORT_ARGS_LIMIT) {
    return { ...args };
  }
  return { _truncated: encoded.slice(0, CODE_MODE_REPORT_ARGS_LIMIT / 2) };
}

export class CodeModeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CodeModeError";
  }
}

export interface CodeModeToolListRequest {
  readonly flowId: string;
  readonly sessionId: string;
  readonly clientType: string;
  readonly clientTools: readonly string[];
  readonly knowledgeScopes: readonly string[];
  readonly knowledgeDocs: readonly string[];
}

export interface CodeModeToolCallRequest {
  readonly flowId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly callId: string;
  readonly subCallId: string;
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

export interface CodeModeSubCall {
  readonly subCallId: string;
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly status: "success" | "error";
  readonly error?: string;
  readonly durationMs: number;
}

export interface CodeModeSubCallReport {
  readonly flowId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly callId: string;
  readonly subCalls: readonly CodeModeSubCall[];
}

/** The three server routes code mode uses: tool discovery, server tool calls and sub-call reports. */
export class CodeModeToolClient {
  constructor(private readonly rest: RestClient) {}

  async list(request: CodeModeToolListRequest): Promise<CodeModeServerTool[]> {
    const payload = await this.rest.get("/api/v1/agents/client/tool/list", {
      params: {
        flow_id: request.flowId,
        session_id: request.sessionId,
        client_type: request.clientType,
        client_tools: [...request.clientTools],
        knowledge_scopes: [...request.knowledgeScopes],
        knowledge_docs: [...request.knowledgeDocs],
      },
    });
    return parseToolList(payload);
  }

  async call(request: CodeModeToolCallRequest, signal?: AbortSignal): Promise<unknown> {
    const payload = await this.rest.post(
      "/api/v1/agents/client/tool/call",
      {
        flow_id: request.flowId,
        session_id: request.sessionId,
        run_id: request.runId,
        call_id: request.callId,
        sub_call_id: request.subCallId,
        name: request.name,
        arguments: request.arguments,
      },
      { signal },
    );
    const body = recordOf(payload, "解析代码模式工具调用响应失败");
    if (codeOf(body) !== 0 || body["success"] === false) {
      throw new CodeModeError(
        `调用代码模式服务端工具失败: ${firstText(body["error"], body["message"], body["detail"], "服务端返回失败")}`,
      );
    }
    return body["result"];
  }

  async reportSubCalls(report: CodeModeSubCallReport, signal?: AbortSignal): Promise<void> {
    await this.rest.post(
      "/api/v1/agents/client/tool/sub-calls",
      {
        flow_id: report.flowId,
        session_id: report.sessionId,
        run_id: report.runId,
        call_id: report.callId,
        sub_calls: report.subCalls.map((sub) => ({
          sub_call_id: sub.subCallId,
          name: sub.name,
          arguments: sub.arguments,
          status: sub.status,
          error: sub.error,
          duration_ms: sub.durationMs,
        })),
      },
      { signal },
    );
  }
}

function parseToolList(payload: unknown): CodeModeServerTool[] {
  const body = recordOf(payload, "解析代码模式工具发现响应失败");
  if (codeOf(body) !== 0) {
    throw new CodeModeError(
      `发现代码模式服务端工具失败: ${firstText(body["message"], body["detail"], "服务端返回失败")}`,
    );
  }
  return codeModeToolDefinitions(body["tools"]).map((tool) => ({
    name: toolName(tool),
    description: text(tool["description"]),
    parameters: tool["parameters"],
  }));
}

/** `knowledge_scopes` and `knowledge_docs` arrive as a string or a list of strings. */
export function stringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string");
  }
  return typeof value === "string" ? [value] : [];
}

function toolName(definition: Record<string, unknown>): string {
  return text(definition["name"]).trim();
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function schemaSuffix(parameters: unknown): string {
  if (!isRecord(parameters) && !Array.isArray(parameters)) {
    return "";
  }
  const encoded = JSON.stringify(parameters);
  return encoded === undefined || encoded.length <= 2 || encoded === "null"
    ? ""
    : `（参数：${encoded}）`;
}

function recordOf(value: unknown, failure: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new CodeModeError(failure);
  }
  return value;
}

function codeOf(body: Record<string, unknown>): number {
  return typeof body["code"] === "number" ? body["code"] : 0;
}

function firstText(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") {
      return value;
    }
  }
  return "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
