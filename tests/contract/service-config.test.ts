import { describe, expect, it } from "vitest";
import { ProtocolError, ServiceConfig } from "../../src/index.js";
import { loadFixture } from "../support/fixtures.js";

describe("ServiceConfig", () => {
  it("requires a JSON object", () => {
    expect(() => new ServiceConfig(null)).toThrow(ProtocolError);
    expect(() => new ServiceConfig([])).toThrow(ProtocolError);
  });

  it("reads the shared fixture", () => {
    const config = new ServiceConfig(loadFixture("config_full.json"));

    expect(config.streamProtocol).toBe("websocket");
    expect(config.defaultFlowId()).toBe("flow-default");
    expect(config.documentFlowId()).toBe("flow-doc");
    expect(config.imageFlowId()).toBe("flow-image");
    expect(config.audioFlowId()).toBe("flow-audio");
    expect(config.videoFlowId()).toBe("flow-video");
    expect(config.documentExtensions).toEqual(["pdf", "docx", "txt"]);
    expect(config.maxFileSizeUpload).toBe(100);
    expect(config.maxFileSizeBytes).toBe(100 * 1024 * 1024);
    expect(config.onceMaxFileCount).toBe(10);
    expect(config.maxParallelismSubtask).toBe(4);
    expect(config.clientMaxSessionConcurrency).toBe(5);
    expect(config.agentAutoLoopMaxRounds).toBe(3);
    expect(config.maxInputTokens).toBe(200000);
    expect(config.ontology).toBe(true);
    expect(config.supportSuspend).toBe(false);
    expect(config.license).toMatchObject({
      userLimit: 10,
      userCount: 4,
      terminalLimit: 30,
      expired: false,
      licensed: true,
    });
    expect(config.license!.endTime!.toISOString()).toBe("2027-01-01T00:00:00.000Z");
  });

  it.each([
    [{}, undefined],
    [{ max_parallelism_subtask: null }, undefined],
    [{ max_parallelism_subtask: "4" }, undefined],
    [{ max_parallelism_subtask: true }, undefined],
    [{ max_parallelism_subtask: -1 }, undefined],
    [{ max_parallelism_subtask: 0 }, 0],
    [{ max_parallelism_subtask: 4 }, 4],
    [{ max_parallelism_subtask: 32 }, 32],
    [{ max_parallelism_subtask: 100 }, 32],
  ])("reads maxParallelismSubtask from %j as %j", (raw, expected) => {
    expect(new ServiceConfig(raw).maxParallelismSubtask).toBe(expected);
  });

  it.each([
    [{}, 3],
    [{ client_max_session_concurrency: null }, 3],
    [{ client_max_session_concurrency: "5" }, 3],
    [{ client_max_session_concurrency: true }, 3],
    [{ client_max_session_concurrency: 0 }, 0],
    [{ client_max_session_concurrency: 5 }, 5],
    [{ client_max_session_concurrency: -7 }, -7],
  ])("reads clientMaxSessionConcurrency from %j as %j", (raw, expected) => {
    expect(new ServiceConfig(raw).clientMaxSessionConcurrency).toBe(expected);
  });

  it("reads numeric limits strictly", () => {
    expect(new ServiceConfig({}).agentAutoLoopMaxRounds).toBeUndefined();
    expect(
      new ServiceConfig({ agent_auto_loop_max_rounds: -1 }).agentAutoLoopMaxRounds,
    ).toBeUndefined();
    expect(
      new ServiceConfig({ agent_auto_loop_max_rounds: "3" }).agentAutoLoopMaxRounds,
    ).toBeUndefined();
    expect(new ServiceConfig({ agent_auto_loop_max_rounds: 0 }).agentAutoLoopMaxRounds).toBe(0);
    expect(new ServiceConfig({ agent_auto_loop_max_rounds: 3 }).agentAutoLoopMaxRounds).toBe(3);
    for (const value of [0, -5, "200000", true, null]) {
      expect(new ServiceConfig({ max_input_tokens: value }).maxInputTokens).toBeUndefined();
    }
    expect(new ServiceConfig({ max_input_tokens: 200000 }).maxInputTokens).toBe(200000);
  });

  it("treats ontology and supportSuspend as strict booleans", () => {
    for (const value of [false, "true", 1, null]) {
      expect(new ServiceConfig({ ontology: value }).ontology).toBe(false);
    }
    expect(new ServiceConfig({ ontology: true }).ontology).toBe(true);
    expect(new ServiceConfig({ feature_flags: { support_suspend: "true" } }).supportSuspend).toBe(
      false,
    );
    expect(new ServiceConfig({ feature_flags: { support_suspend: true } }).supportSuspend).toBe(
      true,
    );
  });

  it("fails on a non-positive limit and on a missing required flow", () => {
    expect(() => new ServiceConfig({ max_file_size_upload: 0 }).maxFileSizeUpload).toThrow(
      /must be positive: max_file_size_upload/,
    );
    expect(() => new ServiceConfig({ once_max_file_count: -2 }).onceMaxFileCount).toThrow(
      ProtocolError,
    );
    expect(() => new ServiceConfig({}).defaultFlowId()).toThrow(/default_flow_id/);
    expect(() => new ServiceConfig({ default_flow_id: " " }).defaultFlowId()).toThrow(
      ProtocolError,
    );
  });

  it("returns defensive copies of the raw configuration", () => {
    const config = new ServiceConfig({ default_flow_id: "flow-1", nested: { a: 1 } });

    const raw = config.raw as Record<string, unknown>;
    (raw.nested as Record<string, unknown>).a = 2;
    raw.default_flow_id = "changed";

    expect(config.defaultFlowId()).toBe("flow-1");
    expect(config.raw).toEqual({ default_flow_id: "flow-1", nested: { a: 1 } });
  });
});
