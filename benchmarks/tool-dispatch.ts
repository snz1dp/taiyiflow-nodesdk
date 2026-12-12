// Offline tool dispatch: 100 concurrent sessions each run 5 chats, and every chat carries one
// client tool call. Run and call ids are unique like the platform issues them.
// client tool call that goes through permission, hooks, execution and the REST report.
import {
  ChatRequest,
  SessionState,
  StreamEvent,
  TaiyiAgent,
  ToolResult,
  toolDefinition,
  type AgentOptions,
} from "#sdk";
import {
  createWorkspace,
  emit,
  latencySummary,
  measure,
  removeWorkspace,
  startLoopbackApi,
} from "./support.js";

const SESSIONS = 100;
const ROUNDS = 5;
const FLOW_ID = "flow-bench";

const api = await startLoopbackApi(FLOW_ID);
const workspace = createWorkspace("tools");
const agent = new TaiyiAgent({
  baseUrl: api.url,
  flowId: FLOW_ID,
  apiKey: "bench-key",
  streamProtocol: "sse",
  workspace,
  enableBuiltinTools: false,
  permissionPolicy: "auto",
  maxSessionConcurrency: SESSIONS,
} satisfies AgentOptions);

agent.registerTool("echo", (_context, call) => ToolResult.ok(call.id, "done"), {
  definition: toolDefinition("echo", "echo", {}),
});

// One tool call per chat; the latency of a chat covers the whole chain up to the consumed close.
// Like the platform, the fake stream closes only once the result of its call was reported.
let issued = 0;
agent.openStream = async (request: ChatRequest) => {
  const runId = request.runId ?? "run";
  const ticket = (issued += 1);
  return (async function* () {
    yield StreamEvent.fromWire({
      event: "client_tool",
      data: {
        function: { id: `call-${request.sessionId}-${runId}`, name: "echo", arguments: {} },
        context: { session_id: request.sessionId, run_id: runId },
      },
    });
    await api.waitPosts(ticket);
    yield StreamEvent.fromWire({ event: "close", data: { reason: "done", run_id: runId } });
  })();
};

const chatLatencies: number[] = [];
try {
  await measure("tool_dispatch", async () => {
    await Promise.all(
      Array.from({ length: SESSIONS }, async (_, index) => {
        const session = agent.createSession({ sessionId: `session-${index}` });
        for (let round = 1; round <= ROUNDS; round += 1) {
          const startedAt = performance.now();
          let sawTool = false;
          for await (const item of session.chat({
            inputValue: `round-${round}`,
            runId: `${index}-${round}`,
          })) {
            sawTool ||= item.event === "client_tool";
          }
          if (!sawTool || session.state !== SessionState.DONE) {
            throw new Error(`session ${index} round ${round} did not execute its tool`);
          }
          chatLatencies.push(performance.now() - startedAt);
        }
        await session.close();
      }),
    );
  });
  if (api.resultPosts() !== SESSIONS * ROUNDS) {
    throw new Error(`expected ${SESSIONS * ROUNDS} result posts, got ${api.resultPosts()}`);
  }
  emit("tool_dispatch.latency", { chats: chatLatencies.length, ...latencySummary(chatLatencies) });
} finally {
  await agent.close();
  await api.close();
  removeWorkspace(workspace);
}
