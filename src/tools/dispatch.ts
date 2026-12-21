import { ApprovalTimeoutError, redact } from "../errors.js";
import {
  PermissionDecision,
  decidePermission,
  isMutatingTool,
  type PermissionDecision as PermissionDecisionValue,
  type PermissionHook,
  type PermissionPolicy,
  type PermissionResult,
  type ToolExecutionHook,
} from "../hooks.js";
import { definedAttributes, endSpan, type Telemetry } from "../instrumentation.js";
import { isSuspend, type ToolCall, ToolResult } from "../models/tool.js";
import { PluginManager, type ToolExecutionContext } from "../plugins/manager.js";
import { ApprovalBroker, ApprovalSuspendedError, type Approval } from "./approval.js";

export interface DispatcherInit {
  readonly permissionPolicy?: PermissionPolicy;
  /** Decides before the per-call permission hooks; the default policy applies only without it. */
  readonly permissionHook?: PermissionHook;
  readonly permissionTimeoutMs?: number;
  readonly approvalBroker?: ApprovalBroker;
  readonly telemetry?: Telemetry;
}

export interface DispatchOptions {
  readonly toolHooks?: readonly ToolExecutionHook[];
  readonly permissionHooks?: readonly PermissionHook[];
  readonly signal?: AbortSignal;
  /**
   * The confirmation was already granted to an enclosing call (a `run_code` script), so an
   * `ask` decision resolves to `allow`; `deny` decisions still apply.
   */
  readonly preApproved?: boolean;
}

/**
 * Fixed chain: capability and request-mode gate -> permission -> before -> takeover or plugin
 * -> after. The result is always reported; the caller owns the REST report.
 */
export class ToolDispatcher {
  readonly approvals: ApprovalBroker;

  constructor(
    readonly plugins: PluginManager,
    private readonly init: DispatcherInit = {},
  ) {
    const timeout = init.permissionTimeoutMs ?? 300_000;
    if (timeout < 0) {
      throw new RangeError("permission_timeout must be non-negative");
    }
    this.approvals = init.approvalBroker ?? new ApprovalBroker();
  }

  get permissionTimeoutMs(): number {
    return this.init.permissionTimeoutMs ?? 300_000;
  }

  async dispatch(
    context: ToolExecutionContext,
    call: ToolCall,
    options: DispatchOptions = {},
  ): Promise<ToolResult> {
    const span = this.init.telemetry?.startSpan(
      "tool.execute",
      definedAttributes({
        "tool.name": call.name,
        session_id: context.sessionId,
        run_id: context.runId,
      }),
    );
    const startedAt = performance.now();
    let result: ToolResult;
    try {
      result = await this.execute(context, call, options);
    } catch (error) {
      this.init.telemetry?.recordDuration("tool_duration", performance.now() - startedAt, {
        "tool.name": call.name,
        "tool.success": false,
      });
      endSpan(span, { error });
      throw error;
    }
    const attributes = { "tool.name": call.name, "tool.success": result.success === true };
    span?.setAttribute("tool.success", attributes["tool.success"]);
    if (isSuspend(result)) {
      span?.setAttribute("tool.suspended", true);
    }
    this.init.telemetry?.recordDuration("tool_duration", performance.now() - startedAt, attributes);
    endSpan(span);
    return result;
  }

  private async execute(
    context: ToolExecutionContext,
    call: ToolCall,
    options: DispatchOptions,
  ): Promise<ToolResult> {
    const toolHooks = options.toolHooks ?? [];
    const permissionHooks = options.permissionHooks ?? [];
    if (context.allowedTools && !capabilityAllows(context.allowedTools, call.name)) {
      return ToolResult.fail(call.id, "Tool is not present in the capability snapshot");
    }
    if (
      (context.requestMode === "ask" || context.requestMode === "plan") &&
      isMutatingTool(call.name)
    ) {
      return ToolResult.fail(call.id, `Mutating tools are disabled in ${context.requestMode} mode`);
    }

    let permission: Approval;
    try {
      permission = await this.checkPermission(
        context.sessionId,
        call,
        permissionHooks,
        options.signal,
        options.preApproved === true,
      );
    } catch (error) {
      if (error instanceof ApprovalSuspendedError) {
        return ToolResult.suspended(call.id, {
          result: error.result,
          response: error.response,
          deadline: error.deadline,
        });
      }
      throw error;
    }
    if (permission.decision === PermissionDecision.DENY) {
      return ToolResult.fail(call.id, permission.reason ?? "Permission denied");
    }

    let current = call;
    for (const hook of toolHooks) {
      if (!hook.before) {
        continue;
      }
      let modified: ToolCall | undefined;
      try {
        modified = await hook.before(context.sessionId, current);
      } catch (error) {
        return ToolResult.fail(call.id, `Before hook failed: ${redact(error)}`);
      }
      if (modified === undefined) {
        return ToolResult.fail(call.id, "Tool call cancelled by before hook");
      }
      current = modified;
    }

    let result: ToolResult | undefined;
    for (const hook of toolHooks) {
      try {
        result = await hook.takeover?.(context.sessionId, current);
      } catch (error) {
        return ToolResult.fail(call.id, `Takeover hook failed: ${redact(error)}`);
      }
      if (result !== undefined) {
        break;
      }
    }
    let executed: ToolResult = result ?? (await this.plugins.execute(context, current));

    for (const hook of toolHooks) {
      try {
        const modified = await hook.after?.(context.sessionId, current, executed);
        if (modified !== undefined) {
          executed = modified;
        }
      } catch {
        // An observer must not turn a finished tool call into a failure.
      }
    }
    return executed;
  }

  private async checkPermission(
    sessionId: string,
    call: ToolCall,
    hooks: readonly PermissionHook[],
    signal: AbortSignal | undefined,
    preApproved = false,
  ): Promise<Approval> {
    const timeoutMs = this.permissionTimeoutMs;
    if (!this.init.permissionHook) {
      const approval = await this.applyDecision(
        sessionId,
        call,
        { decision: policyDecision(this.init.permissionPolicy ?? "confirm", call.name) },
        signal,
        preApproved,
      );
      if (approval.decision === PermissionDecision.DENY) {
        return approval;
      }
    }
    const all = this.init.permissionHook ? [this.init.permissionHook, ...hooks] : hooks;
    for (const hook of all) {
      let decision: PermissionResult;
      try {
        // Hooks exposing `evaluate` keep the deny reason; plain hooks only return a decision.
        decision = normalizeDecision(
          await withinTimeout(
            Promise.resolve(
              hook.evaluate ? hook.evaluate(sessionId, call) : hook.onPermission(sessionId, call),
            ),
            timeoutMs,
          ),
        );
      } catch (error) {
        if (signal?.aborted || error instanceof ApprovalSuspendedError) {
          throw error;
        }
        return {
          decision: PermissionDecision.DENY,
          reason: isTimeout(error)
            ? confirmationTimeoutMessage(call.name, timeoutMs)
            : `Permission check failed: ${redact(error)}`,
        };
      }
      const approval = await this.applyDecision(sessionId, call, decision, signal, preApproved);
      if (approval.decision === PermissionDecision.DENY) {
        return approval;
      }
    }
    return { decision: PermissionDecision.ALLOW };
  }

  private async applyDecision(
    sessionId: string,
    call: ToolCall,
    decision: PermissionResult,
    signal: AbortSignal | undefined,
    preApproved = false,
  ): Promise<Approval> {
    if (decision.decision === PermissionDecision.DENY) {
      return {
        decision: PermissionDecision.DENY,
        reason: decision.reason ?? "Permission denied by hook",
      };
    }
    if (decision.decision === PermissionDecision.ALLOW || preApproved) {
      return { decision: PermissionDecision.ALLOW };
    }
    try {
      return await this.approvals.waitFor(sessionId, call.id, this.permissionTimeoutMs, { signal });
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      return {
        decision: PermissionDecision.DENY,
        reason:
          isTimeout(error) || error instanceof ApprovalTimeoutError
            ? confirmationTimeoutMessage(call.name, this.permissionTimeoutMs)
            : redact(error),
      };
    }
  }
}

function policyDecision(policy: PermissionPolicy, toolName: string): PermissionDecisionValue {
  return decidePermission(policy, toolName);
}

function normalizeDecision(
  value: Awaited<ReturnType<PermissionHook["onPermission"]>>,
): PermissionResult {
  return typeof value === "string" ? { decision: value } : value;
}

class PermissionTimeout extends Error {}

function isTimeout(error: unknown): boolean {
  return error instanceof PermissionTimeout;
}

/** The platform dispatches client tools by bare local name; the snapshot may carry `c_local_`. */
export function capabilityAllows(allowedTools: ReadonlySet<string>, toolName: string): boolean {
  return allowedTools.has(toolName) || allowedTools.has(`c_local_${toolName}`);
}

export function confirmationTimeoutMessage(toolName: string, timeoutMs: number): string {
  const seconds = Math.floor(timeoutMs / 1000);
  const waited = seconds > 0 ? `${seconds} 秒` : `${Math.floor(timeoutMs)} 毫秒`;
  return `工具 ${toolName} 的执行确认已超时（等待用户确认超过 ${waited}），用户未及时响应。请尝试其他不需要用户确认的方案，或在用户在线时重新尝试。`;
}

function withinTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  if (timeoutMs <= 0) {
    return promise;
  }
  let timer: NodeJS.Timeout | undefined;
  const elapsed = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new PermissionTimeout("Permission check timed out")),
      timeoutMs,
    );
    timer.unref?.();
  });
  return Promise.race([promise, elapsed]).finally(() => clearTimeout(timer));
}
