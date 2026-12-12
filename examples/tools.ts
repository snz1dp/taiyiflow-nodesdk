import {
  PermissionDecision,
  PermissionPolicy,
  TaiyiAgent,
  ToolCall,
  ToolResult,
  toolCallArguments,
  toolDefinition,
  type AgentSession,
  type StreamEvent,
} from "taiyiflow-sdk";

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
  // The policy decides which tools are offered; each call is then decided by the hook below.
  permissionPolicy: PermissionPolicy.AUTO,
  enableBuiltinTools: false,
});

// A tool is offered to the model only when it has a definition.
agent
  .registerTool(
    "get_weather",
    (_context, call: ToolCall) => {
      const city = String(toolCallArguments(call)["city"] ?? "");
      return ToolResult.ok(call.id, { city, weather: "晴", temperatureC: 23 });
    },
    {
      definition: toolDefinition(
        "get_weather",
        "查询指定城市的天气",
        { city: { type: "string", description: "城市名称" } },
        { required: ["city"] },
      ),
    },
  )
  .onPermission({
    onPermission: (_sessionId, call: ToolCall) =>
      call.name === "get_weather"
        ? PermissionDecision.ALLOW
        : { decision: PermissionDecision.ASK, reason: `需要确认后才能执行 ${call.name}` },
  });

// An ASK decision is registered before the tool event reaches the consumer, so the event
// can be approved or denied as soon as it is read.
function decide(session: AgentSession, event: StreamEvent): void {
  if (!event.isTool || typeof event.data !== "object" || event.data === null) {
    return;
  }
  const payload = (event.data as { function?: unknown })["function"];
  if (typeof payload !== "object" || payload === null) {
    return;
  }
  const call = ToolCall.fromWire(payload);
  if (call.name === "get_weather") {
    process.stdout.write(`\n[approve] ${call.name}\n`);
    session.approve(call.id);
  } else {
    process.stdout.write(`\n[deny] ${call.name}\n`);
    session.deny(call.id, "本示例只允许执行 get_weather");
  }
}

try {
  const session = agent.createSession();
  for await (const event of session.chat("上海今天天气怎么样？")) {
    if (event.messageText !== undefined) {
      process.stdout.write(event.messageText);
    } else {
      decide(session, event);
    }
  }
  process.stdout.write(`\nstate=${session.state}\n`);
} finally {
  await agent.close();
}
