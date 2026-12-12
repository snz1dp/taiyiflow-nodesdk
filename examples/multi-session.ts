import { TaiyiAgent, type AgentSession } from "taiyiflow-sdk";

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing environment variable: ${name}`);
  }
  return value;
}

// Each session has its own connection, event queue and run state, so streams never mix.
async function ask(
  agent: TaiyiAgent,
  label: string,
  prompt: string,
  session: AgentSession = agent.createSession(),
): Promise<void> {
  try {
    for await (const event of session.chat(prompt)) {
      if (event.messageText !== undefined) {
        process.stdout.write(`[${label}] ${event.messageText}`);
      }
    }
    process.stdout.write(`\n[${label}] state=${session.state}\n`);
  } catch (error) {
    process.stderr.write(`\n[${label}] failed: ${String(error)}\n`);
  }
}

const agent = new TaiyiAgent({
  baseUrl: required("TAIYIFLOW_BASE_URL"),
  apiKey: required("TAIYIFLOW_API_KEY"),
  flowId: required("TAIYIFLOW_FLOW_ID"),
});

try {
  await Promise.all([
    ask(agent, "first", "用一句话介绍 Node.js"),
    ask(agent, "second", "用一句话介绍 WebSocket"),
  ]);

  // A local interrupt ends only this session's stream; the platform run is not told to stop.
  const shortLived = agent.createSession();
  setTimeout(() => void shortLived.interrupt(), 200).unref();
  await ask(agent, "short-lived", "写一篇 500 字的短文", shortLived);
} finally {
  await agent.close();
}
