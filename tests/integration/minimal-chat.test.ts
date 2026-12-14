import { afterEach, beforeEach, expect, it } from "vitest";
import { SessionState, StreamProtocol, TaiyiAgent } from "../../src/index.js";
import {
  buildAgentOptions,
  consume,
  createWorkspace,
  errorEvents,
  removeWorkspace,
  textOf,
  type AgentOverrides,
} from "./support/agent.js";
import { describeIntegration } from "./support/env.js";

// Port of Python tests/integration/test_minimal_chat.py (plan 8.3 #1).
describeIntegration("8.3 #1 minimal chat", () => {
  let workspace: string;
  const agents: TaiyiAgent[] = [];

  beforeEach(() => {
    workspace = createWorkspace();
  });

  afterEach(async () => {
    await Promise.all(agents.splice(0).map((agent) => agent.close()));
    removeWorkspace(workspace);
  });

  function createAgent(overrides: AgentOverrides = {}): TaiyiAgent {
    const agent = new TaiyiAgent(buildAgentOptions(workspace, overrides));
    agents.push(agent);
    return agent;
  }

  it.each([StreamProtocol.WEBSOCKET, StreamProtocol.SSE])(
    "chats over %s and closes without recovery",
    async (streamProtocol) => {
      const agent = createAgent({ streamProtocol });
      const session = agent.createSession();

      const events = await consume(session, session.chat("你好，请用一句话介绍你自己。"));

      expect(textOf(events).trim().length).toBeGreaterThan(0);
      expect(events.some((event) => event.isClose)).toBe(true);
      expect(errorEvents(events)).toEqual([]);
      expect(session.state).toBe(SessionState.DONE);
      expect(session.runContext.recoveryGeneration).toBe(1);
    },
  );

  it("resolves the server default Flow and stream protocol from /api/v1/config", async () => {
    const agent = createAgent({ flowId: undefined });

    const defaultFlowId = await agent.resolveFlowId();
    const config = await agent.getServiceConfig();

    expect(defaultFlowId.trim().length).toBeGreaterThan(0);
    expect(["websocket", "sse"]).toContain(config.streamProtocol);
  });
});
