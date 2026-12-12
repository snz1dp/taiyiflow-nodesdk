import { afterEach, describe, expect, it } from "vitest";

import {
  ApiError,
  ConfigurationError,
  NOOP_LOGGER,
  PlatformTaskReporter,
  ReportConflictError,
  RestClient,
  TaskCancelledError,
  TaskDetachedError,
  TaskExecutor,
  TaskTimeoutError,
  TransportError,
  type Logger,
  type ScheduleStatusReport,
  type TaskControl,
  type TaskReporter,
} from "../../src/index.js";
import {
  callsAs,
  replyJson,
  sequence,
  startApi,
  type Api,
  type ApiHandler,
} from "../support/api.js";
import { TaskDispatch } from "../../src/collaboration/models.js";
import type { JsonValue } from "../../src/transport/json.js";

// Ported from Python test_worker_tasks_coverage.py and the executor cases of test_cancel_contract.py.
const TASKS = "/api/v1/agents/client/collaborations";

function task(extra: Record<string, unknown> = {}): TaskDispatch {
  return TaskDispatch.fromPayload(
    {
      task_id: "task-1",
      task_kind: "collaboration",
      version: 1,
      flow_id: "flow",
      input_value: "hi",
      ...extra,
    },
    "task",
  );
}

function scheduleTask(extra: Record<string, unknown> = {}): TaskDispatch {
  return TaskDispatch.fromPayload(
    { schedule_id: "sched-1", run_record_id: "run-1", version: 1, ...extra },
    "schedule",
  );
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class Recorder implements TaskReporter {
  readonly events: string[] = [];
  runningGate: Promise<void> | undefined;
  failTimeoutOnce = false;
  failCancelledOnce = false;

  async running(task: TaskDispatch, progress?: JsonValue): Promise<void> {
    this.events.push(`running:${progress === undefined ? "" : JSON.stringify(progress)}`);
    await this.runningGate;
  }

  async success(_task: TaskDispatch, result: JsonValue): Promise<void> {
    this.events.push(`success:${JSON.stringify(result)}`);
  }

  async failure(_task: TaskDispatch, error: string): Promise<void> {
    this.events.push(`failed:${error}`);
  }

  async timeout(_task: TaskDispatch, error: string, durationMs: number): Promise<void> {
    if (this.failTimeoutOnce) {
      this.failTimeoutOnce = false;
      throw new TransportError("offline");
    }
    this.events.push(`timeout:${error}:${durationMs}`);
  }

  async cancelled(_task: TaskDispatch, cancelRequestId: string): Promise<void> {
    if (this.failCancelledOnce) {
      this.failCancelledOnce = false;
      throw new TransportError("offline");
    }
    this.events.push(`cancelled:${cancelRequestId}`);
  }
}

class RecorderWithoutTimeout implements TaskReporter {
  readonly events: string[] = [];

  async running(): Promise<void> {
    this.events.push("running");
  }

  async success(): Promise<void> {
    this.events.push("success");
  }

  async failure(_task: TaskDispatch, error: string): Promise<void> {
    this.events.push(`failed:${error}`);
  }

  async cancelled(): Promise<void> {
    this.events.push("cancelled");
  }
}

class FakeControl implements TaskControl {
  readonly calls: string[] = [];
  invalidated = false;
  failCancel = false;

  async pause(): Promise<void> {
    this.calls.push("pause");
  }

  async resume(): Promise<void> {
    this.calls.push("resume");
  }

  async cancel(): Promise<void> {
    this.calls.push("cancel");
    if (this.failCancel) {
      throw new Error("control cancel failed");
    }
  }

  invalidate(): void {
    this.invalidated = true;
  }
}

function abortOnly(task: TaskDispatch, _progress: unknown, signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

describe("TaskExecutor", () => {
  it("reports running then success and never re-executes a duplicate dispatch", async () => {
    let calls = 0;
    const reporter = new Recorder();
    const executor = new TaskExecutor(
      {
        execute: () => {
          calls += 1;
          return { ok: true };
        },
      },
      reporter,
    );
    const first = await executor.run(task());
    expect(first).toEqual({
      task_id: "task-1",
      status: "success",
      result: { ok: true },
      error: undefined,
    });
    const again = await executor.run(task());
    expect(again.status).toBe("success");
    expect(calls).toBe(1);
    expect(reporter.events).toEqual(["running:", 'success:{"ok":true}']);
  });

  it("re-executes a higher version after a terminal outcome", async () => {
    let calls = 0;
    const executor = new TaskExecutor({ execute: () => ({ call: ++calls }) }, new Recorder());
    await executor.run(task({ version: 1 }));
    const result = await executor.run(task({ version: 2 }));
    expect(calls).toBe(2);
    expect(result.result).toEqual({ call: 2 });
  });

  it("reports progress as a running update", async () => {
    const reporter = new Recorder();
    const executor = new TaskExecutor(
      {
        execute: async (_task, progress) => {
          await progress({ step: 1 });
          return null;
        },
      },
      reporter,
    );
    await executor.run(task());
    expect(reporter.events).toEqual(["running:", 'running:{"step":1}', "success:null"]);
  });

  it("turns a handler error into a redacted failure", async () => {
    const reporter = new Recorder();
    const executor = new TaskExecutor(
      {
        execute: () => {
          throw new Error("__TOKEN__=super-secret-value failed");
        },
      },
      reporter,
    );
    const result = await executor.run(task());
    expect(result.status).toBe("failed");
    expect(result.error).toBe("__TOKEN__=*** failed");
    expect(reporter.events).toEqual(["running:", "failed:__TOKEN__=*** failed"]);
  });

  it("reports a TaskCancelledError as cancelled and a TaskTimeoutError with its duration", async () => {
    const cancelled = new Recorder();
    const cancelExecutor = new TaskExecutor(
      {
        execute: () => {
          throw new TaskCancelledError("stopped");
        },
      },
      cancelled,
    );
    expect((await cancelExecutor.run(task())).status).toBe("cancelled");
    expect(cancelled.events).toEqual(["running:", "cancelled:"]);

    const timedOut = new Recorder();
    const timeoutExecutor = new TaskExecutor(
      {
        execute: () => {
          throw new TaskTimeoutError("任务执行超时", 1500);
        },
      },
      timedOut,
    );
    const result = await timeoutExecutor.run(task({ task_id: "task-2" }));
    expect(result.status).toBe("timeout");
    expect(timedOut.events).toEqual(["running:", "timeout:任务执行超时:1500"]);
  });

  it("falls back to failure for a timeout when the reporter has no timeout channel", async () => {
    const reporter = new RecorderWithoutTimeout();
    const executor = new TaskExecutor(
      {
        execute: () => {
          throw new TaskTimeoutError("任务执行超时", 1500);
        },
      },
      reporter,
    );
    expect((await executor.run(task())).status).toBe("timeout");
    expect(reporter.events).toEqual(["running", "failed:任务执行超时"]);
  });

  it("remembers a cancel that arrives before the dispatch and refuses to start", async () => {
    let calls = 0;
    const reporter = new Recorder();
    const executor = new TaskExecutor(
      {
        execute: () => {
          calls += 1;
          return null;
        },
      },
      reporter,
    );
    expect(await executor.cancel({ taskId: "task-1", version: 0, cancelRequestId: "req-1" })).toBe(
      true,
    );
    const result = await executor.run(task());
    expect(result.status).toBe("cancelled");
    expect(calls).toBe(0);
    expect(reporter.events).toEqual(["cancelled:req-1"]);
  });

  it("does not let an older pending cancel block a newer dispatch", async () => {
    let calls = 0;
    const executor = new TaskExecutor(
      {
        execute: () => {
          calls += 1;
          return null;
        },
      },
      new Recorder(),
    );
    await executor.cancel({ taskId: "task-1", version: 1, cancelRequestId: "stale" });
    const result = await executor.run(task({ version: 2 }));
    expect(result.status).toBe("success");
    expect(calls).toBe(1);
  });

  it("rejects a stale cancel version and an unknown task id", async () => {
    const release = deferred<null>();
    const executor = new TaskExecutor({ execute: () => release.promise }, new Recorder());
    const running = executor.run(task({ version: 3 }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await executor.cancel({ taskId: "task-1", version: 2, cancelRequestId: "old" })).toBe(
      false,
    );
    expect(await executor.cancel({ taskId: " ", version: 2, cancelRequestId: "blank" })).toBe(
      false,
    );
    release.resolve(null);
    expect((await running).status).toBe("success");
  });

  it("is idempotent for a repeated cancel and false once terminal", async () => {
    const executor = new TaskExecutor({ execute: abortOnly }, new Recorder());
    const running = executor.run(task());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await executor.cancel({ taskId: "task-1", version: 0, cancelRequestId: "req-1" })).toBe(
      true,
    );
    expect((await running).status).toBe("cancelled");
    expect(await executor.cancel({ taskId: "task-1", version: 0, cancelRequestId: "req-1" })).toBe(
      true,
    );
    expect(await executor.cancel({ taskId: "task-1", version: 0, cancelRequestId: "req-2" })).toBe(
      true,
    );

    const finished = new TaskExecutor({ execute: () => null }, new Recorder());
    await finished.run(task({ task_id: "task-2" }));
    expect(await finished.cancel({ taskId: "task-2", version: 0, cancelRequestId: "late" })).toBe(
      false,
    );
  });

  it("never starts the handler for a cancel that lands during the running report", async () => {
    let calls = 0;
    const reporter = new Recorder();
    const gate = deferred<void>();
    reporter.runningGate = gate.promise;
    const release = deferred<null>();
    const executor = new TaskExecutor(
      {
        execute: () => {
          calls += 1;
          return release.promise;
        },
      },
      reporter,
    );
    const running = executor.run(task());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await executor.cancel({ taskId: "task-1", version: 0, cancelRequestId: "req-1" })).toBe(
      true,
    );
    gate.resolve();
    expect((await running).status).toBe("cancelled");
    expect(calls).toBe(0);
    expect(reporter.events).toEqual(["running:", "cancelled:req-1"]);
  });

  it("cancels a running task through its control and the abort signal", async () => {
    const reporter = new Recorder();
    const control = new FakeControl();
    const executor = new TaskExecutor(
      {
        execute: async (current, _progress, signal) => {
          await executor.registerControl(current, control);
          return abortOnly(current, _progress, signal);
        },
      },
      reporter,
    );
    const running = executor.run(task());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await executor.cancel({ taskId: "task-1", version: 0, cancelRequestId: "req-1" })).toBe(
      true,
    );
    expect((await running).status).toBe("cancelled");
    expect(control.calls).toEqual(["cancel"]);
    expect(reporter.events).toEqual(["running:", "cancelled:req-1"]);
  });

  it("abandons a handler that ignores the abort signal", async () => {
    const reporter = new Recorder();
    const executor = new TaskExecutor(
      { execute: () => new Promise<JsonValue>(() => {}) },
      reporter,
    );
    const running = executor.run(task());
    await new Promise((resolve) => setTimeout(resolve, 20));
    await executor.cancel({ taskId: "task-1", version: 0, cancelRequestId: "req-1" });
    expect((await running).status).toBe("cancelled");
    expect(reporter.events).toEqual(["running:", "cancelled:req-1"]);
  });

  it("still reports cancelled when the control cannot cancel the run", async () => {
    const control = new FakeControl();
    control.failCancel = true;
    const reporter = new Recorder();
    const executor = new TaskExecutor(
      {
        execute: async (current, _progress, signal) => {
          await executor.registerControl(current, control);
          return abortOnly(current, _progress, signal);
        },
      },
      reporter,
    );
    const running = executor.run(task());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await executor.cancel({ taskId: "task-1", version: 0, cancelRequestId: "req-1" })).toBe(
      true,
    );
    expect((await running).status).toBe("cancelled");
    expect(control.calls).toEqual(["cancel"]);
    expect(reporter.events).toEqual(["running:", "cancelled:req-1"]);
  });

  it("invalidates a control registered for another task object or after a terminal state", async () => {
    const other = new FakeControl();
    const own = new FakeControl();
    let current: TaskDispatch | undefined;
    const executor = new TaskExecutor(
      {
        execute: async (runningTask) => {
          current = runningTask;
          await executor.registerControl(task(), other);
          await executor.registerControl(runningTask, own);
          return null;
        },
      },
      new Recorder(),
    );
    await executor.run(task());
    expect(other.invalidated).toBe(true);
    expect(own.invalidated).toBe(false);
    executor.unregisterControl(current!, own);
    expect(own.invalidated).toBe(true);

    const late = new FakeControl();
    await executor.registerControl(current!, late);
    expect(late.invalidated).toBe(true);
  });

  it("detaches locally without reporting a terminal status", async () => {
    const reporter = new Recorder();
    const seen: unknown[] = [];
    const executor = new TaskExecutor(
      {
        execute: (_task, _progress, signal) =>
          new Promise<JsonValue>((_resolve, reject) => {
            signal.addEventListener("abort", () => {
              seen.push(signal.reason);
              reject(signal.reason);
            });
          }),
      },
      reporter,
    );
    const running = executor.run(task());
    await new Promise((resolve) => setTimeout(resolve, 20));
    await executor.detachAll();
    expect((await running).status).toBe("report_unknown");
    expect(seen[0]).toBeInstanceOf(TaskDetachedError);
    expect(reporter.events).toEqual(["running:"]);
  });

  it("cancels schedule runs on shutdown with a prefixed cancel_request_id", async () => {
    const reporter = new Recorder();
    const executor = new TaskExecutor({ execute: abortOnly }, reporter);
    const running = executor.run(scheduleTask());
    await new Promise((resolve) => setTimeout(resolve, 20));
    await executor.cancelAll("shutdown");
    expect((await running).status).toBe("cancelled");
    expect(reporter.events).toEqual(["running:", "cancelled:shutdown:schedule:run-1"]);
  });

  it("refuses a schedule run cancelled before its dispatch", async () => {
    let calls = 0;
    const reporter = new Recorder();
    const executor = new TaskExecutor(
      {
        execute: () => {
          calls += 1;
          return null;
        },
      },
      reporter,
    );
    expect(await executor.scheduleCancel({ runRecordId: "run-1", cancelRequestId: "req-1" })).toBe(
      true,
    );
    expect(await executor.scheduleCancel({ runRecordId: " ", cancelRequestId: "req-2" })).toBe(
      false,
    );
    expect((await executor.run(scheduleTask())).status).toBe("cancelled");
    expect(calls).toBe(0);
    expect(reporter.events).toEqual(["cancelled:req-1"]);
  });

  it("requires run_record_id for a schedule task", () => {
    const executor = new TaskExecutor({ execute: () => null }, new Recorder());
    expect(() => executor.prepare(TaskDispatch.fromPayload({ task_id: "" }, "schedule"))).toThrow(
      ConfigurationError,
    );
  });

  it("keeps a failed timeout report pending and flushes it without re-executing", async () => {
    let calls = 0;
    const reporter = new Recorder();
    reporter.failTimeoutOnce = true;
    const executor = new TaskExecutor(
      {
        execute: () => {
          calls += 1;
          throw new TaskTimeoutError("任务执行超时", 1500);
        },
      },
      reporter,
    );
    expect((await executor.run(task())).status).toBe("report_unknown");
    await executor.flushUnknownReports();
    expect(executor.stateOfTaskId("task-1")).toBe("timeout");
    expect(calls).toBe(1);
    expect(reporter.events).toEqual(["running:", "timeout:任务执行超时:1500"]);
  });

  it("flushes a failed cancelled report after the connection is ready", async () => {
    const reporter = new Recorder();
    reporter.failCancelledOnce = true;
    const executor = new TaskExecutor(
      {
        execute: () => {
          throw new TaskCancelledError();
        },
      },
      reporter,
    );
    expect((await executor.run(task())).status).toBe("report_unknown");
    await executor.flushUnknownReports();
    expect(executor.stateOfTaskId("task-1")).toBe("cancelled");
    expect(reporter.events).toEqual(["running:", "cancelled:"]);
  });

  it("evicts the oldest terminal record at capacity", async () => {
    let calls = 0;
    const executor = new TaskExecutor({ execute: () => ({ call: ++calls }) }, new Recorder(), {
      registryCapacity: 2,
    });
    for (const id of ["task-1", "task-2", "task-3"]) {
      await executor.run(task({ task_id: id }));
    }
    expect(executor.registrySize).toBe(2);
    expect(executor.stateOfTaskId("task-1")).toBeUndefined();
    expect(executor.stateOfTaskId("task-3")).toBe("success");
  });

  it("rejects a non-positive capacity and a full live registry", async () => {
    expect(
      () => new TaskExecutor({ execute: () => null }, new Recorder(), { registryCapacity: 0 }),
    ).toThrow(ConfigurationError);
    const release = deferred<JsonValue>();
    const executor = new TaskExecutor({ execute: () => release.promise }, new Recorder(), {
      registryCapacity: 1,
    });
    const running = executor.run(task());
    const refused = await executor.run(task({ task_id: "task-2" }));
    expect(refused.status).toBe("queued");
    release.resolve(null);
    expect((await running).status).toBe("success");
    expect(executor.registrySize).toBe(1);
  });

  it("drops a rejected reservation from the registry", () => {
    const executor = new TaskExecutor({ execute: () => null }, new Recorder());
    const reservation = executor.prepare(task());
    expect(reservation.accepted).toBe(true);
    executor.reject(reservation);
    expect(executor.registrySize).toBe(0);
  });

  it("warns when the pending cancel registry overflows", async () => {
    const warnings: string[] = [];
    const logger: Logger = { ...NOOP_LOGGER, warn: (message) => warnings.push(message) };
    const executor = new TaskExecutor({ execute: () => null }, new Recorder(), {
      registryCapacity: 1,
      logger,
    });
    await executor.cancel({ taskId: "task-1", version: 0, cancelRequestId: "a" });
    await executor.cancel({ taskId: "task-2", version: 0, cancelRequestId: "b" });
    expect(warnings[0]).toContain("evicting oldest cancel for task:task-1");
    // The evicted cancel no longer blocks its task.
    expect((await executor.run(task())).status).toBe("success");
  });

  it("reconciles platform snapshots and ignores stale versions", () => {
    const executor = new TaskExecutor({ execute: () => null }, new Recorder());
    executor.reconcile({ task_id: "task-1", status: "success", version: 3 });
    executor.reconcile({ id: "task-2", status: "offline" });
    executor.reconcile({ task_id: "task-3", status: "timeout" });
    executor.reconcile({ task_id: "task-4", status: "cancelled" });
    executor.reconcile({ task_id: "task-5", status: "running" });
    executor.reconcile({ task_id: "task-6", status: "mystery" });
    executor.reconcile({ status: "success" });
    executor.reconcile({ run_record_id: "run-1", status: "failed" });
    expect(executor.stateOfTaskId("task-1")).toBe("success");
    expect(executor.stateOfTaskId("task-2")).toBe("failed");
    expect(executor.stateOfTaskId("task-3")).toBe("timeout");
    expect(executor.stateOfTaskId("task-4")).toBe("cancelled");
    expect(executor.stateOfTaskId("task-5")).toBe("report_unknown");
    expect(executor.stateOfTaskId("task-6")).toBeUndefined();
    expect(executor.stateOf(scheduleTask())).toBe("failed");
    executor.reconcile({ task_id: "task-1", status: "failed", version: 2 });
    expect(executor.stateOfTaskId("task-1")).toBe("success");
    executor.reconcile({ task_id: "task-1", status: "failed", version: 3 });
    expect(executor.stateOfTaskId("task-1")).toBe("failed");
    expect(executor.registrySize).toBe(6);
  });

  it("completes an adopted task exactly once without executing it", async () => {
    let calls = 0;
    const reporter = new Recorder();
    const executor = new TaskExecutor(
      {
        execute: () => {
          calls += 1;
          return null;
        },
      },
      reporter,
    );
    expect(await executor.completeAdopted(task(), { adopted: true })).toBe("success");
    expect(await executor.completeAdopted(task(), { again: true })).toBe("success");
    expect(await executor.completeAdopted(task({ task_id: "task-2" }), undefined, "boom")).toBe(
      "failed",
    );
    expect(calls).toBe(0);
    expect(reporter.events).toEqual(['success:{"adopted":true}', "failed:boom"]);
  });
});

describe("PlatformTaskReporter", () => {
  const open: Api[] = [];

  afterEach(async () => {
    for (const api of open.splice(0)) {
      await api.close();
    }
  });

  async function start(
    routes: Readonly<Record<string, ApiHandler>>,
  ): Promise<PlatformTaskReporter> {
    // A path-only key answers every method on that path.
    const keyed: Record<string, ApiHandler> = {};
    for (const [key, handler] of Object.entries(routes)) {
      if (key.includes(" ") || key === "default") {
        keyed[key] = handler;
        continue;
      }
      for (const method of ["GET", "PATCH", "POST", "DELETE"]) {
        keyed[`${method} ${key}`] = handler;
      }
    }
    const api = await startApi(keyed);
    open.push(api);
    return new PlatformTaskReporter(new RestClient(api.url, { apiKey: "secret" }));
  }

  const snapshot = (value: unknown): ApiHandler => replyJson(value);

  function transitionHandlers(statuses: unknown[], patches: unknown[]): ApiHandler {
    const get = sequence(statuses.map(snapshot));
    const patch = sequence(patches.map((body) => replyJson(body)));
    return (call, response) => (call.method === "GET" ? get : patch)(call, response);
  }

  it("sends running with the version guard", async () => {
    const reporter = await start({
      [`${TASKS}/task-1`]: transitionHandlers([{ status: "acknowledged", version: 7 }], [{}]),
    });
    await reporter.running(task());
    const { get, patch } = callsAs(open[0]!, "get", "patch");
    expect(patch.json).toEqual({ status: "running", expected_version: 7 });
    expect(patch.url.pathname).toBe(`${TASKS}/task-1`);
    expect(get.method).toBe("GET");
  });

  it("sends progress as status_payload only", async () => {
    const reporter = await start({
      [`${TASKS}/task-1`]: transitionHandlers([{ status: "running", version: 7 }], [{}]),
    });
    await reporter.running(task(), { step: 1 });
    expect(callsAs(open[0]!, "get", "patch").patch.json).toEqual({
      status_payload: { step: 1 },
      expected_version: 7,
    });
  });

  it("sends acknowledged and success with a wrapped non-object result", async () => {
    const reporter = await start({
      [`${TASKS}/task-1`]: transitionHandlers(
        [
          { status: "dispatched", version: 2 },
          { status: "acknowledged", version: 3 },
        ],
        [{}, {}],
      ),
    });
    await reporter.acknowledged(task());
    await reporter.success(task(), "text");
    const calls = open[0]!.calls;
    expect(calls[1]!.json).toEqual({ status: "acknowledged", expected_version: 2 });
    expect(calls[3]!.json).toEqual({
      status: "success",
      result_payload: { result: "text" },
      expected_version: 3,
    });
  });

  it("sends the failure message", async () => {
    const reporter = await start({
      [`${TASKS}/task-1`]: transitionHandlers([{ status: "running" }], [{}]),
    });
    await reporter.failure(task(), "boom");
    expect(callsAs(open[0]!, "get", "patch").patch.json).toEqual({
      status: "failed",
      error_message: "boom",
    });
  });

  it("skips the update when the platform already shows the same terminal outcome", async () => {
    const reporter = await start({
      [`${TASKS}/task-1`]: snapshot({ status: "success", result_payload: { a: 1 } }),
    });
    await reporter.success(task(), { a: 1 });
    await reporter.success(task(), { b: 2 }).catch(() => undefined);
    expect(open[0]!.calls.map((call) => call.method)).toEqual(["GET", "GET"]);
  });

  it("raises a conflict for a task already in another terminal status", async () => {
    const reporter = await start({ [`${TASKS}/task-1`]: snapshot({ status: "failed" }) });
    await expect(reporter.success(task(), { a: 1 })).rejects.toBeInstanceOf(ReportConflictError);
  });

  it("retries once after a 409 and gives up after a second one", async () => {
    const retried = await start({
      [`${TASKS}/task-1`]: (call, response) => {
        if (call.method === "GET") {
          replyJson({ status: "running", version: 2 })(call, response);
        } else if (open[0]!.calls.filter((item) => item.method === "PATCH").length === 1) {
          replyJson({ detail: "conflict" }, 409)(call, response);
        } else {
          replyJson({})(call, response);
        }
      },
    });
    await retried.success(task(), { a: 1 });
    expect(open[0]!.calls.filter((call) => call.method === "PATCH")).toHaveLength(2);

    const stubborn = await start({
      [`${TASKS}/task-1`]: (call, response) =>
        call.method === "GET"
          ? replyJson({ status: "running", version: 2 })(call, response)
          : replyJson({ detail: "conflict" }, 409)(call, response),
    });
    const failure = await stubborn.success(task(), { a: 1 }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiError);
    expect((failure as ApiError).status).toBe(409);
    expect(open[1]!.calls.filter((call) => call.method === "PATCH")).toHaveLength(2);
  });

  it("requires a task id and an object snapshot", async () => {
    const reporter = await start({ default: snapshot([]) });
    await expect(reporter.running(task({ task_id: " " }))).rejects.toBeInstanceOf(
      ConfigurationError,
    );
    await expect(reporter.running(task())).rejects.toThrow(
      "Platform task snapshot must be an object",
    );
    expect(open[0]!.calls.map((call) => call.method)).toEqual(["GET"]);
  });

  it("confirms cancelled over the WS sender without a PATCH", async () => {
    const sent: unknown[] = [];
    const reporter = await start({
      [`${TASKS}/task-1`]: snapshot({ status: "running", version: 4 }),
    });
    reporter.setCancelledStatusSender((...args) => {
      sent.push(args);
      return Promise.resolve();
    });
    await reporter.cancelled(task(), "req-1");
    expect(sent).toEqual([["task-1", "req-1", 4]]);
    expect(open[0]!.calls.map((call) => call.method)).toEqual(["GET"]);
  });

  it("short-circuits when the snapshot is already cancelled", async () => {
    const reporter = await start({
      [`${TASKS}/task-1`]: snapshot({ status: "cancelled", cancel_request_id: "req-1" }),
    });
    reporter.setCancelledFeedbackIdentity("client-1", "device-1");
    await reporter.cancelled(task(), "req-1");
    expect(open[0]!.calls.map((call) => call.method)).toEqual(["GET"]);
  });

  it("prefers REST feedback and verifies the settled status", async () => {
    const reporter = await start({
      [`${TASKS}/task-1`]: sequence([
        replyJson({ status: "running", version: 4 }),
        replyJson({ status: "cancelled", cancel_request_id: "req-1" }),
      ]),
      [`POST ${TASKS}/task-1/feedback`]: replyJson({}),
    });
    reporter.setCancelledFeedbackIdentity("client-1", "device-1");
    reporter.setCancelledStatusSender(() => Promise.reject(new Error("WS must not be used")));
    await reporter.cancelled(task(), "req-1");
    const { get, feedback, verify } = callsAs(open[0]!, "get", "feedback", "verify");
    expect(feedback.method).toBe("POST");
    expect(feedback.url.pathname).toBe(`${TASKS}/task-1/feedback`);
    expect(feedback.json).toEqual({
      status: "cancelled",
      client_id: "client-1",
      device_id: "device-1",
      status_payload: { cancel_request_id: "req-1" },
      expected_version: 4,
      event: "status",
    });
    expect(get.method).toBe("GET");
    expect(verify.method).toBe("GET");
  });

  it.each([
    ["rejected with 403", 403, false],
    ["accepted but not settled", 200, true],
  ])("falls back to the WS sender when REST feedback is %s", async (_name, status, accepted) => {
    const sent: unknown[] = [];
    const reporter = await start({
      [`${TASKS}/task-1`]: sequence([
        replyJson({ status: "running", version: 4 }),
        replyJson(accepted ? { status: "running", version: 4 } : {}),
      ]),
      [`POST ${TASKS}/task-1/feedback`]: replyJson({ detail: "forbidden" }, status as number),
    });
    reporter.setCancelledFeedbackIdentity("client-1", "device-1");
    reporter.setCancelledStatusSender((...args) => {
      sent.push(args);
      return Promise.resolve();
    });
    await reporter.cancelled(task(), "req-1");
    expect(sent).toEqual([["task-1", "req-1", 4]]);
  });

  it("raises after a second feedback conflict and for 401", async () => {
    const conflicting = await start({
      [`${TASKS}/task-1`]: snapshot({ status: "running", version: 4 }),
      [`POST ${TASKS}/task-1/feedback`]: replyJson({ detail: "conflict" }, 409),
    });
    conflicting.setCancelledFeedbackIdentity("client-1", "device-1");
    conflicting.setCancelledStatusSender(() => Promise.reject(new Error("WS must not be used")));
    const conflict = await conflicting.cancelled(task(), "req-1").catch((error: unknown) => error);
    expect(conflict).toBeInstanceOf(ApiError);
    expect(open[0]!.calls.filter((call) => call.method === "POST")).toHaveLength(2);

    const unauthorized = await start({
      [`${TASKS}/task-1`]: snapshot({ status: "running", version: 4 }),
      [`POST ${TASKS}/task-1/feedback`]: replyJson({ detail: "unauthorized" }, 401),
    });
    unauthorized.setCancelledFeedbackIdentity("client-1", "device-1");
    unauthorized.setCancelledStatusSender(() => Promise.resolve());
    const auth = await unauthorized.cancelled(task(), "req-1").catch((error: unknown) => error);
    expect(auth).toBeInstanceOf(ApiError);
    expect((auth as ApiError).status).toBe(401);
  });

  it("raises without a sender, and a sender failure stops at the next settled snapshot", async () => {
    const bare = await start({ [`${TASKS}/task-1`]: snapshot({ status: "running" }) });
    await expect(bare.cancelled(task(), "req-1")).rejects.toThrow(TransportError);
    await expect(bare.cancelled(task(), "req-1")).rejects.toThrow("no sender wired");

    let attempts = 0;
    const sender = await start({
      [`${TASKS}/task-1`]: sequence([
        replyJson({ status: "running" }),
        replyJson({ status: "cancelled", cancel_request_id: "req-1" }),
      ]),
    });
    sender.setCancelledStatusSender(() => {
      attempts += 1;
      return Promise.reject(new TransportError("socket closed"));
    });
    await expect(sender.cancelled(task(), "req-1")).rejects.toThrow("socket closed");
    await sender.cancelled(task(), "req-1");
    expect(attempts).toBe(1);
  });

  it("refuses to report cancelled over a task in another terminal status", async () => {
    const reporter = await start({ [`${TASKS}/task-1`]: snapshot({ status: "success" }) });
    await expect(reporter.cancelled(task(), "req-1")).rejects.toBeInstanceOf(ReportConflictError);
  });

  it("matches the top-level cancel_request_id before the nested one", async () => {
    const reporter = await start({
      [`${TASKS}/task-1`]: sequence([
        replyJson({
          status: "cancelled",
          cancel_request_id: "other",
          status_payload: { cancel_request_id: "req-1" },
        }),
        replyJson({
          status: "cancelled",
          cancel_request_id: "",
          status_payload: { cancel_request_id: "req-1" },
        }),
      ]),
    });
    // The top-level value wins, so a mismatch is a conflict, not a match.
    await expect(reporter.cancelled(task(), "req-1")).rejects.toBeInstanceOf(ReportConflictError);
    await reporter.cancelled(task(), "req-1");
  });

  it("routes every schedule status over the WS sender only", async () => {
    const reports: ScheduleStatusReport[] = [];
    const reporter = await start({});
    reporter.setScheduleStatusSender((report) => {
      reports.push(report);
      return Promise.resolve();
    });
    const current = scheduleTask();
    await reporter.acknowledged(current);
    await reporter.running(current);
    await reporter.success(current, { output: "ok" });
    await reporter.failure(current, "boom");
    await reporter.timeout(current, "slow", 1500);
    await reporter.cancelled(current, "req-1");
    expect(reports.map((report) => report.status)).toEqual([
      "running",
      "running",
      "success",
      "failed",
      "timeout",
      "cancelled",
    ]);
    expect(reports[2]).toMatchObject({
      scheduleId: "sched-1",
      runRecordId: "run-1",
      result: { output: "ok" },
    });
    expect(reports[3]).toMatchObject({ error: "boom" });
    expect(reports[4]).toMatchObject({ error: "slow", durationMs: 1500 });
    expect(reports[5]).toMatchObject({ cancelRequestId: "req-1" });
    expect(open[0]!.calls).toHaveLength(0);
  });

  it("surfaces a failed schedule WS send without a REST fallback", async () => {
    const reporter = await start({});
    reporter.setScheduleStatusSender(() => Promise.reject(new TransportError("socket closed")));
    await expect(reporter.success(scheduleTask(), { a: 1 })).rejects.toThrow("socket closed");
    expect(open[0]!.calls).toHaveLength(0);
  });

  it("reports schedules over REST when no sender is wired", async () => {
    const reporter = await start({
      [`/api/v1/agents/client/schedules/runs/run-1/report`]: replyJson({}),
    });
    await reporter.timeout(scheduleTask(), "slow", 1500);
    const report = callsAs(open[0]!, "report").report;
    expect(report.method).toBe("POST");
    expect(report.json).toEqual({ status: "timeout", error_message: "slow", duration_ms: 1500 });
  });

  it("requires run_record_id for schedule reports", async () => {
    const reporter = await start({});
    await expect(
      reporter.running(TaskDispatch.fromPayload({ schedule_id: "sched-1" }, "schedule")),
    ).rejects.toBeInstanceOf(ConfigurationError);
  });
});
