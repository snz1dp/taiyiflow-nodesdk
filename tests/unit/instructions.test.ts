import { afterEach, describe, expect, it } from "vitest";
import { ChatRequest, TaiyiAgent } from "../../src/index.js";
import { mergeClientInstructions } from "../../src/instructions.js";
import { DELIVER_PROMPT_HINT } from "../../src/plugins/delivery.js";

const agents: TaiyiAgent[] = [];

afterEach(async () => {
  await Promise.all(agents.splice(0).map((agent) => agent.close()));
});

describe("mergeClientInstructions", () => {
  it("returns the text when nothing precedes it", () => {
    expect(mergeClientInstructions(undefined, "hint")).toBe("hint");
    expect(mergeClientInstructions("", "hint")).toBe("hint");
    expect(mergeClientInstructions("  \n", "hint")).toBe("hint");
  });

  it("appends to plain text and to a package without changing the package", () => {
    expect(mergeClientInstructions("policy", "hint")).toBe("policy\n\nhint");
    const header = "[Instructions from AGENTS.md]";
    const pkg = { layers: [{ filePath: "AGENTS.md" }], merged: `${header}\npolicy` };
    const merged = mergeClientInstructions(pkg, "hint");
    expect(merged).toEqual({ layers: [{ filePath: "AGENTS.md" }], merged: `${header}\npolicy\n\nhint` });
    expect(pkg["merged"]).toBe(`${header}\npolicy`);
    expect(mergeClientInstructions({ layers: [] }, "hint")).toEqual({ layers: [], merged: "hint" });
  });
});

describe("extra client instructions", () => {
  it("travel in clientInstructions, not in the user's message", async () => {
    const agent = new TaiyiAgent({
      baseUrl: "https://example.invalid",
      flowId: "flow-1",
      apiKey: "test-key",
      enableBuiltinTools: false,
    });
    agents.push(agent);
    const session = agent.createSession({ sessionId: "session-1" });
    const plain = ChatRequest.fromWire({ input_value: "hello", session_id: "session-1" });
    session.runContext.begin(plain);
    await agent.prepareToolSupply(session, plain);
    expect(plain.clientInstructions).toBeUndefined();

    agent.extraClientInstructions = DELIVER_PROMPT_HINT;
    const hinted = ChatRequest.fromWire({
      input_value: "hello",
      session_id: "session-1",
      client_instructions: { merged: "policy" },
    });
    session.runContext.begin(hinted);
    await agent.prepareToolSupply(session, hinted);
    expect(hinted.clientInstructions).toEqual({ merged: `policy\n\n${DELIVER_PROMPT_HINT}` });
    expect(hinted.inputValue).toBe("hello");
  });
});
