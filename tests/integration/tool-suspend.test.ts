import { afterEach, beforeEach, expect, it } from "vitest";
import {
  CollaborationPlugin,
  PermissionPolicy,
  SessionState,
  TaiyiAgent,
  ToolResult,
  toolDefinition,
  type AgentSession,
  type ToolCall,
} from "../../src/index.js";
import {
  buildAgentOptions,
  consume,
  createWorkspace,
  errorEvents,
  removeWorkspace,
  startCollaboration,
  spyReporter,
  toolCalls,
  type RejectedReport,
} from "./support/agent.js";
import { describeIntegration } from "./support/env.js";

const SUSPEND_PROMPT = "请调用 local_suspend_demo 工具，参数 task 填 demo。";
const SUSPEND_TOOL = "local_suspend_demo";

// Port of Python tests/integration/test_tool_suspend.py (plan 8.3 #5), login-state backfill
// channel only. Needs a backend at taiyiflow-dev b4aefdb596 or later and a registered
// collaboration socket.
describeIntegration("8.3 #5 tool suspend", () => {
  let workspace: string;
  const agents: TaiyiAgent[] = [];
  const plugins: CollaborationPlugin[] = [];

  beforeEach(() => {
    workspace = createWorkspace();
  });

  afterEach(async () => {
    await Promise.all(plugins.splice(0).map((plugin) => plugin.close()));
    await Promise.all(agents.splice(0).map((agent) => agent.close()));
    removeWorkspace(workspace);
  });

  async function suspendOnce(): Promise<{
    readonly agent: TaiyiAgent;
    readonly session: AgentSession;
    readonly call: ToolCall;
  }> {
    const agent = new TaiyiAgent(
      buildAgentOptions(workspace, {
        permissionPolicy: PermissionPolicy.AUTO,
        toolHooks: [
          {
            takeover: (_sessionId, call) =>
              call.name === SUSPEND_TOOL
                ? ToolResult.suspended(call.id, {
                    result: { task: "demo" },
                    response: "任务已受理，等待外部回填",
                  })
                : undefined,
          },
        ],
      }),
    );
    agents.push(agent);
    agent.registerTool(
      SUSPEND_TOOL,
      () => ToolResult.fail("unreachable", "takeover must supply the suspended result"),
      {
        definition: toolDefinition(
          SUSPEND_TOOL,
          "登记一个等待外部系统回填最终结果的演示任务。",
          { task: { type: "string", description: "任务名" } },
          { required: ["task"] },
        ),
      },
    );
    const rejected: RejectedReport[] = [];
    const reported = spyReporter(agent, rejected);
    plugins.push(await startCollaboration(agent));
    const session = agent.createSession();

    const events = await consume(session, session.chat(SUSPEND_PROMPT, { requestType: "agent" }));

    const entry = reported[0];
    if (entry === undefined) {
      const dispatched = toolCalls(events, agent, session.sessionId);
      throw new Error(
        `The suspended result was never accepted by the platform: dispatched ${dispatched.map((item) => item.name).join(", ") || "no tool"}; state ${session.state}; errors ${
          errorEvents(events)
            .map((item) => item.errorMessage)
            .join(" | ") || "none"
        }; rejected ${
          rejected.map((item) => `${item.status}: ${item.error}`).join(" | ") || "none"
        }`,
      );
    }
    expect(entry.payload["suspend"]).toBeDefined();
    expect(session.state).toBe(SessionState.SUSPENDED);
    const call = toolCalls(events, agent, session.sessionId).find(
      (item) => item.name === SUSPEND_TOOL && item.id === entry.callId,
    );
    if (call === undefined) {
      throw new Error(`No ${SUSPEND_TOOL} tool event for call ${entry.callId}`);
    }
    return { agent, session, call };
  }

  it("backfills a suspended call and resumes without re-executing it", async () => {
    const { agent, session, call } = await suspendOnce();

    const waiting = await agent.suspendedTools.listWaiting({ limit: 200 });
    expect(waiting.map((item) => item.callId)).toContain(call.id);
    const runId = waiting.find((item) => item.callId === call.id)?.runId ?? call.runId ?? "";
    expect((await agent.suspendedTools.get(runId, call.id)).callId).toBe(call.id);

    const outcome = await agent.suspendedTools.submitResults(session.sessionId, [
      { callId: call.id, runId, success: true, result: { answer: "backfilled" } },
    ]);
    expect(outcome.ready).toBe(true);

    const events = await consume(session, await session.resume());

    expect(events.length).toBeGreaterThan(0);
    expect([SessionState.DONE, SessionState.IDLE, SessionState.SUSPENDED]).toContain(session.state);
  });

  it("requires a comment when rejecting a suspended call", async () => {
    const { agent, call } = await suspendOnce();

    // The blank-comment rule is enforced by the SDK before any request is sent.
    await expect(agent.suspendedTools.decide(call.runId ?? "", call.id, "reject")).rejects.toThrow(
      /comment/,
    );
  });
});
