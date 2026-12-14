// Port of Python tests/integration/test_collaboration.py (plan 8.3 #6). The worker joins with the
// agentbot credential from TAIYIFLOW_IT_WORKER_CREDENTIAL and the test dispatches a remote_task to it
// over REST; TAIYIFLOW_IT_WORKER_ID fixes the worker id and TAIYIFLOW_IT_RESTART_OBSERVE_SECONDS
// defaults to 20.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  Ability,
  DigitalWorker,
  PlatformTaskReporter,
  RestClient,
  TaiyiAgent,
  WorkerAuth,
  WorkerIdentity,
  type DigitalWorkerInit,
  type ProgressReporter,
  type TaskDispatch,
  type TaskReporter,
  type WorkerTaskHandler,
} from "../../src/index.js";
import {
  buildAgentOptions,
  createWorkspace,
  removeWorkspace,
  waitUntil,
  workerSettings,
} from "./support/agent.js";
import { describeIntegration, envValue } from "./support/env.js";

const NO_TASK =
  "No task completed within the time budget; dispatch a collaboration task to the worker and rerun";
const TERMINAL: ReadonlySet<string> = new Set(["success", "failure", "cancelled"]);
const PLATFORM_STATUS: Readonly<Record<string, string>> = {
  success: "success",
  failure: "failed",
  cancelled: "cancelled",
};

type TaskOutput = Awaited<ReturnType<WorkerTaskHandler["execute"]>>;
type TaskProgress = Parameters<ProgressReporter>[0];

class Journal implements WorkerTaskHandler, TaskReporter {
  readonly events: [kind: string, taskId: string][] = [];

  constructor(
    private readonly platform: TaskReporter,
    private readonly rest: RestClient,
  ) {}

  async execute(task: TaskDispatch, progress: ProgressReporter): Promise<TaskOutput> {
    this.events.push(["execute", task.taskId]);
    await progress({ stage: "it-handler" });
    return { task_id: task.taskId, handled: true };
  }

  async running(task: TaskDispatch, progress?: TaskProgress): Promise<void> {
    await this.platform.running(task, progress);
    this.events.push(["running", task.taskId]);
  }

  async success(task: TaskDispatch, result: TaskOutput): Promise<void> {
    await this.platform.success(task, result);
    this.events.push(["success", task.taskId]);
  }

  async failure(task: TaskDispatch, error: string): Promise<void> {
    await this.platform.failure(task, error);
    this.events.push(["failure", task.taskId]);
  }

  async cancelled(task: TaskDispatch, cancelRequestId: string): Promise<void> {
    await this.platform.cancelled(task, cancelRequestId);
    this.events.push(["cancelled", task.taskId]);
  }

  close(): void {
    this.rest.close();
  }

  completed(): string[] {
    return [...new Set(this.events.filter(([kind]) => TERMINAL.has(kind)).map(([, id]) => id))];
  }
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function textField(value: unknown, field: string): string | undefined {
  const item = record(value)[field];
  return typeof item === "string" && item.trim() ? item : undefined;
}

describeIntegration("8.3 #6 collaboration task", () => {
  let workspace: string;
  let stateDir: string;
  const workers: DigitalWorker[] = [];
  const agents: TaiyiAgent[] = [];
  const directories: string[] = [];

  beforeEach(() => {
    workspace = createWorkspace();
    stateDir = createWorkspace();
    directories.push(workspace, stateDir);
  });

  afterEach(async () => {
    await Promise.all(workers.splice(0).map((worker) => worker.close()));
    await Promise.all(agents.splice(0).map((agent) => agent.close()));
    for (const directory of directories.splice(0)) {
      removeWorkspace(directory);
    }
  });

  function phase(workerId: string): { worker: DigitalWorker; journal: Journal } {
    const { baseUrl, apiKey } = workerSettings();
    const rest = new RestClient(baseUrl, { apiKey });
    const journal = new Journal(new PlatformTaskReporter(rest), rest);
    const init: DigitalWorkerInit = {
      baseUrl,
      auth: WorkerAuth.apiKey(apiKey),
      workspace,
      identity: new WorkerIdentity(workerId, "taiyiflow-it-worker"),
      clientId: workerId,
      deviceId: `${workerId}-dev`,
      abilities: [Ability.files()],
      identityValidator: { validate: () => undefined },
      stateDir,
      taskHandler: journal,
      taskReporter: journal,
      enableBuiltinTools: false,
    };
    const worker = new DigitalWorker(init);
    workers.push(worker);
    return { worker, journal };
  }

  it("reports running before executing and a restart with the same state directory does not replay", async () => {
    const observeSeconds = Number(envValue("TAIYIFLOW_IT_RESTART_OBSERVE_SECONDS") ?? "20");
    const workerId =
      envValue("TAIYIFLOW_IT_WORKER_ID") ?? `node-it-worker-${randomBytes(5).toString("hex")}`;

    const first = phase(workerId);
    await first.worker.start();
    expect(first.worker.isConnected).toBe(true);

    const driverWorkspace = createWorkspace();
    directories.push(driverWorkspace);
    const driver = new TaiyiAgent(buildAgentOptions(driverWorkspace));
    agents.push(driver);
    const created = await driver.collaborationTasks.create({
      task_kind: "remote_task",
      delivery_policy: "fail_if_offline",
      target_client_id: workerId,
      command_payload: { prompt: "it-collaboration-roundtrip" },
    });
    const createdTaskId = textField(created, "id") ?? textField(created, "task_id");
    if (createdTaskId === undefined) {
      throw new Error("The platform created the collaboration task without an id");
    }
    if (!(await waitUntil(() => first.journal.completed().length > 0))) {
      throw new Error(NO_TASK);
    }

    const completed = new Set(first.journal.completed());
    for (const taskId of completed) {
      const order = first.journal.events
        .filter(([, current]) => current === taskId)
        .map(([kind]) => kind);
      expect(order.indexOf("running")).toBeGreaterThanOrEqual(0);
      expect(order.indexOf("execute")).toBeGreaterThan(order.indexOf("running"));
      expect(order.findIndex((kind) => TERMINAL.has(kind))).toBeGreaterThan(
        order.indexOf("execute"),
      );
    }
    {
      const terminal = first.journal.events.find(
        ([kind, current]) => current === createdTaskId && TERMINAL.has(kind),
      );
      const platformStatus = terminal ? PLATFORM_STATUS[terminal[0]] : undefined;
      if (platformStatus !== undefined) {
        const snapshot = await driver.collaborationTasks.get(createdTaskId);
        expect(textField(snapshot, "status")).toBe(platformStatus);
      }
    }

    await first.worker.close();
    const restarted = phase(workerId);
    await restarted.worker.start();
    expect(restarted.worker.isConnected).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, observeSeconds * 1000));

    const replayed = restarted.journal.events
      .filter(([kind]) => kind === "execute")
      .some(([, taskId]) => completed.has(taskId));
    expect(replayed).toBe(false);
  });
});
