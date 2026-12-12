import { ConfigurationError } from "../errors.js";
import { NOOP_LOGGER, type Logger } from "../logger.js";
import { redact } from "../errors.js";
import type { MaybePromise } from "../hooks.js";
import type { CollaborationPlugin } from "./client.js";

export type ScheduledTask = (signal: AbortSignal) => MaybePromise<void>;

/** Runs callbacks on the collaboration link's clock; every callback reports its own outcome. */
export class SchedulePlugin {
  private readonly collaboration: CollaborationPlugin;
  private readonly logger: Logger;
  private readonly tasks = new Map<string, Promise<void>>();
  private readonly controllers = new Map<string, AbortController>();
  private closed = false;

  constructor(collaboration: CollaborationPlugin, init: { logger?: Logger } = {}) {
    this.collaboration = collaboration;
    this.logger = init.logger ?? NOOP_LOGGER;
  }

  get taskCount(): number {
    return this.tasks.size;
  }

  /** Runs `task` every `periodMs`, starting after `initialDelayMs`; a repeated task id replaces the old one. */
  schedule(
    taskId: string,
    task: ScheduledTask,
    init: { initialDelayMs: number; periodMs: number },
  ): void {
    if (init.initialDelayMs < 0 || !(init.periodMs > 0)) {
      throw new ConfigurationError("Schedule delay must be non-negative and period positive");
    }
    const controller = this.replace(taskId);
    this.tasks.set(
      taskId,
      (async (): Promise<void> => {
        const signal = controller.signal;
        await sleep(init.initialDelayMs, signal);
        while (!signal.aborted) {
          try {
            await task(signal);
          } catch (error) {
            if (!signal.aborted) {
              this.logger.warn("Scheduled task failed", {
                taskId,
                error: errorText(error),
              });
              await this.collaboration.sendTaskError(taskId, errorText(error));
            }
          }
          await sleep(init.periodMs, signal);
        }
      })().catch(() => undefined),
    );
  }

  /** Runs `task` once after `delayMs` and reports the outcome as the task's result or error. */
  scheduleOnce(taskId: string, task: ScheduledTask, init: { delayMs: number }): void {
    if (init.delayMs < 0) {
      throw new ConfigurationError("Schedule delay must not be negative");
    }
    const controller = this.replace(taskId);
    const running: Promise<void> = (async (): Promise<void> => {
      const signal = controller.signal;
      try {
        await sleep(init.delayMs, signal);
        await task(signal);
        await this.collaboration.sendTaskResult(taskId, "completed");
      } catch (error) {
        if (!signal.aborted) {
          this.logger.warn("One-shot task failed", { taskId, error: errorText(error) });
          await this.collaboration.sendTaskError(taskId, errorText(error));
        }
      }
    })()
      .catch(() => undefined)
      .then(() => {
        // A finished one-shot task leaves the registry unless a newer one replaced it.
        if (this.tasks.get(taskId) === running) {
          this.tasks.delete(taskId);
          this.controllers.delete(taskId);
        }
      });
    this.tasks.set(taskId, running);
  }

  /** Stops the task; returns false when no such task is running. */
  cancel(taskId: string): boolean {
    const running = this.tasks.get(taskId);
    if (!running) {
      return false;
    }
    this.forget(taskId);
    return true;
  }

  /** Stops every task; safe to call more than once. */
  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    const running = [...this.tasks.values()];
    for (const taskId of [...this.tasks.keys()]) {
      this.forget(taskId);
    }
    await Promise.all(running);
  }

  private replace(taskId: string): AbortController {
    if (this.closed) {
      throw new ConfigurationError("Schedule plugin is closed");
    }
    if (!taskId.trim()) {
      throw new ConfigurationError("task_id is required");
    }
    this.forget(taskId);
    const controller = new AbortController();
    this.controllers.set(taskId, controller);
    return controller;
  }

  private forget(taskId: string): void {
    this.tasks.delete(taskId);
    this.controllers.get(taskId)?.abort();
    this.controllers.delete(taskId);
  }
}

function errorText(error: unknown): string {
  return redact(error instanceof Error ? error.message : error);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(signal.reason);
  }
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
