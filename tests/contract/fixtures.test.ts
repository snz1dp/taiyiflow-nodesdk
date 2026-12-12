import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const fixturesDir = fileURLToPath(new URL("../fixtures/", import.meta.url));

const STREAM_EVENT_TYPES = [
  "message",
  "heartbeat",
  "error",
  "close",
  "custom",
  "bytes",
  "tool_call",
  "file_written",
  "client_tool",
  "mcp_tool",
  "built_in",
] as const;

type Wire = Record<string, unknown>;

function parseJson(text: string, name: string): Wire {
  const parsed: unknown = JSON.parse(text);
  if (!isWire(parsed)) {
    throw new Error(`fixture ${name} is not a JSON object`);
  }
  return parsed;
}

function loadFixture(name: string): Wire {
  return parseJson(readFileSync(join(fixturesDir, name), "utf8"), name);
}

function isWire(value: unknown): value is Wire {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

describe("stream event fixtures", () => {
  it.each(STREAM_EVENT_TYPES)("has a sample for the %s event", (eventType) => {
    const raw = loadFixture(`stream_events/${eventType}.json`);

    expect(raw.event).toBe(eventType);
    expect(typeof raw.data).toBe("object");
  });

  it("uses the {event, data} envelope and a known event string in every sample", () => {
    const files = readdirSync(join(fixturesDir, "stream_events"));

    expect(files.length).toBeGreaterThanOrEqual(STREAM_EVENT_TYPES.length);
    for (const file of files) {
      const raw = parseJson(readFileSync(join(fixturesDir, "stream_events", file), "utf8"), file);
      expect(Object.keys(raw).sort(), file).toEqual(["data", "event"]);
      expect(STREAM_EVENT_TYPES, file).toContain(raw.event);
    }
  });
});

describe("wire fixtures", () => {
  it("chat request uses backend field names", () => {
    const wire = loadFixture("chat_request_full.json");

    expect(wire).toMatchObject({ input_value: "帮我总结这份文档" });
    expect(wire).toHaveProperty("files");
    expect(wire).not.toHaveProperty("input_files");
    expect(wire).toHaveProperty("reasoning");
    expect(wire).not.toHaveProperty("reasoning_enabled");
    expect(wire).toHaveProperty("model");
    expect(wire).not.toHaveProperty("model_key");
  });

  it("tool results cover ok, fail, suspend and the suspend ack", () => {
    const wire = loadFixture("tool_call_result.json");

    expect(Object.keys(wire).sort()).toEqual(["fail", "ok", "suspend", "suspend_ack"]);
    expect(wire).toMatchObject({
      ok: { tool_call_id: "call-0001", success: true },
      fail: { tool_call_id: "call-0002", success: false, error: "Permission denied by user" },
      suspend: { tool_call_id: "call-0003" },
      suspend_ack: { correlation_id: "corr-0001" },
    });
  });

  it("service config carries the stream protocol and the license summary", () => {
    const wire = loadFixture("config_full.json");

    expect(wire).toHaveProperty("stream_protocol");
    expect(wire).toHaveProperty("default_flow_id");
    expect(wire).toHaveProperty("license.expired");
    expect(wire).toHaveProperty("license.licensed");
  });

  it("collaboration envelope is {type, event, payload}", () => {
    const wire = loadFixture("collaboration_envelope.json");

    expect(Object.keys(wire).sort()).toEqual(["event", "payload", "type"]);
    expect(wire).toMatchObject({ type: "collaboration", event: "task.dispatch" });
  });
});
