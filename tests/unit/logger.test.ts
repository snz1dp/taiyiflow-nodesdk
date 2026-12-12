import { describe, expect, it } from "vitest";
import { createJsonLogger } from "../../src/worker/cli.js";
import { NOOP_LOGGER, withLogContext, type Logger } from "../../src/logger.js";

function collect(): { logger: Logger; lines: Record<string, unknown>[] } {
  const lines: Record<string, unknown>[] = [];
  const push =
    (level: string) =>
    (message: string, context?: Readonly<Record<string, unknown>>): void => {
      lines.push({ level, message, ...context });
    };
  return {
    lines,
    logger: { debug: push("debug"), info: push("info"), warn: push("warn"), error: push("error") },
  };
}

describe("withLogContext", () => {
  it("binds fields to every message and lets a single call override them", () => {
    const { logger, lines } = collect();
    const bound = withLogContext(logger, { session_id: "session-1", run_id: "run-1" });
    bound.info("stream opened");
    bound.warn("retry scheduled", { run_id: "run-2", duration_ms: 25 });
    expect(lines).toEqual([
      { level: "info", message: "stream opened", session_id: "session-1", run_id: "run-1" },
      {
        level: "warn",
        message: "retry scheduled",
        session_id: "session-1",
        run_id: "run-2",
        duration_ms: 25,
      },
    ]);
  });

  it("does not mutate the wrapped logger", () => {
    const { logger, lines } = collect();
    withLogContext(logger, { session_id: "session-1" }).error("bound");
    logger.error("unbound");
    expect(lines.map((line) => line["session_id"])).toEqual(["session-1", undefined]);
  });

  it("accepts the shared no-op logger", () => {
    expect(() => withLogContext(NOOP_LOGGER, {}).info("ignored")).not.toThrow();
  });
});

describe("createJsonLogger", () => {
  const lines = (level: string): Record<string, unknown>[] => {
    const output: Record<string, unknown>[] = [];
    createJsonLogger(level, (line) => void output.push(JSON.parse(line))).error("failed", {
      session_id: "session-1",
      error: new Error("api_key=sk-secret-value rejected"),
    });
    return output;
  };

  it("adds a redacted exception field for context.error", () => {
    const [line] = lines("ERROR");
    expect(line).toMatchObject({
      level: "ERROR",
      message: "failed",
      session_id: "session-1",
      exception: "Error: api_key=*** rejected",
    });
  });

  it("keeps the level filter and drops fields that are not whitelisted", () => {
    const output: string[] = [];
    const logger = createJsonLogger("warn", (line) => void output.push(line));
    logger.debug("hidden", { error: new Error("hidden") });
    logger.warn("shown", { token: "sk-secret-value", duration_ms: 3 });
    expect(output).toHaveLength(1);
    expect(JSON.parse(output[0] ?? "{}")).toEqual({
      timestamp: expect.any(String),
      level: "WARNING",
      message: "shown",
      duration_ms: 3,
    });
  });
});
