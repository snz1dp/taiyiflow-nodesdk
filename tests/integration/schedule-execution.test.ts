// Node-original cases: the Python SDK has no real-platform test for plan 8.3 #8.
// Scenario steps are ported from Python's offline tests; each test names its source.
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  AgentSessionTaskHandler,
  type AgentSession,
  CollaborationPlugin,
  PermissionPolicy,
  PlatformTaskReporter,
  ScheduleRoute,
  ScheduleTools,
  scheduleRecordsList,
  SessionState,
  TaiyiAgent,
  TaskDispatch,
  TaskExecutor,
  TaskExecutionState,
  ToolCall,
  type ScheduleStatusReport,
  type TaskReporter,
  type TaskRunResult,
  type ToolExecutionHook,
  ToolResult,
  TransportError,
} from "../../src/index.js";
import {
  buildAgentOptions,
  createWorkspace,
  removeWorkspace,
  settings,
  startCollaboration,
  waitUntil,
  type AgentOverrides,
} from "./support/agent.js";
import { describeIntegration, timeBudgetMs } from "./support/env.js";

const MARKER = "TAIYIFLOW_SCHEDULE_MARKER";
const RUN_LEAD_MS = 15_000;
const CANCEL_REQUEST_ID = "it-schedule-cancel-1";
const FINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  "success",
  "failed",
  "timeout",
  "cancelled",
]);
const LONG_PROMPT = "请从 1 数到 400，每个数字单独一行，完整输出，不要省略，也不要解释。";

/** The allow-listed interpreter is the test runner's own Node binary. */
function commandOf(script: string): string {
  return `"${process.execPath}" -e "${script}"`;
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function scheduleTask(
  prompt: string,
  init: { readonly timeoutSeconds?: number; readonly requestMode?: string } = {},
): TaskDispatch {
  return TaskDispatch.fromPayload(
    {
      schedule_id: "schedule-local",
      run_record_id: `run-${randomUUID()}`,
      name: "it-schedule",
      prompt,
      request_mode: init.requestMode ?? "command",
      flow_id: settings().flowId,
      session_id: "",
      timeout_seconds: init.timeoutSeconds ?? 60,
    },
    "schedule",
  );
}

interface ReportEntry {
  readonly status: string;
  readonly error: string | undefined;
  readonly durationMs: number | undefined;
  readonly cancelRequestId: string | undefined;
}

/** Local TaskReporter that records every report in call order. */
class RecordingReporter implements TaskReporter {
  readonly reports: ReportEntry[] = [];

  constructor(private readonly order: string[] = []) {}

  get statuses(): string[] {
    return this.reports.map((entry) => entry.status);
  }

  private push(entry: ReportEntry): void {
    this.reports.push(entry);
    this.order.push(`report:${entry.status}`);
  }

  async running(): Promise<void> {
    this.push({
      status: "running",
      error: undefined,
      durationMs: undefined,
      cancelRequestId: undefined,
    });
  }

  async success(): Promise<void> {
    this.push({
      status: "success",
      error: undefined,
      durationMs: undefined,
      cancelRequestId: undefined,
    });
  }

  async failure(_task: TaskDispatch, error: string): Promise<void> {
    this.push({ status: "failed", error, durationMs: undefined, cancelRequestId: undefined });
  }

  async timeout(_task: TaskDispatch, error: string, durationMs: number): Promise<void> {
    this.push({ status: "timeout", error, durationMs, cancelRequestId: undefined });
  }

  async cancelled(_task: TaskDispatch, cancelRequestId: string): Promise<void> {
    this.push({
      status: "cancelled",
      error: undefined,
      durationMs: undefined,
      cancelRequestId,
    });
  }
}

/**
 * Records the tool-chain order. `started` holds the call ids that passed permission and the
 * before hooks (so reached the plugin); `successes` those whose plugin result succeeded.
 */
class OrderHook implements ToolExecutionHook {
  readonly started: string[] = [];
  readonly successes: string[] = [];

  constructor(private readonly order: string[]) {}

  before(_sessionId: string, call: ToolCall): ToolCall {
    this.order.push(`before:${call.name}`);
    this.started.push(call.id);
    return call;
  }

  after(_sessionId: string, call: ToolCall, result: ToolResult): undefined {
    this.order.push(`after:${call.name}`);
    if (result.success) {
      this.successes.push(call.id);
    }
    return undefined;
  }
}

/** Wraps `createSession` so server-side cancels and local interrupts are counted. */
function trackSessions(agent: TaiyiAgent): {
  readonly all: AgentSession[];
  interrupts: () => number;
  readonly cancels: string[];
} {
  const all: AgentSession[] = [];
  const interrupts: string[] = [];
  const cancels: string[] = [];
  const createSession = agent.createSession.bind(agent);
  agent.createSession = (init) => {
    const session = createSession(init);
    all.push(session);
    const cancel = session.cancel.bind(session);
    session.cancel = async () => {
      cancels.push(session.sessionId);
      return cancel();
    };
    const interrupt = session.interrupt.bind(session);
    session.interrupt = async () => {
      interrupts.push(session.sessionId);
      return interrupt();
    };
    return session;
  };
  return { all, interrupts: () => interrupts.length, cancels };
}

async function sendScheduleReport(
  collaboration: CollaborationPlugin,
  report: ScheduleStatusReport,
): Promise<void> {
  const { scheduleId, runRecordId } = report;
  let sent: boolean;
  if (report.status === "success") {
    sent = await collaboration.sendScheduleResult(scheduleId, runRecordId, report.result);
  } else if (report.status === "failed") {
    sent = await collaboration.sendScheduleError(
      scheduleId,
      runRecordId,
      report.error ?? "Task execution failed",
    );
  } else {
    sent = await collaboration.sendScheduleStatus(scheduleId, runRecordId, report.status, {
      durationMs: report.durationMs,
      cancelRequestId: report.cancelRequestId,
    });
  }
  if (!sent) {
    throw new TransportError(
      `Collaboration WS unavailable; schedule report ${report.status} pending`,
    );
  }
}

async function runRecordOf(
  agent: TaiyiAgent,
  scheduleId: string,
  runRecordId: string,
): Promise<Readonly<Record<string, unknown>> | undefined> {
  const records = scheduleRecordsList(await agent.schedules.runs(scheduleId, { limit: 20 }));
  return records.map((item) => asRecord(item)).find((item) => item?.["id"] === runRecordId);
}

interface PlatformRunInit {
  readonly prompt: string;
  readonly timeoutSeconds: number;
  readonly whileRunning?: (task: TaskDispatch) => Promise<void>;
}

interface PlatformRun {
  readonly schedule: Readonly<Record<string, unknown>>;
  readonly task: TaskDispatch;
  readonly outcome: TaskRunResult;
  readonly reports: readonly ScheduleStatusReport[];
  readonly record: Readonly<Record<string, unknown>>;
}

/**
 * Creates a one-shot schedule routed to this client, waits for the platform to dispatch it over
 * the collaboration socket, executes it through `handler` and waits for the terminal run record.
 * The schedule and its run records are deleted afterwards.
 */
async function runPlatformSchedule(
  agent: TaiyiAgent,
  collaboration: CollaborationPlugin,
  handler: AgentSessionTaskHandler,
  init: PlatformRunInit,
): Promise<PlatformRun> {
  const tools = new ScheduleTools(agent.rest, ScheduleRoute.worker(agent.clientId, agent.deviceId));
  const name = `it-schedule-${randomUUID()}`;
  const created = await tools.create(
    {
      sessionId: "schedule-it",
      requestMode: "agent",
      flowId: agent.options.flowId,
      workspace: agent.workspace,
    },
    ToolCall.fromWire({
      id: `create-${name}`,
      name: "schedule_create",
      arguments: {
        name,
        schedule_type: "once",
        run_at: new Date(Date.now() + RUN_LEAD_MS).toISOString(),
        request_mode: "command",
        prompt: init.prompt,
        timeout_seconds: init.timeoutSeconds,
      },
    }),
  );
  if (!created.success) {
    throw new Error(`schedule_create failed: ${created.error}`);
  }
  const schedule = asRecord(created.result);
  const scheduleId = String(schedule?.["id"] ?? "");
  if (!schedule || !scheduleId) {
    throw new Error("schedule_create returned no schedule id");
  }
  const reports: ScheduleStatusReport[] = [];
  const reporter = new PlatformTaskReporter(agent.rest).setScheduleStatusSender(async (report) => {
    reports.push(report);
    await sendScheduleReport(collaboration, report);
  });
  const executor = new TaskExecutor(handler, reporter);
  const dispatched: TaskDispatch[] = [];
  collaboration
    .onTaskDispatch((task) => {
      dispatched.push(task);
      return true;
    })
    .onScheduleCancel(async (cancel) => {
      await executor.scheduleCancel({
        runRecordId: cancel.runRecordId,
        cancelRequestId: cancel.cancelRequestId,
      });
    });
  try {
    const isMine = (task: TaskDispatch): boolean => task.scheduleId === scheduleId;
    if (!(await waitUntil(() => dispatched.some(isMine), timeBudgetMs()))) {
      throw new Error(
        `The platform never dispatched schedule ${scheduleId} to this client's collaboration socket`,
      );
    }
    const task = dispatched.find(isMine);
    if (!task) {
      throw new Error(`Dispatch of schedule ${scheduleId} vanished`);
    }
    const running = executor.run(task);
    if (init.whileRunning) {
      if (!(await waitUntil(() => reports.some((item) => item.status === "running")))) {
        throw new Error("The running report was never sent");
      }
      await init.whileRunning(task);
    }
    const outcome = await running;
    const isFinal = async (): Promise<boolean> => {
      const status = (await runRecordOf(agent, scheduleId, task.runRecordId))?.["status"];
      return typeof status === "string" && FINAL_RUN_STATUSES.has(status);
    };
    if (!(await waitUntil(isFinal, timeBudgetMs()))) {
      throw new Error(`Run record ${task.runRecordId} never reached a terminal status`);
    }
    const record = await runRecordOf(agent, scheduleId, task.runRecordId);
    if (!record) {
      throw new Error(`Run record ${task.runRecordId} is not listed`);
    }
    return { schedule, task, outcome, reports, record };
  } finally {
    await agent.schedules.delete(scheduleId);
  }
}

describeIntegration("8.3 #8 schedule execution", () => {
  let workspace: string;
  const agents: TaiyiAgent[] = [];
  const plugins: CollaborationPlugin[] = [];
  const handlers: AgentSessionTaskHandler[] = [];

  beforeEach(() => {
    workspace = createWorkspace();
  });

  afterEach(async () => {
    await Promise.all(plugins.splice(0).map((plugin) => plugin.close()));
    await Promise.all(handlers.splice(0).map((handler) => handler.close()));
    await Promise.all(agents.splice(0).map((agent) => agent.close()));
    removeWorkspace(workspace);
  });

  function createAgent(overrides: AgentOverrides = {}): TaiyiAgent {
    const agent = new TaiyiAgent(buildAgentOptions(workspace, overrides));
    agents.push(agent);
    return agent;
  }

  function createHandler(agent: TaiyiAgent): AgentSessionTaskHandler {
    const handler = new AgentSessionTaskHandler(() => agent);
    handlers.push(handler);
    return handler;
  }

  async function connect(agent: TaiyiAgent): Promise<CollaborationPlugin> {
    const plugin = await startCollaboration(agent);
    plugins.push(plugin);
    return plugin;
  }

  // Port of Python test_schedule_execution.py::test_schedule_command_runs_through_shell_tool_chain
  // plus the executor's running-before-handler rule (test_task_executor.py).
  it("reports running, then runs an allow-listed command through the shell tool chain", async () => {
    const order: string[] = [];
    const hook = new OrderHook(order);
    const agent = createAgent({
      allowedShellCommands: [process.execPath],
      permissionPolicy: PermissionPolicy.AUTO,
      toolHooks: [hook],
    });
    const reporter = new RecordingReporter(order);
    const executor = new TaskExecutor(createHandler(agent), reporter);

    const outcome = await executor.run(
      scheduleTask(commandOf(`process.stdout.write('${MARKER}')`)),
    );

    expect(order).toEqual([
      "report:running",
      "before:shell_exec",
      "after:shell_exec",
      "report:success",
    ]);
    expect(outcome.status).toBe(TaskExecutionState.SUCCESS);
    const result = asRecord(outcome.result);
    expect(result?.["exit_code"]).toBe(0);
    expect(JSON.stringify(result?.["output"])).toContain(MARKER);
    expect(typeof result?.["duration_ms"]).toBe("number");
    expect(hook.started).toHaveLength(1);
    expect(hook.successes).toHaveLength(1);
  });

  // Port of Python test_schedule_execution.py::test_schedule_command_whitelist_and_guard_apply.
  it("fails a command that is not allow-listed or is refused by the guard without running a process", async () => {
    const hook = new OrderHook([]);
    const agent = createAgent({
      allowedShellCommands: [process.execPath],
      permissionPolicy: PermissionPolicy.AUTO,
      toolHooks: [hook],
    });
    const reporter = new RecordingReporter();
    const executor = new TaskExecutor(createHandler(agent), reporter);

    const guarded = await executor.run(scheduleTask("rm -rf /"));
    const unlisted = await executor.run(scheduleTask("ls -la"));

    expect(guarded.status).toBe(TaskExecutionState.FAILED);
    expect(guarded.error).toContain("危险");
    expect(unlisted.status).toBe(TaskExecutionState.FAILED);
    expect(unlisted.error).toContain("whitelist");
    expect(hook.started).toHaveLength(1);
    expect(hook.successes).toEqual([]);
    expect(reporter.statuses).toEqual(["running", "failed", "running", "failed"]);
  });

  // Port of Python test_schedule_execution.py::test_schedule_timeout_interrupts_locally_and_reports_timeout.
  it("interrupts locally and reports timeout once timeout_seconds is exceeded", async () => {
    const agent = createAgent();
    const tracked = trackSessions(agent);
    const reporter = new RecordingReporter();
    const executor = new TaskExecutor(createHandler(agent), reporter);
    const task = scheduleTask(LONG_PROMPT, { timeoutSeconds: 3, requestMode: "agent" });

    try {
      const outcome = await executor.run(task);
      const interrupts = tracked.interrupts();

      expect(outcome.status).toBe(TaskExecutionState.TIMEOUT);
      expect(outcome.error).toContain("超时");
      expect(interrupts).toBeGreaterThanOrEqual(1);
      expect(tracked.cancels).toEqual([]);
      expect(tracked.all.map((session) => session.state)).toEqual([SessionState.INTERRUPTED]);
      expect(reporter.statuses).toEqual(["running", "timeout"]);
      expect(reporter.reports[1]?.error).toContain("超时");
      expect(reporter.reports[1]?.durationMs).toBeGreaterThan(0);
    } finally {
      await Promise.allSettled(tracked.all.map((session) => session.cancel()));
    }
  });

  // Port of Python test_collaboration.py::test_schedule_cancel_push_and_redelivery_dedupe
  // (the executor treats a repeated cancel_request_id as idempotent) and test_task_executor.py.
  it("ends a running command as cancelled once and ignores repeated cancels", async () => {
    const hook = new OrderHook([]);
    const agent = createAgent({
      allowedShellCommands: [process.execPath],
      permissionPolicy: PermissionPolicy.AUTO,
      toolHooks: [hook],
    });
    const reporter = new RecordingReporter();
    const executor = new TaskExecutor(createHandler(agent), reporter);
    const task = scheduleTask(commandOf("setTimeout(() => {}, 5000)"));

    const running = executor.run(task);
    if (!(await waitUntil(() => reporter.statuses.includes("running")))) {
      throw new Error("The running report was never sent");
    }
    const first = await executor.scheduleCancel({
      runRecordId: task.runRecordId,
      cancelRequestId: CANCEL_REQUEST_ID,
    });
    const outcome = await running;
    const repeated = await executor.scheduleCancel({
      runRecordId: task.runRecordId,
      cancelRequestId: CANCEL_REQUEST_ID,
    });
    const otherId = await executor.scheduleCancel({
      runRecordId: task.runRecordId,
      cancelRequestId: `${CANCEL_REQUEST_ID}-again`,
    });
    const again = await executor.run(task);

    expect(first).toBe(true);
    expect(outcome.status).toBe(TaskExecutionState.CANCELLED);
    expect(repeated).toBe(true);
    expect(otherId).toBe(true);
    expect(again.status).toBe(TaskExecutionState.CANCELLED);
    expect(hook.started).toHaveLength(1);
    expect(reporter.statuses).toEqual(["running", "cancelled"]);
    expect(reporter.reports[1]?.cancelRequestId).toBe(CANCEL_REQUEST_ID);
  });

  // Node-original: schedule routing to this client's worker connection, command mode and the
  // success report over the collaboration WS (Python covers routing offline in test_schedule_tools.py).
  it("runs a schedule routed to this client in command mode and reports success", async () => {
    const agent = createAgent({
      allowedShellCommands: [process.execPath],
      permissionPolicy: PermissionPolicy.AUTO,
    });
    const collaboration = await connect(agent);

    const run = await runPlatformSchedule(agent, collaboration, createHandler(agent), {
      prompt: commandOf(`process.stdout.write('${MARKER}')`),
      timeoutSeconds: 60,
    });

    expect(run.schedule["client_type"]).toBe("cli");
    expect(run.schedule["target_client_id"]).toBe(agent.clientId);
    expect(run.schedule["target_device_id"]).toBe(agent.deviceId);
    expect(run.task.requestMode).toBe("command");
    expect(run.reports.map((item) => item.status)).toEqual(["running", "success"]);
    expect(run.outcome.status).toBe(TaskExecutionState.SUCCESS);
    expect(run.record["status"]).toBe("success");
    expect(JSON.stringify(run.record["result_payload"])).toContain(MARKER);
  });

  // Node-original: the `timeout` terminal status of plan 4.10 on a real run record. As in the
  // Python SDK, a command-mode timeout report carries neither the measured duration nor the error
  // text, so the platform record holds the status alone.
  it("reports timeout for a schedule command that outlives timeout_seconds", async () => {
    const agent = createAgent({
      allowedShellCommands: [process.execPath],
      permissionPolicy: PermissionPolicy.AUTO,
    });
    const collaboration = await connect(agent);

    const run = await runPlatformSchedule(agent, collaboration, createHandler(agent), {
      prompt: commandOf("setTimeout(() => {}, 20000)"),
      timeoutSeconds: 2,
    });

    expect(run.reports.map((item) => item.status)).toEqual(["running", "timeout"]);
    expect(run.outcome.status).toBe(TaskExecutionState.TIMEOUT);
    expect(run.outcome.error).toContain("超时");
    expect(run.record["status"]).toBe("timeout");
  });

  // Node-original: the platform-side cancel of a running record ends as `cancelled` with the
  // cancel_request_id, fed through the collaboration push and the executor's scheduleCancel.
  it("ends a running schedule as cancelled after a platform cancel request", async () => {
    const agent = createAgent({
      allowedShellCommands: [process.execPath],
      permissionPolicy: PermissionPolicy.AUTO,
    });
    const collaboration = await connect(agent);

    const run = await runPlatformSchedule(agent, collaboration, createHandler(agent), {
      prompt: commandOf("setTimeout(() => {}, 5000)"),
      timeoutSeconds: 60,
      whileRunning: async (task) => {
        await agent.rest.post(
          `/api/v1/agents/client/schedules/runs/${encodeURIComponent(task.runRecordId)}/cancel`,
          { request_id: CANCEL_REQUEST_ID },
        );
      },
    });

    expect(run.reports.map((item) => item.status)).toEqual(["running", "cancelled"]);
    expect(run.reports[1]?.cancelRequestId).toBe(CANCEL_REQUEST_ID);
    expect(run.outcome.status).toBe(TaskExecutionState.CANCELLED);
    expect(run.record["status"]).toBe("cancelled");
    expect(run.record["cancel_request_id"]).toBe(CANCEL_REQUEST_ID);
  });
});
