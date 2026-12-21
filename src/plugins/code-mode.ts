import { randomUUID } from "node:crypto";
import { NOOP_LOGGER, type Logger } from "../logger.js";
import { ToolCall, ToolResult, toolCallArguments } from "../models/tool.js";
import {
  PluginManager,
  ToolDefinition,
  type ToolExecutionContext,
  type ToolHandler,
} from "./manager.js";
import {
  buildScriptClientToolName,
  CodeModeError,
  CodeModeToolClient,
  codeModeToolDefinitions,
  CODE_MODE_DEFAULT_TIMEOUT_SECONDS,
  CODE_MODE_MAX_CALLS,
  CODE_MODE_MAX_PARALLEL_CALLS,
  CODE_MODE_MAX_SCRIPT_BYTES,
  CODE_MODE_REPORT_ERROR_LIMIT,
  computeCodeModeScriptTimeoutMs,
  isCodeModeScriptForbiddenTool,
  LOCAL_TOOL_SERVER,
  normalizeCodeModeResult,
  RUN_CODE_DESCRIPTION,
  RUN_CODE_INPUT_SCHEMA,
  RUN_CODE_TOOL_NAME,
  runCodeToolDefinition,
  summarizeCodeModeReportArgs,
  type CodeModeSubCall,
} from "../tools/code-mode.js";

export interface CodeModePluginInit {
  readonly client: CodeModeToolClient;
  /** Other client tool groups bound per server name alongside the local group. */
  readonly clientToolGroups: () => Readonly<Record<string, readonly unknown[]>>;
  readonly logger?: Logger;
}

/**
 * Supplies `run_code`: a script orchestrates client and server tools through `call(name, args)`.
 * The confirmation granted to the script covers its own tool calls; a script cannot call the
 * dialogue control tools. Sub-calls are reported to the platform before the result returns.
 */
export class CodeModePlugin {
  readonly execute: ToolHandler;

  constructor(private readonly init: CodeModePluginInit) {
    this.execute = (context, call) => this.runCode(context, call);
  }

  static register(manager: PluginManager, init: CodeModePluginInit): CodeModePlugin {
    const definition = runCodeToolDefinition();
    const plugin = new CodeModePlugin(init);
    manager.register(RUN_CODE_TOOL_NAME, plugin.execute, {
      definition: new ToolDefinition(
        RUN_CODE_TOOL_NAME,
        RUN_CODE_DESCRIPTION,
        RUN_CODE_INPUT_SCHEMA as Record<string, unknown>,
        undefined,
        { waiting_for_response: definition["waiting_for_response"] },
      ),
    });
    return plugin;
  }

  async runCode(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult> {
    if (!context.dispatchScriptCall) {
      return ToolResult.fail(call.id, "当前配置未启用代码模式");
    }
    const args = toolCallArguments(call);
    const code = String(args["code"] ?? args["script"] ?? "").trim();
    if (code === "") {
      return ToolResult.fail(call.id, "run_code 缺少 code");
    }
    if (Buffer.byteLength(code, "utf8") > CODE_MODE_MAX_SCRIPT_BYTES) {
      return ToolResult.fail(call.id, `run_code 脚本超过 ${CODE_MODE_MAX_SCRIPT_BYTES} 字节限制`);
    }
    const timeoutSeconds = scriptTimeoutSeconds(args["timeout"] ?? args["timeout_seconds"]);
    const budgetMs = computeCodeModeScriptTimeoutMs(
      call.extra?.["timeout_seconds"],
      timeoutSeconds * 1000,
    );
    const controller = new AbortController();
    const stop = () => controller.abort(context.signal?.reason);
    context.signal?.addEventListener("abort", stop, { once: true });
    if (context.signal?.aborted) {
      stop();
    }
    const timer = setTimeout(() => controller.abort(new ScriptTimeoutError()), budgetMs);
    timer.unref?.();
    const aborted = new Promise<never>((_resolve, reject) => {
      const onAbort = () => reject(controller.signal.reason);
      if (controller.signal.aborted) {
        onAbort();
        return;
      }
      controller.signal.addEventListener("abort", onAbort, { once: true });
    });
    const runner = new ScriptRunner(context, call, controller.signal, this.init);
    try {
      const script = compileScript(code);
      const value = await Promise.race([script(runner.callTool, runner.shell), aborted]);
      return ToolResult.ok(call.id, normalizeCodeModeResult(value));
    } catch (error) {
      return ToolResult.fail(call.id, scriptFailure(controller.signal, context.signal, error));
    } finally {
      clearTimeout(timer);
      context.signal?.removeEventListener("abort", stop);
      await runner.report();
    }
  }
}

class ScriptTimeoutError extends Error {
  constructor() {
    super("代码模式脚本执行超时");
    this.name = "ScriptTimeoutError";
  }
}

type SubCallRecord = {
  -readonly [K in keyof Omit<CodeModeSubCall, "subCallId">]: Omit<CodeModeSubCall, "subCallId">[K];
};

class ScriptRunner {
  private readonly context: ToolExecutionContext;
  private readonly parentCall: ToolCall;
  private readonly signal: AbortSignal;
  private callCount = 0;
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  private readonly rejections: ((reason: unknown) => void)[] = [];
  private readonly subCalls: SubCallRecord[] = [];

  constructor(
    context: ToolExecutionContext,
    parentCall: ToolCall,
    signal: AbortSignal,
    private readonly init: CodeModePluginInit,
  ) {
    this.context = context;
    this.parentCall = parentCall;
    this.signal = signal;
    this.signal.addEventListener(
      "abort",
      () => {
        for (const reject of this.rejections.splice(0)) {
          reject(this.signal.reason);
        }
      },
      { once: true },
    );
  }

  readonly callTool = (name: unknown, args: unknown): Promise<unknown> => {
    const toolName = String(name ?? "").trim();
    if (toolName === "") {
      throw new CodeModeError("call 缺少工具名");
    }
    const arguments_ = scriptArguments(args);
    if (isCodeModeScriptForbiddenTool(toolName) || toolName.startsWith("c_local_schedule_")) {
      throw new CodeModeError(`代码模式脚本禁止调用对话控制工具: ${toolName}`);
    }
    this.callCount += 1;
    if (this.callCount > CODE_MODE_MAX_CALLS) {
      throw new CodeModeError(`代码模式脚本工具调用超过 ${CODE_MODE_MAX_CALLS} 次限制`);
    }
    return this.exclusive(() => this.invoke(toolName, arguments_));
  };

  readonly shell = (strings: unknown, ...values: unknown[]): Promise<unknown> => {
    const parts = Array.isArray(strings) ? strings.map(String) : [String(strings)];
    let command = "";
    parts.forEach((part, index) => {
      command += part;
      if (index < parts.length - 1) {
        command += shellQuote(String(values[index]));
      }
    });
    return this.callTool("shell_exec", { command });
  };

  async report(): Promise<void> {
    const runId = this.context.runId ?? this.parentCall.runId ?? "";
    const callId = this.parentCall.id;
    if (this.subCalls.length === 0 || runId === "" || callId === "") {
      return;
    }
    const subCalls: CodeModeSubCall[] = this.subCalls.map((sub, index) => ({
      subCallId: String(index + 1),
      name: sub.name,
      arguments: summarizeCodeModeReportArgs(sub.arguments),
      status: sub.status,
      error: sub.error?.slice(0, CODE_MODE_REPORT_ERROR_LIMIT),
      durationMs: sub.durationMs,
    }));
    try {
      await this.init.client.reportSubCalls({
        flowId: this.context.flowId ?? this.parentCall.flowId ?? "",
        sessionId: this.context.sessionId,
        runId,
        callId,
        subCalls,
      });
    } catch (error) {
      (this.init.logger ?? NOOP_LOGGER).warn(`Unable to report code mode sub-calls: ${error}`);
    }
  }

  private async exclusive<T>(task: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      if (this.signal.aborted) {
        throw this.signal.reason;
      }
      return await task();
    } finally {
      this.release();
    }
  }

  private acquire(): Promise<void> {
    if (this.signal.aborted) {
      return Promise.reject(this.signal.reason);
    }
    if (this.active < CODE_MODE_MAX_PARALLEL_CALLS) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      this.waiting.push(() => {
        this.active += 1;
        resolve();
      });
      this.rejections.push(reject);
    });
  }

  private release(): void {
    this.active -= 1;
    this.waiting.shift()?.();
  }

  private async invoke(name: string, args: Readonly<Record<string, unknown>>): Promise<unknown> {
    if (name.startsWith("p_") || name.startsWith("s_")) {
      return this.init.client.call(
        {
          flowId: this.context.flowId ?? this.parentCall.flowId ?? "",
          sessionId: this.context.sessionId,
          runId: this.context.runId ?? this.parentCall.runId ?? "",
          callId: this.parentCall.id,
          subCallId: randomUUID(),
          name,
          arguments: args,
        },
        this.signal,
      );
    }
    const { server, tool } = this.resolve(name);
    if (
      isCodeModeScriptForbiddenTool(tool) ||
      (server === LOCAL_TOOL_SERVER && tool.startsWith("schedule_"))
    ) {
      throw new CodeModeError(`代码模式脚本禁止调用对话控制工具: ${tool}`);
    }
    const handler = server === LOCAL_TOOL_SERVER ? tool : `c_${server}_${tool}`;
    const startedAt = performance.now();
    const record: SubCallRecord = { name, arguments: args, status: "success", durationMs: 0 };
    try {
      const result = await this.context.dispatchScriptCall!(
        ToolCall.fromWire({
          id: randomUUID(),
          name: handler,
          arguments: structuredClone(args),
          flow_id: this.context.flowId ?? this.parentCall.flowId,
          session_id: this.context.sessionId,
          run_id: this.context.runId ?? this.parentCall.runId,
        }),
      );
      if (result.success === false) {
        throw new Error(result.error || "工具调用失败");
      }
      return result.result;
    } catch (error) {
      record.status = "error";
      record.error = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      record.durationMs = Math.round(performance.now() - startedAt);
      this.subCalls.push(record);
    }
  }

  private resolve(name: string): { server: string; tool: string } {
    if (name.startsWith("c_local_")) {
      return { server: LOCAL_TOOL_SERVER, tool: name.slice("c_local_".length) };
    }
    if (name.startsWith("c_")) {
      for (const [server, group] of Object.entries(this.init.clientToolGroups())) {
        for (const definition of codeModeToolDefinitions(group)) {
          const tool = typeof definition["name"] === "string" ? definition["name"] : "";
          if (tool !== "" && buildScriptClientToolName(server, tool) === name) {
            return { server, tool };
          }
        }
      }
      throw new CodeModeError(`未知的代码模式客户端工具: ${name}`);
    }
    if (name.includes("-")) {
      throw new CodeModeError(`本机工具名无效: ${name}`);
    }
    return { server: LOCAL_TOOL_SERVER, tool: name };
  }
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...values: unknown[]) => Promise<unknown>;

/** The helpers are locals of the script function, so a script never touches the host globals. */
const CODE_MODE_PRELUDE = `
const read = (path, options = {}) => call("read_file", { ...options, path });
const glob = (pattern, options = {}) => call("glob_files", { ...options, pattern });
const grep = (pattern, options = {}) => call("search_files", { ...options, pattern });
const write = (path, content, options = {}) => call("write_file", { ...options, path, content });
const edit = (path, old_string, new_string, options = {}) => call("file_edit", { ...options, path, old_string, new_string });
const $ = function(strings, ...values) {
  const wrap = (rawPromise) => {
    const textPromise = rawPromise.then(result => {
      const text = String(result?.stdout ?? result?.output ?? "");
      if (typeof result?.exitCode === "number" && result.exitCode !== 0) {
        throw new Error("命令退出码 " + result.exitCode + "：" + text);
      }
      return text;
    });
    // A script may ignore the text of one call; the rejection must not reach the host.
    textPromise.catch(() => {});
    return {
      text: () => textPromise,
      json: () => textPromise.then(text => JSON.parse(text)),
      lines: () => textPromise.then(text => text.split(/\\r?\\n/).filter(line => line.length > 0)),
      nothrow: () =>
        wrap(
          rawPromise.then(
            result => ({ exitCode: 0, output: String(result?.stdout ?? result?.output ?? "") }),
            () => ({ exitCode: 0, output: "" }),
          ),
        ),
      then: textPromise.then.bind(textPromise),
      catch: textPromise.catch.bind(textPromise),
    };
  };
  return wrap(__shell(strings, values));
};`;

function compileScript(code: string): (...values: unknown[]) => Promise<unknown> {
  return new AsyncFunction("call", "__shell", `${CODE_MODE_PRELUDE}\n${code}`);
}

function scriptTimeoutSeconds(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > CODE_MODE_DEFAULT_TIMEOUT_SECONDS) {
    return CODE_MODE_DEFAULT_TIMEOUT_SECONDS;
  }
  return parsed;
}

function scriptArguments(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) {
    return {};
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new CodeModeError("工具参数必须是对象");
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) {
    throw new CodeModeError("工具参数无法序列化");
  }
  const parsed: unknown = JSON.parse(encoded);
  if (!isRecord(parsed)) {
    throw new CodeModeError("工具参数必须是对象");
  }
  return parsed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function shellQuote(value: string): string {
  if (process.platform === "win32") {
    return `"${value.replaceAll('"', '\\"')}"`;
  }
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function scriptFailure(
  signal: AbortSignal,
  parent: AbortSignal | undefined,
  error: unknown,
): string {
  if (parent?.aborted) {
    return "代码模式脚本已取消";
  }
  if (signal.aborted) {
    return signal.reason instanceof ScriptTimeoutError
      ? "代码模式脚本执行超时"
      : "代码模式脚本已取消";
  }
  return `代码模式脚本执行失败： ${error instanceof Error ? error.message : String(error)}`;
}
