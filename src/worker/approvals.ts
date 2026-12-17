import {
  PermissionDecision,
  type PermissionHook,
  type PermissionPolicy,
  type PermissionResult,
} from "../hooks.js";
import { redact, ToolExecutionError } from "../errors.js";
import type { ToolCall } from "../models/tool.js";
import { PermissionGate } from "../security/gate.js";
import { PermissionSettings } from "../security/permission.js";
import { ApprovalSuspendedError } from "../tools/approval.js";

export const ApprovalChannel = { PLATFORM: "platform", LOCAL: "local" } as const;
export type ApprovalChannel = (typeof ApprovalChannel)[keyof typeof ApprovalChannel];

/** A decision evaluator: a `PermissionHook` plus the gate's `evaluate`. */
export type DecisionEvaluator = Pick<PermissionHook, "onPermission"> & {
  evaluate?(sessionId: string, toolCall: ToolCall): PermissionResult | Promise<PermissionResult>;
};

export interface ApprovalAudit {
  record(sessionId: string, toolCall: ToolCall, decision: PermissionDecision): Promise<void> | void;
}

export interface WorkerApprovalHookInit {
  readonly approvalHandler?: DecisionEvaluator;
  readonly approvalAudit?: ApprovalAudit;
  readonly approvalForwarder?: DesktopApprovalForwarder;
}

/** The automated policy gate must not block a tool call forever; human approval waits on the handler. */
const POLICY_EVALUATE_TIMEOUT_MS = 30_000;

export type SupportSuspend = () => Promise<boolean>;

export interface SuspendedCallLookup {
  get(runId: string, callId: string): Promise<{ readonly status: string }>;
}

// 挂起记录只在进程内记住；超过上限时丢弃最早的记录，避免长期运行无限增长
const MAX_FORWARDED = 1000;
const APPROVED_STATUS = "success";
const WAITING_STATUS = "waiting";
const ARGUMENTS_PREVIEW_LIMIT = 500;

/**
 * 没有配置审批 handler 时，把需要确认的工具调用挂起，交给桌面端审批面板处理。
 *
 * 挂起后平台暂停本次运行；用户在桌面端批准后平台续跑，模型会重新发起同一个工具调用，
 * 此时查到之前挂起的那次调用已通过，就放行这一次。驳回或过期则视为新的申请，再次挂起。
 */
export class DesktopApprovalForwarder {
  private readonly supportSuspend: SupportSuspend;
  private readonly suspendedCalls: SuspendedCallLookup;
  private readonly forwarded = new Map<string, { runId: string; callId: string }>();

  constructor(supportSuspend: SupportSuspend, suspendedCalls: SuspendedCallLookup) {
    this.supportSuspend = supportSuspend;
    this.suspendedCalls = suspendedCalls;
  }

  async evaluate(
    sessionId: string,
    toolCall: ToolCall,
    reason: string | undefined,
  ): Promise<PermissionResult> {
    const key = JSON.stringify([sessionId, callFingerprint(toolCall)]);
    const previous = this.forwarded.get(key);
    if (previous !== undefined) {
      const status = await this.status(previous);
      if (status === APPROVED_STATUS) {
        this.forwarded.delete(key);
        return { decision: PermissionDecision.ALLOW, reason: "Approved in the desktop approval panel" };
      }
      if (status === WAITING_STATUS) {
        return {
          decision: PermissionDecision.DENY,
          reason: "Approval is still pending in the desktop approval panel",
        };
      }
      this.forwarded.delete(key);
    }
    if (!(await this.platformSupportsSuspend())) {
      throw new ToolExecutionError(
        "Platform approval is unavailable; configure a platform-backed approval handler",
      );
    }
    this.forwarded.set(key, { runId: toolCall.runId ?? "", callId: toolCall.id });
    if (this.forwarded.size > MAX_FORWARDED) {
      this.forwarded.delete(this.forwarded.keys().next().value as string);
    }
    throw new ApprovalSuspendedError(describe(toolCall, reason));
  }

  private async platformSupportsSuspend(): Promise<boolean> {
    try {
      return await this.supportSuspend();
    } catch {
      return false;
    }
  }

  private async status(forwarded: { runId: string; callId: string }): Promise<string> {
    if (!forwarded.runId || !forwarded.callId) {
      return "";
    }
    try {
      return (await this.suspendedCalls.get(forwarded.runId, forwarded.callId)).status ?? "";
    } catch {
      return "";
    }
  }
}

function callFingerprint(toolCall: ToolCall): string {
  let args: unknown = toolCall.arguments;
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      // 保留原始字符串
    }
  }
  return JSON.stringify([toolCall.name, canonical(args)]);
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonical);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, entry]) => [key, canonical(entry)]),
  );
}

function describe(toolCall: ToolCall, reason: string | undefined): string {
  let text = `后台助理申请执行「${toolCall.name}」，批准后才会执行该操作。`;
  if (toolCall.arguments !== undefined) {
    let preview = redact(JSON.stringify(toolCall.arguments) ?? "");
    if (preview.length > ARGUMENTS_PREVIEW_LIMIT) {
      preview = `${preview.slice(0, ARGUMENTS_PREVIEW_LIMIT)}…`;
    }
    text += `\n参数：${preview}`;
  }
  if (reason) {
    text += `\n原因：${reason}`;
  }
  return text;
}

export class WorkerApprovalHook {
  private readonly policy: DecisionEvaluator;
  private readonly channel: ApprovalChannel;
  private readonly approvalHandler: DecisionEvaluator | undefined;
  private readonly approvalAudit: ApprovalAudit | undefined;
  private readonly approvalForwarder: DesktopApprovalForwarder | undefined;

  constructor(
    policy: PermissionPolicy | DecisionEvaluator,
    channel: ApprovalChannel,
    init: WorkerApprovalHookInit = {},
  ) {
    this.policy =
      typeof policy === "string" ? new PermissionGate(new PermissionSettings({ policy })) : policy;
    this.channel = channel;
    this.approvalHandler = init.approvalHandler;
    this.approvalAudit = init.approvalAudit;
    this.approvalForwarder = init.approvalForwarder;
  }

  async onPermission(sessionId: string, toolCall: ToolCall): Promise<PermissionDecision> {
    return (await this.evaluate(sessionId, toolCall)).decision;
  }

  async evaluate(sessionId: string, toolCall: ToolCall): Promise<PermissionResult> {
    const policyResult = await evaluateWithin(this.policy, sessionId, toolCall);
    if (policyResult.decision !== PermissionDecision.ASK) {
      return policyResult;
    }
    if (this.approvalHandler === undefined) {
      if (this.channel === ApprovalChannel.PLATFORM && this.approvalForwarder) {
        return this.approvalForwarder.evaluate(sessionId, toolCall, policyResult.reason);
      }
      throw new ToolExecutionError(
        this.channel === ApprovalChannel.PLATFORM
          ? "Platform approval is unavailable; configure a platform-backed approval handler"
          : "Local approval callback is not configured",
      );
    }
    if (this.channel === ApprovalChannel.LOCAL && this.approvalAudit === undefined) {
      throw new ToolExecutionError("Local approval decisions require a platform approval audit");
    }
    const result = await evaluate(this.approvalHandler, sessionId, toolCall);
    if (result.decision === PermissionDecision.ASK) {
      throw new ToolExecutionError("Approval handler must return ALLOW or DENY");
    }
    if (this.channel === ApprovalChannel.LOCAL) {
      await this.approvalAudit?.record(sessionId, toolCall, result.decision);
    }
    return result;
  }
}

async function evaluateWithin(
  evaluator: DecisionEvaluator,
  sessionId: string,
  toolCall: ToolCall,
): Promise<PermissionResult> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new ToolExecutionError(
            `Permission policy evaluation timed out after ${Math.floor(POLICY_EVALUATE_TIMEOUT_MS / 1000)}s`,
          ),
        ),
      POLICY_EVALUATE_TIMEOUT_MS,
    );
  });
  try {
    return await Promise.race([evaluate(evaluator, sessionId, toolCall), expired]);
  } finally {
    clearTimeout(timer);
  }
}

async function evaluate(
  evaluator: DecisionEvaluator,
  sessionId: string,
  toolCall: ToolCall,
): Promise<PermissionResult> {
  const result = await evaluator.onPermission(sessionId, toolCall);
  return typeof result === "string" ? { decision: result } : result;
}
