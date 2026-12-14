import { statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BROWSER_TOOL_PREFIX,
  BrowserMode,
  BrowserNetworkPolicy,
  BrowserSettings,
} from "../../src/browser/index.js";
import {
  MediaUnderstandingPlugin,
  type McpTool,
  PluginManager,
  StreamableHttpMcpClient,
  TaiyiAgent,
  ToolCall,
  type ToolExecutionContext,
  type ToolResult,
} from "../../src/index.js";
import { buildAgentOptions, createWorkspace, removeWorkspace } from "./support/agent.js";
import { describeIntegration, envValue, hasEnv, requiredEnv, timeBudgetMs } from "./support/env.js";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const DOC_MARKER = "TaiyiFlow";

function minimalPdf(): Buffer {
  const stream = Buffer.from(`BT /F1 12 Tf 10 50 Td (${DOC_MARKER} integration note) Tj ET`);
  const objects = [
    Buffer.from("<< /Type /Catalog /Pages 2 0 R >>"),
    Buffer.from("<< /Type /Pages /Kids [3 0 R] /Count 1 >>"),
    Buffer.from(
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R " +
        "/Resources << /Font << /F1 5 0 R >> >> >>",
    ),
    Buffer.concat([
      Buffer.from(`<< /Length ${stream.length} >>\nstream\n`),
      stream,
      Buffer.from("\nendstream"),
    ]),
    Buffer.from("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"),
  ];
  const out: Buffer[] = [Buffer.from("%PDF-1.4\n")];
  const offsets: number[] = [];
  let length = out[0]?.length ?? 0;
  for (const [index, body] of objects.entries()) {
    offsets.push(length);
    const chunk = Buffer.from(`${index + 1} 0 obj\n`);
    out.push(chunk, body, Buffer.from("\nendobj\n"));
    length += chunk.length + body.length + "\nendobj\n".length;
  }
  const xref = length;
  out.push(Buffer.from(`xref\n0 ${objects.length + 1}\n`));
  out.push(Buffer.from("0000000000 65535 f \n"));
  for (const offset of offsets) {
    out.push(Buffer.from(`${String(offset).padStart(10, "0")} 00000 n \n`));
  }
  out.push(
    Buffer.from(
      `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`,
    ),
  );
  return Buffer.concat(out);
}

async function withinBudget<T>(label: string, run: (signal: AbortSignal) => Promise<T>) {
  const budgetMs = timeBudgetMs();
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const exhausted = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`${label} exceeded the integration time budget of ${budgetMs} ms`));
    }, budgetMs);
  });
  const running = run(controller.signal);
  running.catch(() => undefined);
  try {
    return await Promise.race([running, exhausted]);
  } finally {
    clearTimeout(timer);
  }
}

function assertUnderstood(result: ToolResult, toolName: string, marker: string | undefined) {
  expect(result.success, `${toolName} failed: ${result.error ?? ""}`).toBe(true);
  expect(result.result).toBeTypeOf("object");
  const text = JSON.stringify(result.result);
  expect(
    text.replace(/[{}[\]"]/g, "").trim().length,
    `${toolName} returned no understanding: ${text.slice(0, 200)}`,
  ).toBeGreaterThan(0);
  if (marker !== undefined) {
    expect(text, `${toolName} result lacks the document content`).toContain(marker);
  }
}

// Port of Python tests/integration/test_media_understanding.py (plan 8.3 #11). The handlers are
// called directly; the platform uploads each file and runs its document and image flows.
describeIntegration("8.3 #11 media understanding (Python #12)", () => {
  let workspace: string;
  const agents: TaiyiAgent[] = [];

  beforeEach(() => {
    workspace = createWorkspace();
  });

  afterEach(async () => {
    await Promise.all(agents.splice(0).map((agent) => agent.close()));
    removeWorkspace(workspace);
  });

  /** The handlers are called directly; the platform uploads the file and runs its media flow. */
  async function understand(
    ctx: { skip(reason: string): void },
    tool: "document" | "image",
    file: { readonly name: string; readonly content: Buffer },
    input: string,
  ): Promise<ToolResult> {
    const agent = new TaiyiAgent(buildAgentOptions(workspace));
    agents.push(agent);
    const config = await agent.getServiceConfig();
    const missing = tool === "document" ? "doc_unstructured_flow_id" : "image_flow_id";
    try {
      if (tool === "document") {
        config.documentFlowId();
      } else {
        config.imageFlowId();
      }
    } catch {
      ctx.skip(`the platform configuration does not set ${missing}`);
    }
    writeFileSync(path.join(workspace, file.name), file.content);
    const plugin = new MediaUnderstandingPlugin(agent.rest);
    try {
      return await withinBudget(tool, (signal) =>
        plugin[tool](
          {
            sessionId: agent.createSession().sessionId,
            flowId: agent.options.flowId,
            workspace,
            signal,
          },
          ToolCall.fromWire({
            id: `it-${tool}`,
            name: `${tool}_understanding`,
            arguments: { path: file.name, input },
          }),
        ),
      );
    } finally {
      plugin.close();
    }
  }

  // The document flow needs the platform's document parsing service to be reachable.
  it("understands an uploaded document", async (ctx) => {
    const document = await understand(
      ctx,
      "document",
      { name: "note.pdf", content: minimalPdf() },
      "提取文档中的文字",
    );
    assertUnderstood(document, "document_unstructured", DOC_MARKER);
  });

  it("understands an uploaded image", async (ctx) => {
    const image = await understand(
      ctx,
      "image",
      { name: "pixel.png", content: PNG_1X1 },
      "描述这张图片",
    );
    assertUnderstood(image, "image_understanding", undefined);
  });
});

const MCP_URL = "TAIYIFLOW_IT_MCP_URL";
const MCP_TOOL_CALL = "tools/call";

function mcpHeaders(): Record<string, string> {
  const tokenVariable = envValue("TAIYIFLOW_IT_MCP_TOKEN_ENV");
  const token = tokenVariable ? envValue(tokenVariable) : undefined;
  return token ? { Authorization: `Bearer ${token}` } : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function countingFetch(methods: string[]): typeof globalThis.fetch {
  return async (input, init) => {
    if (init?.method === "POST" && typeof init.body === "string") {
      const payload: unknown = JSON.parse(init.body);
      if (isRecord(payload) && typeof payload["method"] === "string") {
        methods.push(payload["method"]);
      }
    }
    return globalThis.fetch(input, init);
  };
}

function mcpClient(methods: string[]): StreamableHttpMcpClient {
  return new StreamableHttpMcpClient(requiredEnv(MCP_URL), {
    headers: mcpHeaders(),
    timeoutMs: 60_000,
    fetch: countingFetch(methods),
  });
}

function count(methods: readonly string[], method: string): number {
  return methods.filter((item) => item === method).length;
}

function targetTool(tools: readonly McpTool[]): string {
  const configured = envValue("TAIYIFLOW_IT_MCP_TOOL");
  if (configured) {
    return configured;
  }
  const first = tools[0];
  if (first === undefined) {
    throw new Error("The MCP server exposes no tool");
  }
  return first.name;
}

// Port of Python tests/integration/test_mcp_http.py (plan 8.3 #11). No Flow is involved.
describe.runIf(hasEnv(MCP_URL))("8.3 #11 Streamable HTTP MCP (Python #14)", () => {
  it("sends initialize once and lists, registers and calls the tools", async () => {
    const methods: string[] = [];
    const client = mcpClient(methods);
    const plugins = new PluginManager();
    try {
      const tools = await client.listTools();
      expect(tools.length, "The MCP server exposes no tool").toBeGreaterThan(0);
      expect(count(methods, "initialize")).toBe(1);

      const registered = await client.registerTools("it", plugins);
      expect(registered.length).toBeGreaterThan(0);
      expect(registered.every((name) => name.startsWith("c_it_"))).toBe(true);

      expect(await client.callTool(targetTool(tools), {})).toBeDefined();
      await client.listTools();
      expect(count(methods, "initialize"), "initialize was sent again").toBe(1);
      expect(count(methods, MCP_TOOL_CALL)).toBe(1);
    } finally {
      await client.close();
      await plugins.close();
    }
  });

  it("does not replay a cancelled tools/call", async () => {
    const methods: string[] = [];
    const client = mcpClient(methods);
    try {
      const tools = await client.listTools();
      const controller = new AbortController();
      const pending = client.callTool(targetTool(tools), {}, { signal: controller.signal });
      pending.catch(() => undefined);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      controller.abort();
      await pending.catch(() => undefined);
      await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
      expect(count(methods, MCP_TOOL_CALL), "The cancelled call was replayed").toBeLessThanOrEqual(
        1,
      );
    } finally {
      await client.close();
    }
  });
});

const PLAYWRIGHT_SPECIFIER = "playwright-core";
const playwrightImportable: boolean = await import(PLAYWRIGHT_SPECIFIER).then(
  () => true,
  () => false,
);
const LOCAL_URL = "http://127.0.0.1:9/";
const BLOCKED = "private or local";

function browserHost(): string {
  return envValue("TAIYIFLOW_IT_BROWSER_HOST") ?? "example.com";
}

async function reachable(host: string): Promise<boolean> {
  try {
    await fetch(`https://${host}/`, {
      method: "HEAD",
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    return true;
  } catch {
    return false;
  }
}

function resultObject(result: ToolResult): Record<string, unknown> {
  expect(result.result).toBeTypeOf("object");
  return result.result as Record<string, unknown>;
}

// Port of Python tests/integration/test_browser_tools.py (plan 8.3 #11). Like the Python module,
// the whole block is skipped when the optional browser dependency is not importable.
describe.runIf(playwrightImportable)("8.3 #11 browser tools (Python #13)", () => {
  it("blocks private addresses unless allowlisted", async () => {
    const strict = new BrowserNetworkPolicy(
      new BrowserSettings({ mode: BrowserMode.HEADLESS, allowedHosts: [browserHost()] }),
    );
    expect(await strict.isAllowed(`https://${browserHost()}/`)).toBe(true);
    expect(await strict.isAllowed(LOCAL_URL)).toBe(false);
    expect(await strict.isAllowed("file:///etc/passwd")).toBe(false);

    const relaxed = new BrowserNetworkPolicy(
      new BrowserSettings({ mode: BrowserMode.HEADLESS, allowedCidrs: ["127.0.0.0/8"] }),
    );
    expect(await relaxed.isAllowed(LOCAL_URL)).toBe(true);
  });

  describeIntegration("headless Chromium", () => {
    let workspace: string;
    const agents: TaiyiAgent[] = [];

    beforeEach(() => {
      workspace = createWorkspace();
    });

    afterEach(async () => {
      await Promise.all(agents.splice(0).map((agent) => agent.close()));
      removeWorkspace(workspace);
    });

    it("creates a tab, reads text, takes a screenshot and refuses a local URL", async (ctx) => {
      const host = browserHost();
      if (!(await reachable(host))) {
        ctx.skip(`https://${host}/ is not reachable from this machine`);
        return;
      }
      const agent = new TaiyiAgent(
        buildAgentOptions(workspace, {
          enableBuiltinTools: false,
          browser: new BrowserSettings({
            mode: BrowserMode.HEADLESS,
            allowedHosts: [host],
            actionTimeoutMs: Math.min(timeBudgetMs(), 120_000),
          }),
        }),
      );
      agents.push(agent);
      const runtime = agent.browserRuntime;
      expect(runtime, "The browser runtime was not registered").toBeDefined();
      const context: ToolExecutionContext = {
        sessionId: agent.createSession().sessionId,
        flowId: agent.options.flowId,
        workspace,
      };
      const run = (action: string, args: Record<string, unknown> = {}): Promise<ToolResult> =>
        agent.plugins.execute(
          context,
          ToolCall.fromWire({
            id: `it-${action}`,
            name: BROWSER_TOOL_PREFIX + action,
            arguments: args,
          }),
        );

      const created = await run("tabs_create", { url: `https://${host}/` });
      expect(created.success, `tabs_create failed: ${created.error ?? ""}`).toBe(true);

      const text = await run("read_text");
      expect(text.success, `read_text failed: ${text.error ?? ""}`).toBe(true);
      expect(String(resultObject(text)["text"]).trim().length).toBeGreaterThan(0);

      const shot = await run("screenshot");
      expect(shot.success, `screenshot failed: ${shot.error ?? ""}`).toBe(true);
      const file = path.resolve(workspace, String(resultObject(shot)["path"]));
      expect(file.startsWith(path.resolve(workspace) + path.sep)).toBe(true);
      expect(statSync(file).isFile(), "The screenshot was not written to the workspace").toBe(true);

      const blocked = await run("navigate", { url: LOCAL_URL });
      expect(blocked.success).toBe(false);
      expect(blocked.error ?? "").toContain(BLOCKED);
    });
  });
});
