import { type PluginManager, type ToolExecutionContext, toolDefinition } from "./manager.js";
import { toolCallArguments, ToolResult, type ToolCall } from "../models/tool.js";
import type { FlowMetadata } from "../models/flow-metadata.js";
import { redact } from "../errors.js";

export const REQUEST_USER_ACTION_MAX_TITLE_LENGTH = 40;
export const REQUEST_USER_ACTION_DEFAULT_TIMEOUT_SECONDS = 1800;
export const REQUEST_USER_ACTION_MAX_TIMEOUT_SECONDS = 86400;
export const REQUEST_USER_ACTION_ATTENTION_KIND = "login";
export const REQUEST_USER_ACTION_UNSUPPORTED_MESSAGE =
  "当前服务未开启挂起等待功能，无法等待用户完成操作。请改为告知用户需要其本人完成登录或授权，" +
  "待用户回复已完成后再继续。";

const REQUEST_USER_ACTION_DESCRIPTION =
  "请用户本人完成一件只有本人能做的事，并暂停等待其完成，适用于登录网站、授权、扫码、输入验证码等场景。" +
  "调用后会话挂起，用户在待办里确认「已完成，继续」后你会收到通过的结果并继续执行；" +
  "用户选择「放弃」时返回错误。能自己完成的事情不要使用本工具；" +
  "可以截图或用 ask_user 展示二维码让用户扫码时，优先用那种方式。";
const REQUEST_USER_ACTION_PROPERTIES = {
  title: {
    type: "string",
    description: "待办的标题，不超过 40 字，说明需要用户做什么，例如「登录某某平台」。",
  },
  reason: {
    type: "string",
    description: "需要用户本人操作的原因，以及完成后你能继续做什么。",
  },
  url: {
    type: "string",
    description: "可选。需要用户操作的页面地址（http 或 https），用户可从待办里一键打开。",
  },
  timeout_seconds: {
    type: "number",
    description: "可选。最长等待时间（秒），默认 1800，最大 86400；超时后本次申请失效。",
  },
};

type Arguments = Readonly<Record<string, unknown>>;

/** Whether the platform can resume a suspended run; an unresolved configuration reads as false. */
export type SupportSuspend = () => Promise<boolean>;

/**
 * `request_user_action` suspends the run until the user confirms on their assistant that they
 * finished something only they can do. Without platform suspend support it fails instead of
 * freezing a session the platform cannot resume.
 */
export class RequestUserActionPlugin {
  constructor(private readonly supportSuspend: SupportSuspend) {}

  static register(manager: PluginManager, supportSuspend: SupportSuspend): void {
    const plugin = new RequestUserActionPlugin(supportSuspend);
    manager.register("request_user_action", (context, call) => plugin.request(context, call), {
      definition: toolDefinition(
        "request_user_action",
        REQUEST_USER_ACTION_DESCRIPTION,
        REQUEST_USER_ACTION_PROPERTIES,
        { required: ["title", "reason"] },
      ),
    });
  }

  async request(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult> {
    let normalized: ReturnType<typeof normalize>;
    try {
      normalized = normalize(toolCallArguments(call));
    } catch (error) {
      return ToolResult.fail(
        call.id,
        error instanceof RangeError ? error.message : "Invalid request",
      );
    }
    let supported = false;
    try {
      supported = await this.supportSuspend();
    } catch {
      supported = false;
    }
    if (!supported) {
      return ToolResult.fail(call.id, REQUEST_USER_ACTION_UNSUPPORTED_MESSAGE);
    }
    const attention: Record<string, unknown> = { kind: REQUEST_USER_ACTION_ATTENTION_KIND };
    if (normalized.url) {
      attention["url"] = normalized.url;
    }
    const result: Record<string, unknown> = { attention };
    if (context.taskId?.trim()) {
      result["correlation_id"] = context.taskId;
    }
    const deadline = new Date(Date.now() + normalized.timeoutSeconds * 1000);
    return ToolResult.suspended(call.id, {
      result,
      response: `${normalized.title}\n${normalized.reason}`,
      deadline: deadline.toISOString(),
    });
  }
}

export interface InteractionQuestion {
  readonly id: string;
  readonly prompt: string;
  readonly options?: readonly string[];
  readonly multiSelect?: boolean;
}

export interface InteractionImage {
  readonly mediaType: string;
  readonly base64Data: string;
}

export interface UserInteractionRequest {
  readonly flowId: string | undefined;
  readonly sessionId: string;
  readonly runId: string | undefined;
  readonly taskId: string | undefined;
  readonly questions: readonly InteractionQuestion[];
  readonly images: readonly InteractionImage[];
  readonly timeoutSeconds: number;
}

export interface UserInteractionResponse {
  /** Answer values per question id; an omitted question has no answers. */
  readonly answers: Readonly<Record<string, readonly string[]>>;
  readonly cancelled?: boolean;
}

/** Collects answers from the user; `signal` aborts when the run is cancelled or interrupted. */
export interface UserInteractionHandler {
  ask(request: UserInteractionRequest, signal: AbortSignal): Promise<UserInteractionResponse>;
}

const QUESTION_ID = /^[A-Za-z0-9_-]{1,64}$/;
const IMAGE_MEDIA_TYPE = /^image\/(png|jpeg|webp)$/;

/** `ask_user` asks structured questions through the injected user-interaction handler. */
export class AskUserPlugin {
  constructor(private readonly handler: UserInteractionHandler) {}

  static register(manager: PluginManager, handler: UserInteractionHandler | undefined): void {
    if (handler === undefined) {
      return;
    }
    const plugin = new AskUserPlugin(handler);
    manager.register("ask_user", (context, call) => plugin.ask(context, call), {
      definition: toolDefinition(
        "ask_user",
        "Ask structured questions through the injected user interaction handler.",
        {
          questions: { type: "array", items: { type: "object" } },
          images: { type: "array", items: { type: "object" } },
          timeout_seconds: { type: "integer" },
        },
        { required: ["questions"] },
      ),
    });
  }

  async ask(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let watcher: ReturnType<typeof setInterval> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const { questions, images, timeoutSeconds } = parseInteraction(toolCallArguments(call));
      const request: UserInteractionRequest = {
        flowId: context.flowId,
        sessionId: context.sessionId,
        runId: context.runId,
        taskId: context.taskId,
        questions,
        images,
        timeoutSeconds,
      };
      const controller = new AbortController();
      if (context.signal) {
        onAbort = () => controller.abort();
        context.signal.addEventListener("abort", onAbort, { once: true });
        if (context.signal.aborted) {
          controller.abort();
        }
      } else if (context.cancellationRequested) {
        watcher = setInterval(() => {
          if (context.cancellationRequested?.()) {
            controller.abort();
          }
        }, 50);
        watcher.unref();
      }
      const cancelled = new Promise<"cancelled">((resolve) => {
        // An already aborted signal never fires the event again.
        if (controller.signal.aborted) {
          resolve("cancelled");
          return;
        }
        controller.signal.addEventListener("abort", () => resolve("cancelled"), { once: true });
      });
      const timedOut = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), timeoutSeconds * 1000);
      });
      const outcome = await Promise.race([
        this.handler.ask(request, controller.signal).then((response) => ({ response })),
        timedOut,
        cancelled,
      ]);
      if (outcome === "timeout") {
        return ToolResult.fail(call.id, "User interaction timed out");
      }
      if (outcome === "cancelled") {
        return ToolResult.fail(call.id, "User interaction cancelled");
      }
      return ToolResult.ok(call.id, {
        cancelled: outcome.response.cancelled === true,
        answers: validateAnswers(outcome.response, questions),
      });
    } catch (error) {
      return ToolResult.fail(call.id, redact(error));
    } finally {
      clearTimeout(timer);
      clearInterval(watcher);
      if (onAbort) {
        context.signal?.removeEventListener("abort", onAbort);
      }
    }
  }
}

/** `session_context` exposes the trusted session identity and the current Flow metadata. */
export class SessionContextPlugin {
  constructor(private readonly metadataProvider: () => Promise<FlowMetadata>) {}

  static register(
    manager: PluginManager,
    metadataProvider: () => Promise<FlowMetadata>,
  ): SessionContextPlugin {
    const plugin = new SessionContextPlugin(metadataProvider);
    manager.register("session_context", (context, call) => plugin.read(context, call), {
      definition: toolDefinition(
        "session_context",
        "Read trusted session identity, subtask capabilities, and current Flow metadata.",
        {},
      ),
    });
    return plugin;
  }

  async read(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult> {
    try {
      const metadata = await this.metadataProvider();
      return ToolResult.ok(call.id, {
        flow_id: context.flowId,
        session_id: context.sessionId,
        run_id: context.runId,
        task_id: context.taskId,
        message_id: context.messageId,
        request_mode: context.requestMode,
        capabilities: structuredClone({ ...(context.capabilities ?? {}) }),
        allowed_tools: [...(context.allowedTools ?? [])].sort(),
        flow_metadata: metadata.raw,
      });
    } catch (error) {
      return ToolResult.fail(call.id, redact(error));
    }
  }
}

function normalize(args: Arguments): {
  readonly title: string;
  readonly reason: string;
  readonly url: string;
  readonly timeoutSeconds: number;
} {
  const title = interactionText(args, "title");
  if (!title) {
    throw new RangeError("title不能为空");
  }
  if (title.length > REQUEST_USER_ACTION_MAX_TITLE_LENGTH) {
    throw new RangeError(`title 不能超过 ${REQUEST_USER_ACTION_MAX_TITLE_LENGTH} 字`);
  }
  const reason = interactionText(args, "reason");
  if (!reason) {
    throw new RangeError("reason不能为空");
  }
  const url = interactionText(args, "url");
  if (url) {
    let valid = !/\s/.test(url);
    if (valid) {
      try {
        const parsed = new URL(url);
        valid =
          (parsed.protocol === "http:" || parsed.protocol === "https:") && Boolean(parsed.hostname);
      } catch {
        valid = false;
      }
    }
    if (!valid) {
      throw new RangeError("url 必须是完整的 http 或 https 地址");
    }
  }
  let timeoutSeconds = REQUEST_USER_ACTION_DEFAULT_TIMEOUT_SECONDS;
  const timeout = args["timeout_seconds"];
  if (timeout !== undefined && timeout !== null) {
    if (
      typeof timeout !== "number" ||
      !Number.isFinite(timeout) ||
      timeout < 1 ||
      timeout > REQUEST_USER_ACTION_MAX_TIMEOUT_SECONDS
    ) {
      throw new RangeError(timeoutMessage());
    }
    timeoutSeconds = Math.floor(timeout);
  }
  return { title, reason, url, timeoutSeconds };
}

function timeoutMessage(): string {
  return `timeout_seconds 须为 1 到 ${REQUEST_USER_ACTION_MAX_TIMEOUT_SECONDS} 之间的秒数`;
}

function parseInteraction(args: Arguments): {
  readonly questions: readonly InteractionQuestion[];
  readonly images: readonly InteractionImage[];
  readonly timeoutSeconds: number;
} {
  const rawQuestions = args["questions"];
  if (!Array.isArray(rawQuestions) || rawQuestions.length < 1 || rawQuestions.length > 10) {
    throw new RangeError("ask_user requires 1 to 10 questions");
  }
  const questions: InteractionQuestion[] = [];
  const identifiers = new Set<string>();
  for (const item of rawQuestions) {
    if (!isRecord(item)) {
      throw new RangeError("Invalid question");
    }
    const id = item["id"];
    const prompt = item["prompt"];
    if (
      typeof id !== "string" ||
      !QUESTION_ID.test(id) ||
      identifiers.has(id) ||
      typeof prompt !== "string" ||
      prompt.trim().length < 1 ||
      prompt.trim().length > 4000
    ) {
      throw new RangeError("Invalid or duplicate question");
    }
    identifiers.add(id);
    const options = item["options"] ?? [];
    if (!Array.isArray(options) || options.length > 20) {
      throw new RangeError("Too many question options");
    }
    if (options.some((value) => typeof value !== "string" || value.length > 500)) {
      throw new RangeError("Question option is too long");
    }
    questions.push({
      id,
      prompt: prompt.trim(),
      options: options as string[],
      multiSelect: item["multi_select"] === true,
    });
  }
  const rawImages = args["images"] ?? [];
  if (!Array.isArray(rawImages) || rawImages.length > 4) {
    throw new RangeError("Too many interaction images");
  }
  const images: InteractionImage[] = [];
  let imageCharacters = 0;
  for (const item of rawImages) {
    if (!isRecord(item)) {
      throw new RangeError("Unsupported interaction image");
    }
    const mediaType = item["media_type"];
    const data = item["base64_data"];
    if (
      typeof mediaType !== "string" ||
      !IMAGE_MEDIA_TYPE.test(mediaType) ||
      typeof data !== "string" ||
      !data.trim()
    ) {
      throw new RangeError("Unsupported interaction image");
    }
    imageCharacters += data.length;
    if (imageCharacters > 2_000_000) {
      throw new RangeError("Interaction images are too large");
    }
    images.push({ mediaType, base64Data: data });
  }
  const timeout = args["timeout_seconds"] ?? 300;
  if (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout < 1 || timeout > 1800) {
    throw new RangeError("Invalid interaction timeout");
  }
  return { questions, images, timeoutSeconds: timeout };
}

function validateAnswers(
  response: UserInteractionResponse,
  questions: readonly InteractionQuestion[],
): Record<string, string[]> {
  const validIds = new Set(questions.map((question) => question.id));
  const answers: Record<string, string[]> = {};
  let characters = 0;
  for (const [id, values] of Object.entries(response.answers)) {
    if (!validIds.has(id) || values.length > 20) {
      throw new RangeError("Interaction response contains an unknown question or too many answers");
    }
    const normalized: string[] = [];
    for (const value of values) {
      if (typeof value !== "string" || value.length > 4000) {
        throw new RangeError("Interaction answer exceeds the length limit");
      }
      characters += value.length;
      if (characters > 64_000) {
        throw new RangeError("Interaction response is too large");
      }
      normalized.push(value);
    }
    answers[id] = normalized;
  }
  return answers;
}

function interactionText(args: Arguments, key: string): string {
  const value = args[key];
  if (typeof value === "string") {
    return value.trim();
  }
  if (typeof value === "boolean") {
    return String(value);
  }
  return typeof value === "number" && Number.isFinite(value) ? String(value) : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
