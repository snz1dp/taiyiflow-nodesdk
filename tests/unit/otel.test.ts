import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  Attributes,
  MeterProvider,
  SpanOptions,
  Tracer,
  TracerProvider,
} from "@opentelemetry/api";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { toolDefinition } from "../../src/plugins/manager.js";
import { createOtelTelemetry } from "../../src/otel/index.js";
import {
  SessionState,
  StreamEvent,
  TaiyiAgent,
  ToolResult,
  clientResultEntry,
  type AgentOptions,
  type TelemetryAttributes,
} from "../../src/index.js";

// The adapter is driven through the real agent with fake providers; the exporter pipeline
// is the application's and is not part of this SDK.
interface FakeSpan {
  readonly name: string;
  readonly attributes: Record<string, unknown>;
  readonly events: { name: string; attributes: Attributes | undefined }[];
  status: { code: number; message?: string } | undefined;
  ended: number;
}

function providers(): {
  readonly tracerProvider: TracerProvider;
  readonly meterProvider: MeterProvider;
  readonly spans: FakeSpan[];
  readonly histograms: { name: string; ms: number; attributes: TelemetryAttributes | undefined }[];
  readonly counters: {
    name: string;
    amount: number;
    attributes: TelemetryAttributes | undefined;
  }[];
  /** Feeds the registered observable gauge callback as the SDK would on a collection. */
  observeGauge(observe: (value: number) => void): void;
} {
  const spans: FakeSpan[] = [];
  const histograms: { name: string; ms: number; attributes: TelemetryAttributes | undefined }[] =
    [];
  const counters: { name: string; amount: number; attributes: TelemetryAttributes | undefined }[] =
    [];
  const tracer: Tracer = {
    startSpan(name: string, options?: SpanOptions) {
      const span: FakeSpan = {
        name,
        attributes: { ...options?.attributes },
        events: [],
        status: undefined,
        ended: 0,
      };
      spans.push(span);
      return {
        setAttribute: (key: string, value: unknown) => void (span.attributes[key] = value),
        addEvent: (eventName: string, attributes?: Attributes) =>
          void span.events.push({ name: eventName, attributes }),
        setStatus: (status: { code: number; message?: string }) => void (span.status = status),
        end: () => void (span.ended += 1),
      } as never;
    },
  } as never;
  let gauge: ((result: { observe(value: number): void }) => void) | undefined;
  const meter = {
    createHistogram: (name: string) => ({
      record: (ms: number, attributes?: TelemetryAttributes) =>
        void histograms.push({ name, ms, attributes }),
    }),
    createCounter: (name: string) => ({
      add: (amount: number, attributes?: TelemetryAttributes) =>
        void counters.push({ name, amount, attributes }),
    }),
    createObservableGauge: () => ({
      addCallback: (callback: typeof gauge) => void (gauge = callback),
    }),
  };
  return {
    spans,
    histograms,
    counters,
    observeGauge: (observe: (value: number) => void) => void gauge?.({ observe }),
    tracerProvider: { getTracer: () => tracer } as unknown as TracerProvider,
    meterProvider: { getMeter: () => meter } as unknown as MeterProvider,
  };
}

const workspaceRoot = mkdtempSync(path.join(tmpdir(), "taiyiflow-otel-"));
afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true });
});

const agents: TaiyiAgent[] = [];
afterEach(async () => {
  await Promise.all(agents.splice(0).map((agent) => agent.close()));
  vi.restoreAllMocks();
});

function makeAgent(init: Partial<AgentOptions> = {}): TaiyiAgent {
  const agent = new TaiyiAgent({
    baseUrl: "http://127.0.0.1:1",
    flowId: "flow-id",
    apiKey: "secret",
    streamProtocol: "websocket",
    workspace: workspaceRoot,
    enableBuiltinTools: false,
    permissionPolicy: "auto",
    ...init,
  });
  agents.push(agent);
  return agent;
}

const event = (name: string, data: Record<string, unknown>): StreamEvent =>
  StreamEvent.fromWire({ event: name, data });

async function settle(stream: AsyncIterable<StreamEvent>): Promise<void> {
  await drain(stream).catch(() => undefined);
}

async function drain(stream: AsyncIterable<StreamEvent>): Promise<void> {
  for await (const item of stream) {
    if (!item) {
      throw new Error("unexpected empty event");
    }
  }
}

describe("taiyiflow-sdk/otel", () => {
  it("maps the core spans and metrics onto the configured providers", async () => {
    const fake = providers();
    const agent = makeAgent({ telemetry: createOtelTelemetry(fake) });
    vi.spyOn(agent.rest, "get").mockResolvedValue({ features: [] });
    vi.spyOn(agent.rest, "post").mockResolvedValue({});
    agent.registerTool("echo", (_context, call) => ToolResult.ok(call.id, "done"), {
      definition: toolDefinition("echo", "echo", {}),
    });
    agent.openStream = async () =>
      (async function* () {
        yield event("client_tool", {
          function: { id: "call-1", name: "echo", arguments: {} },
          context: { session_id: "session-1", run_id: "run-1" },
        });
        yield event("close", { reason: "done", run_id: "run-1" });
      })();
    const session = agent.createSession({ sessionId: "session-1" });
    await drain(session.chat("hello"));
    await session.wait({ timeoutMs: 2_000 });

    expect(fake.spans.map((span) => [span.name, span.ended])).toEqual([
      ["session.chat", 1],
      ["tool.execute", 1],
    ]);
    expect(fake.spans[0]?.attributes).toMatchObject({
      session_id: "session-1",
      run_id: "run-1",
      execution_mode: "start",
      "session.state": "done",
    });
    expect(fake.histograms.map((item) => item.name).sort()).toEqual([
      "chat_duration",
      "tool_duration",
    ]);
    expect(fake.counters).toEqual([]);
  });

  it("records a redacted exception and the error status for a failed run", async () => {
    const fake = providers();
    const agent = makeAgent({ telemetry: createOtelTelemetry(fake) });
    agent.openStream = async () =>
      (async function* () {
        yield event("error", {
          error: "upstream rejected api_key=sk-secret-value for the run",
          run_id: "run-1",
        });
      })();
    await settle(agent.createSession({ sessionId: "session-fail" }).chat("hello"));

    const span = fake.spans.find((item) => item.name === "session.chat");
    expect(span?.attributes["error.type"]).toBe("ProtocolError");
    expect(span?.status?.code).toBe(2);
    const exception = span?.events[0];
    expect(exception?.name).toBe("exception");
    expect(JSON.stringify(exception?.attributes)).not.toContain("sk-secret-value");
    expect(JSON.stringify(exception?.attributes)).toContain("api_key=***");
    expect(JSON.stringify(exception?.attributes)).toContain("for the run");
  });

  it("marks a user cancellation instead of recording an error", async () => {
    const fake = providers();
    const agent = makeAgent({ telemetry: createOtelTelemetry(fake) });
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    agent.openStream = async () =>
      (async function* () {
        yield event("message", { chunk: "partial", run_id: "run-1" });
        await blocked;
      })();
    const session = agent.createSession({ sessionId: "session-cancel" });
    const consumed = drain(session.chat("hello"));
    for (let spin = 0; session.state !== SessionState.STREAMING && spin < 2_000; spin += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    await session.interrupt();
    release();
    await consumed;
    const span = fake.spans[0];
    expect(span?.attributes).toMatchObject({
      "session.state": SessionState.INTERRUPTED,
      cancelled: true,
    });
    expect(span?.attributes["error.type"]).toBeUndefined();
    expect(span?.status).toBeUndefined();
    expect(span?.events).toEqual([]);
  });

  it("reads the Outbox depth through the observable gauge", () => {
    const fake = providers();
    const agent = makeAgent({ telemetry: createOtelTelemetry(fake) });
    const observed: number[] = [];
    fake.observeGauge((value) => void observed.push(value));
    agent.outbox.put(
      clientResultEntry({
        flow_id: "f",
        session_id: "s",
        run_id: "r",
        call_id: "c",
        success: true,
      }),
    );
    fake.observeGauge((value) => void observed.push(value));
    expect(observed).toEqual([0, 1]);
  });
});
