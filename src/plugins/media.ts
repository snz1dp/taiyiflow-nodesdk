import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { NOOP_LOGGER, type Logger } from "../logger.js";
import { ChatRequest } from "../models/chat-request.js";
import type { ServiceConfig } from "../models/service-config.js";
import { ToolResult, type ToolCall } from "../models/tool.js";
import { ApiError, FlowRunTimeoutError, redact } from "../errors.js";
import {
  ConfigClient,
  FileClient,
  ModelsClient,
  type UploadedFile,
  validateFiles,
} from "../transport/capabilities.js";
import {
  FlowRunClient,
  type FlowRunPollOptions,
  type FlowRunResult,
  type FlowRunTask,
} from "../transport/flow-run.js";
import type { RestClient } from "../transport/rest.js";
import { type PluginManager, type ToolExecutionContext, toolDefinition } from "./manager.js";
import { toolCallArguments } from "../models/tool.js";

// Server refusals of the selected image model that a resubmission without the
// model can survive: the understanding flow then uses its own default model.
const MODEL_REJECTED_CODES: ReadonlySet<string> = new Set([
  "model_key_not_allowed",
  "model_not_found",
  "provider_unavailable",
  "api_key_invalid",
  "api_key_decrypt_failed",
]);

const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  "jpg",
  "jpeg",
  "png",
  "gif",
  "svg",
  "webp",
  "bmp",
  "tif",
  "tiff",
]);
const AUDIO_EXTENSIONS: ReadonlySet<string> = new Set([
  "mp3",
  "wav",
  "ogg",
  "flac",
  "aif",
  "m4a",
  "aac",
]);
const VIDEO_EXTENSIONS: ReadonlySet<string> = new Set([
  "mp4",
  "webm",
  "avi",
  "mov",
  "flv",
  "wmv",
  "rmvb",
  "mkv",
]);
const DOCUMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  ...AUDIO_EXTENSIONS,
  ...VIDEO_EXTENSIONS,
  "pdf",
  "doc",
  "docx",
  "xls",
  "xlsx",
  "ppt",
  "pptx",
]);
const KIND_EXTENSIONS: Readonly<Record<MediaKind, ReadonlySet<string>>> = {
  image: IMAGE_EXTENSIONS,
  audio: AUDIO_EXTENSIONS,
  video: VIDEO_EXTENSIONS,
};
const SCREENSHOT_SYSTEM =
  "你是截图理解助手。当前输入图像仅来自桌面 ComputerUse 或浏览器自动化截图，" +
  "不是文档结构化解析任务。" +
  "请只依据截图中可见的像素内容，优先识别界面结构、可交互元素、状态变化、" +
  "错误提示、可见文本和与当前问题直接相关的线索；" +
  "不要臆测不可见内容，不要补全被遮挡区域，也不要把截图按文档理解流程处理。" +
  "若问题涉及按钮、输入框、链接或其他目标的位置，" +
  "请优先使用截图左上角为原点的截图本地像素坐标(x,y)描述，" +
  "不要自行换算成全局桌面坐标；只有在问题明确要求且已提供显示器 origin 等元数据时，" +
  "才说明如何换算。";
const SCREENSHOT_USER =
  "请仅依据截图中可见内容回答问题，并且只返回纯文本结果；若截图中没有足够证据，" +
  '请直接说明"截图中未见相关信息"。\n问题：{question}';
const TEXT_OUTPUT_TWEAK = "TextOutput-fXIUJ";
const MAX_OUTPUT_CHARS = 4 * 1024 * 1024;
const MAX_ERROR_CHARS = 8192;

type MediaKind = "image" | "audio" | "video";
type Stage = "validation" | "upload" | "understanding";
type Arguments = Readonly<Record<string, unknown>>;

export interface MediaUnderstandingInit {
  readonly synchronousTimeoutMs?: number;
  readonly imagePollOptions?: FlowRunPollOptions;
  readonly audioVideoPollOptions?: FlowRunPollOptions;
  readonly logger?: Logger;
}

/**
 * Uploads local documents and media to the business flow and runs the platform's
 * understanding flows. Every failure is a structured result naming the failed stage
 * and the files that were already uploaded.
 */
export class MediaUnderstandingPlugin {
  private readonly config: ConfigClient;
  private readonly files: FileClient;
  private readonly flowRuns: FlowRunClient;
  private readonly models: ModelsClient;
  private readonly multimodalModels = new Map<string, ReadonlySet<string>>();
  private readonly logger: Logger;
  readonly synchronousTimeoutMs: number;
  readonly imagePollOptions: FlowRunPollOptions;
  readonly audioVideoPollOptions: FlowRunPollOptions;

  constructor(rest: RestClient, init: MediaUnderstandingInit = {}) {
    this.config = new ConfigClient(rest);
    this.files = new FileClient(rest);
    this.flowRuns = new FlowRunClient(rest);
    this.models = new ModelsClient(rest);
    this.logger = init.logger ?? NOOP_LOGGER;
    this.synchronousTimeoutMs = init.synchronousTimeoutMs ?? 29 * 60_000;
    this.imagePollOptions = init.imagePollOptions ?? { overallTimeoutMs: 29 * 60_000 };
    this.audioVideoPollOptions = init.audioVideoPollOptions ?? {
      overallTimeoutMs: 59 * 60_000,
    };
  }

  async document(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult> {
    let paths: string[] = [];
    let uploaded: UploadedFile[] = [];
    try {
      const config = await this.config.getServiceConfig();
      paths = await resolvePaths(context, toolCallArguments(call));
      for (const file of paths) {
        const extension = extensionOf(file);
        if (IMAGE_EXTENSIONS.has(extension)) {
          throw new RangeError(`Image input must use image_understanding: ${path.basename(file)}`);
        }
        if (!DOCUMENT_EXTENSIONS.has(extension)) {
          throw new RangeError(`Document extension is not enabled: ${extension}`);
        }
        const supported = config.documentExtensions;
        if (supported.length > 0 && !supported.includes(extension)) {
          throw new RangeError(`Server does not support document extension: ${extension}`);
        }
      }
      requireBusinessFlow(context);
      // Any invalid file fails the whole batch before the first upload starts.
      await validateFiles(paths, config);
      uploaded = await this.upload(context, paths, config);
      const request = mediaRequest(context, call, uploaded);
      request.outputType = text(toolCallArguments(call), "output_type", "any");
      let result: FlowRunResult;
      try {
        result = await this.flowRuns.run(config.documentFlowId(), request, {
          requestTimeoutMs: this.synchronousTimeoutMs,
        });
      } catch (error) {
        throw new MediaOperationError("understanding", paths, uploaded, error);
      }
      return ToolResult.ok(call.id, documentResult(context, result, paths, uploaded));
    } catch (error) {
      return failure(call.id, error, "validation", paths, uploaded);
    }
  }

  async image(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult> {
    return this.mediaTool(context, call, "image");
  }

  async audio(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult> {
    return this.mediaTool(context, call, "audio");
  }

  async video(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult> {
    return this.mediaTool(context, call, "video");
  }

  /** Screenshot understanding for browser and desktop runtimes; returns plain text. */
  async understandScreenshot(context: ToolExecutionContext, args: Arguments): Promise<string> {
    return String((await this.mediaResult(context, args, "image", { screenshot: true }))["text"]);
  }

  async close(): Promise<void> {
    this.flowRuns.close();
  }

  private async mediaTool(
    context: ToolExecutionContext,
    call: ToolCall,
    kind: MediaKind,
  ): Promise<ToolResult> {
    try {
      return ToolResult.ok(call.id, await this.mediaResult(context, toolCallArguments(call), kind));
    } catch (error) {
      if (error instanceof MediaOperationError) {
        return error.result(call.id);
      }
      return ToolResult.fail(call.id, redact(error));
    }
  }

  private async mediaResult(
    context: ToolExecutionContext,
    args: Arguments,
    kind: MediaKind,
    init: { readonly screenshot?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    let paths: string[] = [];
    let uploaded: UploadedFile[] = [];
    let flowId: string;
    let config: ServiceConfig;
    try {
      // Config, path and extension checks and the batch pre-upload validation all belong
      // to the validation stage: nothing has been uploaded when they fail.
      config = await this.config.getServiceConfig();
      flowId = flowIdOf(config, kind);
      paths = await resolvePaths(context, args);
      for (const file of paths) {
        const extension = extensionOf(file);
        if (!KIND_EXTENSIONS[kind].has(extension)) {
          throw new RangeError(`Unsupported ${kind} extension: ${extension}`);
        }
      }
      requireBusinessFlow(context);
      await validateFiles(paths, config);
      uploaded = await this.upload(context, paths, config);
    } catch (error) {
      if (error instanceof MediaOperationError) {
        throw error;
      }
      throw new MediaOperationError("validation", paths, uploaded, error);
    }
    try {
      const request = mediaRequest(context, args, uploaded);
      request.outputType = "any";
      if (kind === "image") {
        const model = await this.imageModel(context);
        if (model) {
          request.model = model;
        }
        const tweaks: Record<string, unknown> = {
          [TEXT_OUTPUT_TWEAK]: { output_format: "text" },
        };
        if (init.screenshot) {
          request.inputValue = screenshotInput(args);
          tweaks["Prompt-d2zsV"] = { template: SCREENSHOT_SYSTEM };
          tweaks["Prompt-GRXIq"] = { template: SCREENSHOT_USER };
        }
        const compression = init.screenshot
          ? "passthrough"
          : text(args, "image_compression_strategy", "");
        if (compression) {
          tweaks["image_compression_strategy"] = compression;
        }
        request.tweaks = tweaks;
      }
      let task: FlowRunTask;
      try {
        task = await this.runTask(context, flowId, request, kind);
        if (task.status !== "success") {
          throw new Error(taskError(task));
        }
      } catch (error) {
        throw new MediaOperationError("understanding", paths, uploaded, error);
      }
      const result = task.result;
      if (result === undefined) {
        throw new MediaOperationError(
          "understanding",
          paths,
          uploaded,
          new Error("Successful media understanding task returned no result"),
        );
      }
      return {
        text: limit(outputText(result)),
        media_type: result.mediaType || "text/plain",
        session_id: first(result.sessionId, task.sessionId, context.sessionId),
        uploaded_files: uploadedFiles(paths, uploaded),
      };
    } catch (error) {
      if (error instanceof MediaOperationError) {
        throw error;
      }
      throw new MediaOperationError("understanding", paths, uploaded, error);
    }
  }

  private async upload(
    context: ToolExecutionContext,
    paths: readonly string[],
    config: UploadLimitsLike,
  ): Promise<UploadedFile[]> {
    requireBusinessFlow(context);
    await validateFiles(paths, config);
    const uploaded: UploadedFile[] = [];
    const flowId = context.flowId?.trim() ?? "";
    for (const file of paths) {
      try {
        uploaded.push(await this.files.upload(flowId, context.sessionId, file, { limits: config }));
      } catch (error) {
        throw new MediaOperationError("upload", paths, uploaded, error);
      }
    }
    return uploaded;
  }

  /**
   * The session's selected model when it supports images; undefined keeps the flow default.
   * A text-only model would not fail on the server: the image is silently dropped.
   */
  private async imageModel(context: ToolExecutionContext): Promise<string | undefined> {
    const flowId = (context.flowId ?? "").trim();
    const model = selectedModel(context);
    if (!model || !flowId) {
      return undefined;
    }
    let keys = this.multimodalModels.get(flowId);
    if (keys === undefined) {
      keys = await this.loadMultimodalModels(flowId);
    }
    return keys.has(model) ? model : undefined;
  }

  private async loadMultimodalModels(flowId: string): Promise<ReadonlySet<string>> {
    let response: unknown;
    try {
      response = await this.models.list(flowId);
    } catch (error) {
      // Nothing is cached, so the next call asks the catalog again.
      this.logger.warn(`Multimodal model catalog unavailable for flow ${flowId}`, {
        error: redact(error),
      });
      return new Set();
    }
    const keys = multimodalKeys(response);
    this.multimodalModels.set(flowId, keys);
    return keys;
  }

  private async runTask(
    context: ToolExecutionContext,
    flowId: string,
    request: ChatRequest,
    kind: MediaKind,
  ): Promise<FlowRunTask> {
    const options = kind === "image" ? this.imagePollOptions : this.audioVideoPollOptions;
    return withCancellation(context, async (signal) => {
      const first = await this.flowRuns.awaitTask((await this.submit(flowId, request)).taskId, {
        options,
        signal,
      });
      if (first.status === "success" || !rejectedSelectedModel(first.error, request)) {
        return first;
      }
      request.model = undefined;
      return this.flowRuns.awaitTask((await this.flowRuns.submitAsync(flowId, request)).taskId, {
        options,
        signal,
      });
    });
  }

  private async submit(flowId: string, request: ChatRequest): Promise<FlowRunTask> {
    try {
      return await this.flowRuns.submitAsync(flowId, request);
    } catch (error) {
      if (!(error instanceof ApiError) || !modelRejected(error.errorCode, request, this.logger)) {
        throw error;
      }
      request.model = undefined;
      return this.flowRuns.submitAsync(flowId, request);
    }
  }

  static register(
    manager: PluginManager,
    rest: RestClient,
    init: MediaUnderstandingInit = {},
  ): MediaUnderstandingPlugin {
    const plugin = new MediaUnderstandingPlugin(rest, init);
    const common = {
      path: { type: "string" },
      paths: { type: "array", items: { type: "string" } },
      input: { type: "string" },
      input_type: { type: "string" },
      working_directory: { type: "string" },
    };
    const imageTimeout = Math.max(
      plugin.synchronousTimeoutMs,
      plugin.imagePollOptions.overallTimeoutMs ?? 0,
    );
    const mediaTimeout = Math.max(
      plugin.synchronousTimeoutMs,
      plugin.audioVideoPollOptions.overallTimeoutMs ?? 0,
    );
    const definitions = [
      {
        name: "document_unstructured",
        description: "Upload documents to the server document flow.",
        feature: "document_understanding",
        handler: (context: ToolExecutionContext, call: ToolCall) => plugin.document(context, call),
        timeoutMs: plugin.synchronousTimeoutMs,
        properties: { ...common, output_type: { type: "string" } },
      },
      {
        name: "image_understanding",
        description: "Upload images to the server image understanding flow.",
        feature: "image_understanding",
        handler: (context: ToolExecutionContext, call: ToolCall) => plugin.image(context, call),
        timeoutMs: imageTimeout,
        properties: { ...common },
      },
      {
        name: "audio_understanding",
        description: "Upload audio to the server audio understanding flow.",
        feature: "audio_understanding",
        handler: (context: ToolExecutionContext, call: ToolCall) => plugin.audio(context, call),
        timeoutMs: mediaTimeout,
        properties: { ...common },
      },
      {
        name: "video_understanding",
        description: "Upload video to the server video understanding flow.",
        feature: "video_understanding",
        handler: (context: ToolExecutionContext, call: ToolCall) => plugin.video(context, call),
        timeoutMs: mediaTimeout,
        properties: { ...common },
      },
    ];
    for (const definition of definitions) {
      manager.register(definition.name, definition.handler, {
        definition: toolDefinition(definition.name, definition.description, definition.properties, {
          feature: definition.feature,
        }),
        maxExecutionTimeMs: definition.timeoutMs,
      });
    }
    manager.registerCloseable(plugin);
    return plugin;
  }
}

/** Screenshot understanding for callers that own a browser or desktop runtime. */
export class ImageUnderstandingService {
  readonly media: MediaUnderstandingPlugin;

  constructor(rest: RestClient) {
    this.media = new MediaUnderstandingPlugin(rest);
  }

  understandScreenshot(context: ToolExecutionContext, args: Arguments): Promise<string> {
    return this.media.understandScreenshot(context, args);
  }

  close(): void {
    this.media.close();
  }
}

type UploadLimitsLike = Pick<ServiceConfig, "maxFileSizeBytes" | "onceMaxFileCount">;

class MediaOperationError extends Error {
  constructor(
    readonly stage: Stage,
    readonly paths: readonly string[],
    readonly uploaded: readonly UploadedFile[],
    override readonly cause: unknown,
  ) {
    super(`${stage} failed: ${limit(errorText(cause), MAX_ERROR_CHARS)}`);
  }

  result(callId: string): ToolResult {
    const failed = ToolResult.fail(callId, this.message);
    const details: Record<string, unknown> = {
      failed_stage: this.stage,
      uploaded_files: uploadedFiles(this.paths, this.uploaded),
    };
    if (this.cause instanceof FlowRunTimeoutError) {
      details["task_id"] = this.cause.taskId;
      details["cancellation_requested"] = this.cause.cancellationRequested;
    }
    failed.result = details;
    return failed;
  }
}

function failure(
  callId: string,
  error: unknown,
  fallbackStage: Stage,
  paths: readonly string[],
  uploaded: readonly UploadedFile[],
): ToolResult {
  if (error instanceof MediaOperationError) {
    return error.result(callId);
  }
  return new MediaOperationError(fallbackStage, paths, uploaded, error).result(callId);
}

/**
 * Runs `operation` with an abort signal that follows the caller's cancellation. The
 * dispatcher's signal is used when present; otherwise the polling flag is watched.
 */
async function withCancellation<T>(
  context: ToolExecutionContext,
  operation: (signal: AbortSignal | undefined) => Promise<T>,
): Promise<T> {
  if (context.signal) {
    return operation(context.signal);
  }
  if (!context.cancellationRequested) {
    return operation(undefined);
  }
  const controller = new AbortController();
  const watcher = setInterval(() => {
    if (context.cancellationRequested?.()) {
      controller.abort();
    }
  }, 50);
  watcher.unref();
  try {
    return await operation(controller.signal);
  } finally {
    clearInterval(watcher);
  }
}

function flowIdOf(config: ServiceConfig, kind: MediaKind): string {
  switch (kind) {
    case "image":
      return config.imageFlowId();
    case "audio":
      return config.audioFlowId();
    case "video":
      return config.videoFlowId();
  }
}

function modelRejected(code: string | undefined, request: ChatRequest, logger: Logger): boolean {
  if (code === undefined || !MODEL_REJECTED_CODES.has(code) || request.model === undefined) {
    return false;
  }
  logger.warn(
    `Image understanding model ${request.model} was rejected (${code}); resubmitting without it`,
  );
  return true;
}

function rejectedSelectedModel(error: unknown, request: ChatRequest): boolean {
  const code = isRecord(error) ? error["code"] : undefined;
  return typeof code === "string"
    ? MODEL_REJECTED_CODES.has(code) && request.model !== undefined
    : false;
}

function selectedModel(context: ToolExecutionContext): string | undefined {
  const candidates = [context.chatRequest?.model, context.capabilities?.["model"]];
  for (const value of candidates) {
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

function multimodalKeys(response: unknown): ReadonlySet<string> {
  const models = isRecord(response) ? response["available_models"] : undefined;
  const keys = new Set<string>();
  for (const item of Array.isArray(models) ? models : []) {
    if (!isRecord(item) || item["multimodal_supported"] !== true) {
      continue;
    }
    const key = item["model_key"];
    if (typeof key === "string" && key.trim()) {
      keys.add(key);
    }
  }
  return keys;
}

function requireBusinessFlow(context: ToolExecutionContext): void {
  if (!context.flowId?.trim()) {
    throw new RangeError("Media understanding requires the current business flow");
  }
}

async function resolvePaths(context: ToolExecutionContext, args: Arguments): Promise<string[]> {
  if (context.workspace === undefined) {
    throw new RangeError("Media understanding requires a session workspace");
  }
  const rawPaths: string[] = [];
  for (const name of ["path", "file_path", "filePath"]) {
    const value = text(args, name, "");
    if (value) {
      rawPaths.push(value);
    }
  }
  for (const name of ["paths", "file_paths", "filePaths"]) {
    const values = args[name];
    if (Array.isArray(values)) {
      for (const value of values) {
        if (typeof value === "string" && value.trim()) {
          rawPaths.push(value.trim());
        }
      }
    }
  }
  if (rawPaths.length === 0) {
    throw new RangeError("At least one path is required");
  }
  const workspace = await realpath(context.workspace);
  let base = workspace;
  const workingDirectory = text(args, "working_directory", "");
  if (workingDirectory) {
    const candidate = await realpath(path.resolve(workspace, workingDirectory));
    if (!isWithin(workspace, candidate) || !(await stat(candidate)).isDirectory()) {
      throw new RangeError("Working directory is outside the workspace or is not a directory");
    }
    base = candidate;
  }
  const paths: string[] = [];
  for (const rawPath of rawPaths) {
    const resolved = await realpath(path.resolve(base, rawPath));
    if (!isWithin(workspace, resolved)) {
      throw new RangeError("Path escapes the configured workspace");
    }
    paths.push(resolved);
  }
  return paths;
}

function mediaRequest(
  context: ToolExecutionContext,
  args: Arguments,
  uploaded: readonly UploadedFile[],
): ChatRequest {
  return ChatRequest.fromWire({
    input_value: first(
      text(args, "input", ""),
      text(args, "input_value", ""),
      text(args, "prompt", ""),
    ),
    input_type: text(args, "input_type", "any"),
    session_id: context.sessionId,
    files: uploaded.map((item) => item.filePath),
  });
}

function documentResult(
  context: ToolExecutionContext,
  result: FlowRunResult,
  paths: readonly string[],
  uploaded: readonly UploadedFile[],
): Record<string, unknown> {
  const output = limit(outputText(result)).trim();
  let parsed: unknown;
  if (output) {
    try {
      parsed = JSON.parse(output);
    } catch {
      parsed = undefined;
    }
  }
  let items: unknown[];
  let wrapped = false;
  if (Array.isArray(parsed)) {
    items = parsed;
  } else if (isRecord(parsed) && Array.isArray(parsed["items"])) {
    items = parsed["items"];
    wrapped = Object.keys(parsed).length === 1;
  } else if (typeof parsed === "string") {
    items = parsed.trim() ? [{ text: parsed.trim() }] : [];
  } else if (parsed !== undefined) {
    items = [parsed];
  } else {
    items = output ? [{ text: output }] : [];
  }
  const response: Record<string, unknown> = {
    count: items.length,
    items,
    media_type: result.mediaType || "text/plain",
    session_id: first(result.sessionId, result.responseSessionHeader, context.sessionId),
    uploaded_files: uploadedFiles(paths, uploaded),
  };
  if (isRecord(parsed) && !wrapped) {
    response["parsed_output"] = parsed;
  } else if (parsed === undefined && output) {
    response["raw_output"] = output;
  }
  return response;
}

function outputText(result: FlowRunResult): string {
  return result.outputs.length > 0 ? result.outputs.join("\n") : result.rawBody;
}

function taskError(task: FlowRunTask): string {
  const error = isRecord(task.error) ? task.error : {};
  let message = typeof error["message"] === "string" ? error["message"] : "";
  if (!message) {
    message =
      task.status === "cancelled"
        ? "Media understanding task was cancelled"
        : "Media understanding task failed";
  }
  const code = typeof error["code"] === "string" ? error["code"] : "";
  return code ? `${message} (${code})` : message;
}

function screenshotInput(args: Arguments): string {
  const question =
    first(text(args, "input_value", ""), text(args, "input", ""), text(args, "prompt", "")) ||
    "请概述截图中的界面结构、可见文本、可交互元素和关键状态信息。";
  const prefix = "截图坐标上下文：";
  if (question.includes(prefix)) {
    return question;
  }
  const details = [
    prefix +
      "若需要描述目标位置，请使用截图本地像素坐标(x,y)，原点在截图左上角；" +
      "除非问题明确要求，否则不要直接输出全局桌面坐标。",
  ];
  const width = integer(args, "screenshot_width_px");
  const height = integer(args, "screenshot_height_px");
  if (width > 0 && height > 0) {
    details.push(`当前截图尺寸为 ${width} x ${height} 像素。`);
  }
  const displayId = text(args, "display_id", "");
  if (displayId) {
    details.push(`来源显示器 display_id=${displayId}。`);
  }
  const displayIndex = integer(args, "display_index");
  if (displayIndex > 0) {
    details.push(`来源显示器 display_index=${displayIndex}。`);
  }
  if ("display_origin_x" in args || "display_origin_y" in args) {
    details.push(
      `全局坐标换算参数 display_origin_x=${integer(args, "display_origin_x")}、` +
        `display_origin_y=${integer(args, "display_origin_y")}。`,
    );
  }
  const scale = number(args, "display_scale_factor");
  if (scale > 0) {
    details.push(`显示器 scale_factor=${scale}。`);
  }
  return `${question}\n\n${details.join(" ")}`;
}

function uploadedFiles(
  paths: readonly string[],
  uploaded: readonly UploadedFile[],
): Record<string, string>[] {
  return uploaded.map((item, index) => ({
    local_path: paths[index] ?? "",
    extension: extensionOf(paths[index] ?? ""),
    remote_path: item.filePath,
  }));
}

function text(args: Arguments, name: string, fallback: string): string {
  const value = args[name];
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function integer(args: Arguments, name: string): number {
  const value = args[name];
  return typeof value === "number" && Number.isInteger(value) ? value : 0;
}

function number(args: Arguments, name: string): number {
  const value = args[name];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function extensionOf(file: string): string {
  return path.extname(file).replace(/^\./, "").toLowerCase();
}

function first(...values: (string | undefined)[]): string {
  return values.find((value) => value && value.trim()) ?? "";
}

function limit(value: string, maximum = MAX_OUTPUT_CHARS): string {
  return value.length <= maximum ? value : `${value.slice(0, maximum)}\n...[truncated]`;
}

function errorText(error: unknown): string {
  return redact(error instanceof Error ? error.message : error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}
