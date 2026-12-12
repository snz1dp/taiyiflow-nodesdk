import {
  PermissionDecision,
  PermissionPolicy,
  TaiyiAgent,
  ToolCall,
  type AgentSession,
  type StreamEvent,
} from "taiyiflow-sdk";
import { BROWSER_TOOL_PREFIX, type BrowserSettingsInput } from "taiyiflow-sdk/browser";

function optional(name: string): string | undefined {
  return process.env[name]?.trim() || undefined;
}

function required(name: string): string {
  const value = optional(name);
  if (!value) {
    throw new Error(`Missing environment variable: ${name}`);
  }
  return value;
}

const allowedHosts = (optional("TAIYIFLOW_BROWSER_ALLOWED_HOSTS") ?? "example.com")
  .split(",")
  .map((host) => host.trim())
  .filter((host) => host.length > 0);

const browser: BrowserSettingsInput = optional("TAIYIFLOW_CDP_ENDPOINT")
  ? {
      // Attach to an existing Chromium over CDP; the SDK closes only the contexts it creates.
      mode: "remote_cdp",
      allowedHosts,
      remoteEndpoint: optional("TAIYIFLOW_CDP_ENDPOINT"),
      ...(optional("TAIYIFLOW_CDP_AUTHORIZATION")
        ? { remoteHeaders: { Authorization: optional("TAIYIFLOW_CDP_AUTHORIZATION") ?? "" } }
        : {}),
    }
  : {
      // Starts a local headless Chromium; needs the optional peer dependency `playwright-core`.
      mode: "headless",
      allowedHosts,
      executablePath: optional("TAIYIFLOW_BROWSER_EXECUTABLE"),
    };

const agent = new TaiyiAgent({
  baseUrl: required("TAIYIFLOW_BASE_URL"),
  apiKey: required("TAIYIFLOW_API_KEY"),
  flowId: required("TAIYIFLOW_FLOW_ID"),
  workspace: optional("TAIYIFLOW_WORKSPACE"),
  // Screenshots are saved below `<workspace>/.snz1dp/browser/`.
  permissionPolicy: PermissionPolicy.CONFIRM,
  browser,
});

const READ_ONLY = new Set(["tabs_context", "read_text", "read_console", "get_element_info"]);

// Reading a page is allowed; every other browser action waits for the approval below.
agent.onPermission({
  onPermission: (_sessionId, call: ToolCall) =>
    READ_ONLY.has(call.name.slice(BROWSER_TOOL_PREFIX.length))
      ? PermissionDecision.ALLOW
      : { decision: PermissionDecision.ASK, reason: `需要确认后才能执行 ${call.name}` },
});

// An ASK decision is registered before the tool event reaches the consumer, so the event
// can be approved or denied as soon as it is read. This example approves automatically.
function decide(session: AgentSession, event: StreamEvent): void {
  if (!event.isTool || typeof event.data !== "object" || event.data === null) {
    return;
  }
  const payload = (event.data as { function?: unknown })["function"];
  if (typeof payload !== "object" || payload === null) {
    return;
  }
  const call = ToolCall.fromWire(payload);
  if (!call.name.startsWith(BROWSER_TOOL_PREFIX)) {
    session.deny(call.id, "本示例只允许执行浏览器工具");
    return;
  }
  process.stdout.write(`\n[approve] ${call.name.slice(BROWSER_TOOL_PREFIX.length)}\n`);
  session.approve(call.id);
}

try {
  const session = agent.createSession();
  const prompt = optional("TAIYIFLOW_PROMPT") ?? "打开 https://example.com 并读出页面标题。";
  for await (const event of session.chat(prompt)) {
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
