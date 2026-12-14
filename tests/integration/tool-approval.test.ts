import { afterEach, beforeEach, expect, it } from "vitest";
import {
  CollaborationPlugin,
  PermissionPolicy,
  SessionState,
  TaiyiAgent,
  ToolResult,
  toolCallArguments,
  toolDefinition,
  type StreamEvent,
  type ToolCall,
} from "../../src/index.js";
import {
  buildAgentOptions,
  consume,
  createWorkspace,
  ExecutionRecorder,
  removeWorkspace,
  settleApproval,
  startCollaboration,
  spyReporter,
  textOf,
  toolCalls,
  type AgentOverrides,
  type ReportedResult,
} from "./support/agent.js";
import { describeIntegration, timeBudgetMs } from "./support/env.js";

const WRITE_PROMPT = "请在工作区新建文件 approval-note.txt，内容写 ok，完成后告诉我。";
const APPROVAL_TIMEOUT_MS = 10_000;
// The model may retry a refused write through another channel, so every write tool is settled.
const WRITE_TOOLS: readonly string[] = [
  "write_file",
  "file_edit",
  "shell_exec",
  "execute_command",
  "bash",
  "shell",
  "document_unstructured",
  "schedule_create",
];

function requireCall(calls: readonly ToolCall[], name: string): ToolCall {
  const call = calls[0];
  if (call === undefined) {
    throw new Error(`The platform never dispatched a ${name} tool call`);
  }
  return call;
}

/** The model may issue the write more than once in a turn; every call it issued must be reported. */
function requireReportedWrites(reported: readonly ReportedResult[]): void {
  if (reported.length === 0) {
    throw new Error("No write call was reported to the platform");
  }
}

// Port of Python tests/integration/test_tool_approval.py (plan 8.3 #3). Client tools are
// dispatched only to a registered collaboration socket, hence `startCollaboration`.
describeIntegration("8.3 #3 tool approval", () => {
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

  function createAgent(overrides: AgentOverrides = {}): TaiyiAgent {
    const agent = new TaiyiAgent(buildAgentOptions(workspace, overrides));
    agents.push(agent);
    return agent;
  }

  async function connect(agent: TaiyiAgent): Promise<void> {
    plugins.push(await startCollaboration(agent));
  }

  it("reports a hook takeover result over REST", async () => {
    const recorder = new ExecutionRecorder();
    const agent = createAgent({
      permissionPolicy: PermissionPolicy.AUTO,
      toolHooks: [
        recorder,
        {
          takeover: (_sessionId, call) =>
            call.name === "local_echo"
              ? ToolResult.ok(call.id, { echo: toolCallArguments(call) })
              : undefined,
        },
      ],
    });
    agent.registerTool(
      "local_echo",
      (_context, call) => ToolResult.ok(call.id, toolCallArguments(call)),
      {
        definition: toolDefinition(
          "local_echo",
          "把收到的参数原样返回。",
          { message: { type: "string", description: "要回显的内容" } },
          { required: ["message"] },
        ),
      },
    );
    const reported = spyReporter(agent);
    await connect(agent);
    const session = agent.createSession();

    const events = await consume(
      session,
      session.chat("请调用 local_echo 工具，参数 message 填 hello。"),
    );

    const call = requireCall(
      toolCalls(events, agent, session.sessionId).filter((item) => item.name === "local_echo"),
      "local_echo",
    );
    const entry = reported.find((item) => item.callId === call.id);
    expect(entry?.payload["success"]).toBe(true);
    expect(entry?.payload["result"]).toEqual({ echo: { message: "hello" } });
    expect(recorder.executed.filter((id) => id === call.id)).toHaveLength(1);
    expect(textOf(events).trim().length).toBeGreaterThan(0);
    if (call.messageId) {
      const records = await agent.toolCallRecords.byCallId(
        agent.options.flowId ?? "",
        session.sessionId,
        call.messageId,
        call.runId,
      );
      expect(records.get(call.id)?.resultReceived).toBe(true);
    }
  });

  it("runs a write tool only after approval", async () => {
    const recorder = new ExecutionRecorder();
    const agent = createAgent({ toolHooks: [recorder] });
    const reported = spyReporter(agent);
    await connect(agent);
    const session = agent.createSession();
    const approveWrites = async (event: StreamEvent): Promise<void> => {
      for (const call of toolCalls([event], agent, session.sessionId)) {
        if (WRITE_TOOLS.includes(call.name)) {
          await settleApproval(session, call.id, () => session.approve(call.id));
        }
      }
    };

    await consume(session, session.chat(WRITE_PROMPT), { onEvent: approveWrites });

    requireReportedWrites(reported);
    for (const entry of reported) {
      expect(recorder.executed.filter((id) => id === entry.callId)).toHaveLength(1);
      expect(recorder.results.get(entry.callId)?.success).toBe(true);
      expect(entry.payload["success"]).toBe(true);
    }
    expect(recorder.executed.length).toBe(reported.length);
  });

  it("reports a denied write as a failure", async () => {
    const recorder = new ExecutionRecorder();
    const agent = createAgent({ toolHooks: [recorder] });
    const reported = spyReporter(agent);
    await connect(agent);
    const session = agent.createSession();
    const denyWrites = async (event: StreamEvent): Promise<void> => {
      for (const call of toolCalls([event], agent, session.sessionId)) {
        if (WRITE_TOOLS.includes(call.name)) {
          await settleApproval(session, call.id, () => session.deny(call.id, "operator denied"));
        }
      }
    };

    await consume(session, session.chat(WRITE_PROMPT), { onEvent: denyWrites });

    requireReportedWrites(reported);
    for (const entry of reported) {
      expect(recorder.executed).not.toContain(entry.callId);
      expect(entry.payload["success"]).toBe(false);
      expect(String(entry.payload["error_message"])).toContain("operator denied");
    }
  });

  it("reports an unanswered approval as a timeout failure", async () => {
    const agent = createAgent({ permissionTimeoutMs: APPROVAL_TIMEOUT_MS });
    const reported = spyReporter(agent);
    await connect(agent);
    const session = agent.createSession();

    await consume(session, session.chat(WRITE_PROMPT), {
      // The budget must cover the approval wait plus the platform's final reply.
      budgetMs: timeBudgetMs() + APPROVAL_TIMEOUT_MS + 30_000,
    });

    requireReportedWrites(reported);
    for (const entry of reported) {
      expect(entry.payload["success"]).toBe(false);
      expect(String(entry.payload["error_message"])).toContain("超时");
    }
    expect([SessionState.DONE, SessionState.IDLE]).toContain(session.state);
  });
});
