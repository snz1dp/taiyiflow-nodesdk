// Offline session concurrency: 50, 100 and 200 sessions each stream 20 messages at the same
// time and are closed afterwards. The stream opener is replaced by a local fake.
import { ChatRequest, SessionState, StreamEvent, TaiyiAgent, type AgentOptions } from "#sdk";
import { createWorkspace, emit, measure, removeWorkspace } from "./support.js";

const LEVELS = [50, 100, 200] as const;
const MESSAGES = 20;
const FLOW_ID = "flow-bench";

const workspace = createWorkspace("sessions");
const agent = new TaiyiAgent({
  baseUrl: "http://127.0.0.1:1",
  flowId: FLOW_ID,
  apiKey: "bench-key",
  streamProtocol: "sse",
  workspace,
  enableBuiltinTools: false,
  maxSessions: LEVELS.at(-1)!,
} satisfies AgentOptions);

agent.openStream = async (request: ChatRequest) => {
  const runId = request.runId ?? "run";
  return (async function* () {
    for (let index = 0; index < MESSAGES; index += 1) {
      yield StreamEvent.fromWire({
        event: "message",
        data: { chunk: `chunk-${index}`, run_id: runId },
      });
    }
    yield StreamEvent.fromWire({ event: "close", data: { reason: "done", run_id: runId } });
  })();
};

try {
  for (const sessions of LEVELS) {
    let received = 0;
    await measure(`session_concurrency.${sessions}`, async () => {
      await Promise.all(
        Array.from({ length: sessions }, async (_, index) => {
          const session = agent.createSession({ sessionId: `session-${index}` });
          for await (const item of session.chat(`message-${index}`)) {
            received += item.isMessage ? 1 : 0;
          }
          if (session.state !== SessionState.DONE) {
            throw new Error(`session ${index} ended in ${session.state}`);
          }
          await session.close();
        }),
      );
    });
    if (received !== sessions * MESSAGES) {
      throw new Error(`expected ${sessions * MESSAGES} messages, got ${received}`);
    }
    if (agent.sessions.activeSessionCount !== 0) {
      throw new Error(`${agent.sessions.activeSessionCount} sessions are still registered`);
    }
    emit(`session_concurrency.${sessions}.count`, { sessions, messages: received });
  }
} finally {
  await agent.close();
  removeWorkspace(workspace);
}
