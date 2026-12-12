import { describe, expect, it } from "vitest";
import {
  ConfigurationError,
  PermissionPolicy,
  RecoveryPolicy,
  StreamProtocol,
  resolveAgentOptions,
} from "../../src/index.js";

const base = { baseUrl: "https://example.test" };

describe("agent options", () => {
  it("fills the documented defaults", () => {
    const resolved = resolveAgentOptions({ ...base, flowId: " flow-1 " });

    expect(resolved).toMatchObject({
      baseUrl: "https://example.test",
      flowId: "flow-1",
      eventQueueSize: 256,
      maxSessions: 100,
      streamProtocol: StreamProtocol.AUTO,
      recoveryPolicy: RecoveryPolicy.MANUAL,
      recoveryMaxAttempts: 2,
      recoveryMinBackoffMs: 500,
      recoveryMaxBackoffMs: 5_000,
      autoRestartOnExecutionLoss: true,
      streamIdleTimeoutMs: 1_200_000,
      permissionPolicy: PermissionPolicy.CONFIRM,
      clientType: "device",
    });
  });

  it("normalizes the base URL and leaves the flow optional", () => {
    expect(resolveAgentOptions({ baseUrl: " https://example.test/// " }).baseUrl).toBe(
      "https://example.test",
    );
    expect(resolveAgentOptions({ baseUrl: "http://localhost:8000" }).flowId).toBeUndefined();
  });

  it.each([
    [{ baseUrl: "  " }, /baseUrl must not be blank/],
    [{ baseUrl: "example.test" }, /http\(s\) URL/],
    [{ baseUrl: "ftp://example.test" }, /http\(s\) URL/],
    [{ ...base, flowId: "  " }, /flowId must not be blank/],
    [{ ...base, clientType: "dialogue" as never }, /Unsupported clientType/],
    [{ ...base, eventQueueSize: 0 }, /eventQueueSize must be positive/],
    [{ ...base, maxSessions: 0 }, /maxSessions must be positive/],
    [{ ...base, maxSessionConcurrency: -1 }, /maxSessionConcurrency must be >= 0/],
    [{ ...base, recoveryMaxAttempts: 0 }, /recoveryMaxAttempts must be positive/],
    [{ ...base, recoveryMinBackoffMs: -1 }, /Recovery backoff bounds are invalid/],
    [
      { ...base, recoveryMinBackoffMs: 10, recoveryMaxBackoffMs: 5 },
      /Recovery backoff bounds are invalid/,
    ],
    [{ ...base, streamIdleTimeoutMs: -1 }, /streamIdleTimeoutMs must be non-negative/],
    [{ ...base, resumeEstablishTimeoutMs: -1 }, /resumeEstablishTimeoutMs must be non-negative/],
    [{ ...base, toolExecutionTimeoutMs: 0 }, /toolExecutionTimeoutMs must be positive/],
  ])("rejects %j", (options, message) => {
    expect(() => resolveAgentOptions(options)).toThrow(message);
  });

  it("accepts zero for the timeouts that treat 0 as disabled", () => {
    const resolved = resolveAgentOptions({
      ...base,
      streamIdleTimeoutMs: 0,
      resumeEstablishTimeoutMs: 0,
      maxSessionConcurrency: 0,
    });

    expect(resolved.streamIdleTimeoutMs).toBe(0);
    expect(resolved.resumeEstablishTimeoutMs).toBe(0);
    expect(resolved.maxSessionConcurrency).toBe(0);
  });

  it("resolves request defaults and keeps invalid ones as configuration errors", () => {
    expect(
      resolveAgentOptions({ ...base, requestDefaults: { model: "m" } }).requestDefaults.model,
    ).toBe("m");
    expect(() => resolveAgentOptions({ ...base, requestDefaults: { inputType: " " } })).toThrow(
      ConfigurationError,
    );
  });
});
