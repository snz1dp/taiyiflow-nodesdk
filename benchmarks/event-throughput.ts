// Offline event throughput: a fake stream paces 1000 message events at about 1000 events/s
// and the latency from emission to consumption is recorded per event. No network is used.
import { ChatRequest, SessionState, StreamEvent, TaiyiAgent, type AgentOptions } from "#sdk";
import { createWorkspace, emit, latencySummary, measure, removeWorkspace } from "./support.js";

const EVENTS = 1000;
const INTERVAL_MS = 1;
const FLOW_ID = "flow-bench";

const workspace = createWorkspace("events");
const agent = new TaiyiAgent({
  baseUrl: "http://127.0.0.1:1",
  flowId: FLOW_ID,
  apiKey: "bench-key",
  streamProtocol: "sse",
  workspace,
  enableBuiltinTools: false,
  permissionPolicy: "auto",
} satisfies AgentOptions);

const emittedAt: number[] = [];
const latencies: number[] = [];
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

agent.openStream = async (request: ChatRequest) => {
  const runId = request.runId ?? "run";
  return (async function* () {
    for (let index = 0; index < EVENTS; index += 1) {
      emittedAt[index] = performance.now();
      yield StreamEvent.fromWire({
        event: "message",
        data: { chunk: `chunk-${index}`, run_id: runId },
      });
      await sleep(INTERVAL_MS);
    }
    yield StreamEvent.fromWire({ event: "close", data: { reason: "done", run_id: runId } });
  })();
};

try {
  const session = agent.createSession();
  await measure("event_throughput", async () => {
    let index = 0;
    for await (const item of session.chat("throughput")) {
      if (item.isMessage) {
        latencies.push(performance.now() - (emittedAt[index] ?? 0));
        index += 1;
      }
    }
    return index;
  });
  if (!(await session.wait({ timeoutMs: 30_000 })) || session.state !== SessionState.DONE) {
    throw new Error(`stream did not finish cleanly: ${session.state}`);
  }
  await session.close();
  emit("event_throughput.latency", { events: latencies.length, ...latencySummary(latencies) });
  const span = (emittedAt[EVENTS - 1] ?? 0) - (emittedAt[0] ?? 0);
  emit("event_throughput.rate", {
    events: latencies.length,
    eventsPerSecond: Math.round((latencies.length / span) * 1000),
  });
} finally {
  await agent.close();
  removeWorkspace(workspace);
}
