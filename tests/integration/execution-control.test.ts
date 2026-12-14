import { afterEach, beforeEach, expect, it } from "vitest";
import {
  SessionConflictError,
  SessionState,
  TaiyiAgent,
  type AgentSession,
  type ResumableCheckpoint,
  type StreamEvent,
} from "../../src/index.js";
import {
  buildAgentOptions,
  consume,
  createWorkspace,
  errorEvents,
  ExecutionRecorder,
  removeWorkspace,
  textOf,
} from "./support/agent.js";
import { describeIntegration, timeBudgetMs } from "./support/env.js";

const LONG_PROMPT = "请写一篇六千字、二十章的长文，只输出正文，不要使用任何工具。";

// Port of Python tests/integration/test_execution_control.py (plan 8.3 #4). Needs a backend
// with resumable checkpoints; fails explicitly when the run finishes before the pause lands.
describeIntegration("8.3 #4 execution control", () => {
  let workspace: string;
  const agents: TaiyiAgent[] = [];

  beforeEach(() => {
    workspace = createWorkspace();
  });

  afterEach(async () => {
    await Promise.all(agents.splice(0).map((agent) => agent.close()));
    removeWorkspace(workspace);
  });

  function createAgent(recorder: ExecutionRecorder): TaiyiAgent {
    const agent = new TaiyiAgent(
      buildAgentOptions(workspace, { toolHooks: [recorder], enableBuiltinTools: false }),
    );
    agents.push(agent);
    return agent;
  }

  async function pauseOnFirstText(session: AgentSession): Promise<void> {
    let requested = false;
    const pauseOnce = async (event: StreamEvent): Promise<void> => {
      if (!requested && event.messageText !== undefined) {
        requested = true;
        try {
          await session.pause();
        } catch (error) {
          if (!(error instanceof SessionConflictError)) {
            throw error;
          }
        }
      }
    };
    const events = await consume(session, session.chat(LONG_PROMPT), { onEvent: pauseOnce });
    if (session.state !== SessionState.PAUSED) {
      throw new Error(
        `PAUSE_TOO_LATE: session ended as ${session.state} with ${textOf(events).length} characters`,
      );
    }
  }

  async function checkpointFor(
    agent: TaiyiAgent,
    session: AgentSession,
  ): Promise<ResumableCheckpoint> {
    const runId = session.runContext.runId;
    const checkpoints = await agent.execution.listResumable({
      flowId: agent.options.flowId,
      sessionId: session.sessionId,
    });
    const checkpoint = checkpoints.find((item) => item.runId === runId);
    if (checkpoint === undefined) {
      throw new Error(`No resumable checkpoint for run ${runId ?? ""}`);
    }
    return checkpoint;
  }

  it("resumes on the same run while retry and repeat create new runs", async () => {
    const recorder = new ExecutionRecorder();
    const agent = createAgent(recorder);
    const session = agent.createSession();
    await pauseOnFirstText(session);
    const pausedRun = session.runContext.runId;

    const resumedEvents = await consume(
      session,
      await session.resume(await checkpointFor(agent, session)),
    );

    expect(errorEvents(resumedEvents)).toEqual([]);
    expect(session.runContext.runId).toBe(pausedRun);
    expect([SessionState.DONE, SessionState.IDLE]).toContain(session.state);
    expect(recorder.duplicated()).toEqual([]);

    const retried = session.retry();
    await consume(session, retried);
    const retryRun = session.runContext.runId;
    expect(retryRun).not.toBe(pausedRun);

    await consume(session, await session.repeat());
    expect(session.runContext.runId).not.toBe(pausedRun);
    expect(session.runContext.runId).not.toBe(retryRun);
    expect(recorder.duplicated()).toEqual([]);
  });

  it("attaches as a pure replay without executing tools", async () => {
    const recorder = new ExecutionRecorder();
    const agent = createAgent(recorder);
    const session = agent.createSession();
    await pauseOnFirstText(session);
    const pausedRun = session.runContext.runId;
    const before = recorder.snapshot();

    await consume(session, session.attach());

    expect(session.runContext.runId).toBe(pausedRun);
    expect(recorder.snapshot()).toEqual(before);
  });

  it("refuses a second parallel resume of the same checkpoint", async () => {
    const recorder = new ExecutionRecorder();
    const agent = createAgent(recorder);
    const session = agent.createSession();
    await pauseOnFirstText(session);
    const checkpoint = await checkpointFor(agent, session);

    const first = await session.resume(checkpoint);
    await expect(session.resume(checkpoint)).rejects.toBeInstanceOf(SessionConflictError);

    await consume(session, first, { budgetMs: timeBudgetMs() * 2 });
  });
});
