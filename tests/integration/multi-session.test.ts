import { afterEach, beforeEach, expect, it } from "vitest";
import { SessionState, TaiyiAgent, type StreamEvent } from "../../src/index.js";
import {
  buildAgentOptions,
  consume,
  createWorkspace,
  errorEvents,
  removeWorkspace,
  textOf,
} from "./support/agent.js";
import { describeIntegration } from "./support/env.js";

const LONG_PROMPT = "请写一篇三千字的散文，分二十个小节，每一节都要有完整的段落。";

function replyWith(word: string): string {
  return `请只回复大写单词 ${word}，不要添加任何其他内容。`;
}

// Port of Python tests/integration/test_multi_session.py (plan 8.3 #2).
// Needs a platform session concurrency quota of at least 2.
describeIntegration("8.3 #2 multi-session", () => {
  let workspace: string;
  const agents: TaiyiAgent[] = [];

  beforeEach(() => {
    workspace = createWorkspace();
  });

  afterEach(async () => {
    await Promise.all(agents.splice(0).map((agent) => agent.close()));
    removeWorkspace(workspace);
  });

  function createAgent(): TaiyiAgent {
    const agent = new TaiyiAgent(buildAgentOptions(workspace));
    agents.push(agent);
    return agent;
  }

  it("keeps parallel session streams separate", async () => {
    const agent = createAgent();
    const first = agent.createSession();
    const second = agent.createSession();

    const [firstEvents, secondEvents] = await Promise.all([
      consume(first, first.chat(replyWith("ALPHA"))),
      consume(second, second.chat(replyWith("BETA"))),
    ]);

    expect(first.sessionId).not.toBe(second.sessionId);
    expect(textOf(firstEvents)).toContain("ALPHA");
    expect(textOf(firstEvents)).not.toContain("BETA");
    expect(textOf(secondEvents)).toContain("BETA");
    expect(textOf(secondEvents)).not.toContain("ALPHA");
    expect(first.state).toBe(SessionState.DONE);
    expect(second.state).toBe(SessionState.DONE);
  });

  it("cancels one session without affecting the other", async () => {
    const agent = createAgent();
    const cancelled = agent.createSession();
    const survivor = agent.createSession();
    let cancelRequested = false;
    const cancelOnce = async (event: StreamEvent): Promise<void> => {
      if (!cancelRequested && event.messageText !== undefined) {
        cancelRequested = true;
        await cancelled.cancel();
      }
    };

    const [cancelledEvents, survivorEvents] = await Promise.all([
      consume(cancelled, cancelled.chat(LONG_PROMPT), { onEvent: cancelOnce }),
      consume(survivor, survivor.chat(replyWith("GAMMA"))),
    ]);

    expect(cancelRequested).toBe(true);
    expect(cancelled.state).toBe(SessionState.CANCELLED);
    expect(errorEvents(cancelledEvents)).toEqual([]);
    expect(survivor.state).toBe(SessionState.DONE);
    expect(textOf(survivorEvents)).toContain("GAMMA");
  });
});
