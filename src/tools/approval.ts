import { ApprovalTimeoutError, ToolExecutionError } from "../errors.js";
import type { PermissionDecision } from "../hooks.js";

export interface Approval {
  readonly decision: PermissionDecision;
  readonly reason?: string;
}

/**
 * Thrown by a permission hook when the approval is collected off-process (the desktop approval
 * panel); the dispatcher reports the call as suspended instead of failing it.
 */
export class ApprovalSuspendedError extends Error {
  constructor(
    readonly response: string,
    readonly result?: unknown,
    readonly deadline?: string,
  ) {
    super(response);
    this.name = "ApprovalSuspendedError";
  }
}

export interface ApprovalWaitOptions {
  readonly signal?: AbortSignal;
}

/**
 * Holds ASK decisions until the user approves or denies them. Every pending call belongs to
 * one session, so an interrupt denies only that session's approvals.
 */
export class ApprovalBroker {
  private readonly pending = new Map<
    string,
    { readonly sessionId: string; readonly settle: (approval: Approval) => void }
  >();

  /** Rejects with `ApprovalTimeoutError` when nobody decides within `timeoutMs` (0 waits forever). */
  waitFor(
    sessionId: string,
    callId: string,
    timeoutMs: number,
    options: ApprovalWaitOptions = {},
  ): Promise<Approval> {
    if (this.pending.has(callId)) {
      return Promise.reject(
        new ToolExecutionError(`Approval is already pending for tool call ${callId}`),
      );
    }
    return new Promise<Approval>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const onAbort = (): void => {
        cleanup();
        reject(options.signal?.reason ?? new ToolExecutionError("Approval wait cancelled"));
      };
      const cleanup = (): void => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        this.forget(callId, settle);
      };
      const settle = (approval: Approval): void => {
        cleanup();
        resolve(approval);
      };
      this.pending.set(callId, { sessionId, settle });
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          cleanup();
          reject(
            new ApprovalTimeoutError(
              `No approval decision for tool call ${callId} within ${timeoutMs}ms`,
            ),
          );
        }, timeoutMs);
        timer.unref?.();
      }
      options.signal?.addEventListener("abort", onAbort, { once: true });
      if (options.signal?.aborted) {
        onAbort();
      }
    });
  }

  /** Whether an approval request of this session is registered. */
  hasPending(sessionId: string): boolean {
    for (const pending of this.pending.values()) {
      if (pending.sessionId === sessionId) {
        return true;
      }
    }
    return false;
  }

  /** Unknown or already decided calls return `false`. */
  approve(callId: string): boolean {
    return this.complete(callId, { decision: "allow" });
  }

  deny(callId: string, reason?: string): boolean {
    const trimmed = reason?.trim();
    return this.complete(callId, {
      decision: "deny",
      reason: trimmed || "Permission denied by user",
    });
  }

  /** Denies the pending calls of one session, or of every session when omitted. */
  denyAll(reason: string, sessionId?: string): number {
    let denied = 0;
    for (const [callId, pending] of [...this.pending]) {
      if (sessionId === undefined || pending.sessionId === sessionId) {
        this.deny(callId, reason);
        denied += 1;
      }
    }
    return denied;
  }

  private complete(callId: string, approval: Approval): boolean {
    const pending = this.pending.get(callId);
    if (!pending) {
      return false;
    }
    this.pending.delete(callId);
    pending.settle(approval);
    return true;
  }

  private forget(callId: string, settle: (approval: Approval) => void): void {
    if (this.pending.get(callId)?.settle === settle) {
      this.pending.delete(callId);
    }
  }
}
