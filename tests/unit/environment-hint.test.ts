import { mkdtempSync, rmSync } from "node:fs";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  type AgentSession,
  ChatRequest,
  ENVIRONMENT_TWEAK_KEY,
  TaiyiAgent,
  applyEnvironmentHint,
  buildEnvironmentHint,
} from "../../src/index.js";

vi.mock("node:child_process", () => ({ execFile: vi.fn() }));

const TOOLS_INLINE = "node 15.1.0, python 15.1.0, rg 15.1.0, uv 15.1.0";
const temporary: string[] = [];
const agents: TaiyiAgent[] = [];

function temporaryDir(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "taiyiflow-environment-"));
  temporary.push(directory);
  return directory;
}

afterEach(async () => {
  vi.mocked(execFile).mockReset();
  await Promise.all(agents.splice(0).map((agent) => agent.close()));
  temporary.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true }));
});

type ExecFileCallback = (error: Error | null, result: { stdout: string; stderr: string }) => void;

function probeMock(version: (name: string) => string | null) {
  vi.mocked(execFile).mockImplementation(((name: string, ...rest: unknown[]) => {
    const callback = rest[rest.length - 1] as ExecFileCallback;
    const stdout = version(name);
    if (stdout === null) {
      callback(new Error("not found"), { stdout: "", stderr: "" });
    } else {
      callback(null, { stdout, stderr: "" });
    }
  }) as never);
}

describe("client environment hint", () => {
  it("matches the Electron format", () => {
    expect(buildEnvironmentHint(undefined, "")).toBe(
      [
        "<taiyiflow_environment>",
        `操作系统: ${process.platform === "win32" ? "windows" : process.platform}`,
        `CPU架构: ${process.arch === "x64" ? "amd64" : process.arch === "ia32" ? "386" : process.arch}`,
        "工作目录: (未设置)",
        "执行目标: client",
        "</taiyiflow_environment>",
      ].join("\n"),
    );
    expect(buildEnvironmentHint("/work/dir", "node v20.19.4").endsWith(
      "工作目录: /work/dir\n执行目标: client\n可用工具: node v20.19.4\n</taiyiflow_environment>",
    )).toBe(true);
    for (const kind of ["assistant", "agentbot", "text"] as const) {
      expect(buildEnvironmentHint("/work/dir", "", kind).endsWith(
        `工作目录: /work/dir\n执行目标: client\n客户端类型: ${kind}\n</taiyiflow_environment>`,
      )).toBe(true);
    }
  });

  it("probes the first available candidate once and keeps the first output line", async () => {
    probeMock((name) => (name === "python3" ? null : "15.1.0\nextra\n"));

    const first = ChatRequest.fromWire({
      input_value: "hello",
      session_id: "session-1",
      tweaks: { custom: { a: 1 }, [ENVIRONMENT_TWEAK_KEY]: "caller" },
    });
    await applyEnvironmentHint(first, "/work/dir");
    expect(first.tweaks).toEqual({
      custom: { a: 1 },
      [ENVIRONMENT_TWEAK_KEY]: buildEnvironmentHint("/work/dir", TOOLS_INLINE),
    });

    const second = ChatRequest.fromWire({ input_value: "hello", session_id: "session-2" });
    await applyEnvironmentHint(second, "");
    expect(execFile).toHaveBeenCalledTimes(5);
    expect(second.tweaks?.[ENVIRONMENT_TWEAK_KEY]).toBe(buildEnvironmentHint("", TOOLS_INLINE));
  });

  it("is attached to a new start with the session workspace and left out of recovery", async () => {
    const root = temporaryDir();
    const agent = new TaiyiAgent({
      baseUrl: "https://example.invalid",
      flowId: "flow-1",
      apiKey: "test-key",
      enableBuiltinTools: false,
      workspace: root,
      clientKind: "agentbot",
    });
    agents.push(agent);
    const session = agent.createSession({ sessionId: "session-1" }) as AgentSession;
    const request = ChatRequest.fromWire({
      input_value: "hello",
      session_id: "session-1",
      execution_mode: "start",
      tweaks: { custom: 1 },
    });
    session.runContext.begin(request);
    await agent.prepareToolSupply(session, request);
    const tweaks = request.tweaks as Record<string, unknown>;
    expect(tweaks["custom"]).toBe(1);
    expect(tweaks[ENVIRONMENT_TWEAK_KEY]).toBe(
      buildEnvironmentHint(agent.workspaceFor("flow-1", "session-1"), TOOLS_INLINE, "agentbot"),
    );
    expect((tweaks[ENVIRONMENT_TWEAK_KEY] as string).includes("\n客户端类型: agentbot\n")).toBe(true);
    expect(execFile).not.toHaveBeenCalled();

    expect(() => new TaiyiAgent({
      baseUrl: "https://example.invalid",
      flowId: "flow-1",
      apiKey: "test-key",
      clientKind: "desktop" as never,
    })).toThrow("Unsupported clientKind");

    const recovery = ChatRequest.fromWire({
      session_id: "session-1",
      execution_mode: "attach",
      tweaks: { custom: 1 },
    });
    await agent.prepareToolSupply(session, recovery);
    expect((recovery.tweaks as Record<string, unknown>)[ENVIRONMENT_TWEAK_KEY]).toBeUndefined();
  });
});
