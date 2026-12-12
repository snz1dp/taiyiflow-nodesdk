// Offline Outbox: 10000 tool results are written to the file Outbox with the entry bound raised
// for the run, reloaded from disk and flushed to a loopback REST stand-in.
import {
  RestClient,
  ReportStatus,
  ToolResultReporter,
  clientResultEntry,
  FileReportOutbox,
} from "#sdk";
import { createWorkspace, emit, measure, removeWorkspace, startLoopbackApi } from "./support.js";

const ENTRIES = 10000;
const FLOW_ID = "flow-bench";

const api = await startLoopbackApi(FLOW_ID);
const workspace = createWorkspace("outbox");
const stateDirectory = `${workspace}/state`;
const limits = { maxEntries: ENTRIES, maxTotalBytes: 64 * 1024 * 1024 };
const payload = (index: number): Record<string, unknown> => ({
  flow_id: FLOW_ID,
  session_id: "bench-session",
  message_id: "bench-message",
  run_id: "bench-run",
  call_id: `call-${index}`,
  success: true,
  result: { index, text: "benchmark result payload" },
});

const outbox = new FileReportOutbox(stateDirectory, limits);
await measure("outbox.write", async () => {
  for (let index = 0; index < ENTRIES; index += 1) {
    outbox.put(clientResultEntry(payload(index)));
  }
});
if (outbox.listAll().length !== ENTRIES) {
  throw new Error(`expected ${ENTRIES} entries, got ${outbox.listAll().length}`);
}

const reloaded = await measure(
  "outbox.reload",
  async () => new FileReportOutbox(stateDirectory, limits),
);
if (reloaded.listAll().length !== ENTRIES) {
  throw new Error(`expected ${ENTRIES} reloaded entries, got ${reloaded.listAll().length}`);
}

const reporter = new ToolResultReporter(new RestClient(api.url, { apiKey: "bench-key" }), {
  outbox: reloaded,
});
await measure("outbox.flush", async () => {
  const outcomes = await reporter.flushNow();
  if (!outcomes.every((outcome) => outcome.status === ReportStatus.REPORTED)) {
    throw new Error("not every entry was reported");
  }
});
emit("outbox.counts", { entries: reloaded.listAll().length, posts: api.resultPosts() });
if (reloaded.listAll().length !== 0 || api.resultPosts() !== ENTRIES) {
  throw new Error("the Outbox did not drain completely");
}
await api.close();
removeWorkspace(workspace);
