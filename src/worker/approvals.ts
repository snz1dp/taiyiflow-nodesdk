import {
  PermissionDecision,
  type PermissionHook,
  type PermissionPolicy,
  type PermissionResult,
} from "../hooks.js";
import { ToolExecutionError } from "../errors.js";
import type { ToolCall } from "../models/tool.js";
import { PermissionGate } from "../security/gate.js";
import { PermissionSettings } from "../security/permission.js";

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
}

/** The automated policy gate must not block a tool call forever; human approval waits on the handler. */
const POLICY_EVALUATE_TIMEOUT_MS = 30_000;

export class WorkerApprovalHook {
  private readonly policy: DecisionEvaluator;
  private readonly channel: ApprovalChannel;
  private readonly approvalHandler: DecisionEvaluator | undefined;
  private readonly approvalAudit: ApprovalAudit | undefined;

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
