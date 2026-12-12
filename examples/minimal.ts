import { TaiyiAgent } from "taiyiflow-sdk";

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing environment variable: ${name}`);
  }
  return value;
}

const agent = new TaiyiAgent({
  baseUrl: required("TAIYIFLOW_BASE_URL"),
  apiKey: required("TAIYIFLOW_API_KEY"),
  flowId: required("TAIYIFLOW_FLOW_ID"),
});

try {
  const session = agent.createSession();
  for await (const event of session.chat("你好，请介绍一下你自己")) {
    if (event.messageText !== undefined) {
      process.stdout.write(event.messageText);
    }
  }
  process.stdout.write("\n");
} finally {
  await agent.close();
}
