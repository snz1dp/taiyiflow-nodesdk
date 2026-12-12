import { describe, expect, it } from "vitest";
import {
  ChatRequest,
  ConfigurationError,
  ImageGeneration,
  RunContext,
  applyRequestDefaults,
  copyRequestOptions,
  normalizeRelationSessions,
  resolveRequestDefaults,
} from "../../src/index.js";

describe("request defaults", () => {
  it("fills chat types and an explicit auto-loop off", () => {
    const request: ChatRequest = { inputValue: "hello" };
    applyRequestDefaults(resolveRequestDefaults(), request);

    const wire = ChatRequest.toWire(request);
    expect(wire.input_type).toBe("chat");
    expect(wire.output_type).toBe("chat");
    expect(wire.agent_auto_loop_enabled).toBe(false);
    expect(wire).not.toHaveProperty("image_generation_enabled");
    expect(wire).not.toHaveProperty("model");
    expect(wire).not.toHaveProperty("relation_sessions");
  });

  it("never overrides explicit values", () => {
    const defaults = resolveRequestDefaults({
      requestType: "plan",
      inputType: "voice",
      outputType: "voice",
      model: "default-model",
      reasoning: true,
      internetSearch: true,
      knowledgeScopes: ["scope-a"],
      knowledgeDocs: ["doc-a"],
      autoLoopEnabled: true,
      autoLoopMaxRounds: 4,
      imageGeneration: ImageGeneration.ON,
      groupId: "group-default",
      relationSessions: ["s-default"],
      agentAppId: "app-default",
      agentAppOwnerId: "owner-default",
      clientContextDir: "/default",
      longTermMemoryEnabled: true,
      crossSessionMemoryEnabled: true,
    });
    const request: ChatRequest = {
      inputValue: "hello",
      requestType: "ask",
      inputType: "chat",
      outputType: "chat",
      model: "explicit-model",
      reasoning: false,
      internetSearch: false,
      knowledgeScopes: ["scope-explicit"],
      knowledgeDocs: ["doc-explicit"],
      agentAutoLoopEnabled: false,
      agentAutoLoopMaxRounds: 1,
      imageGenerationEnabled: false,
      groupId: "group-explicit",
      relationSessions: ["s-explicit"],
      agentAppId: "app-explicit",
      agentAppOwnerId: "owner-explicit",
      clientContextDir: "/explicit",
      longTermMemoryEnabled: false,
      crossSessionMemoryEnabled: false,
    };
    applyRequestDefaults(defaults, request);

    const wire = ChatRequest.toWire(request);
    expect(wire).toMatchObject({
      request_type: "ask",
      model: "explicit-model",
      reasoning: false,
      internet_search: false,
      knowledge_scopes: ["scope-explicit"],
      knowledge_docs: ["doc-explicit"],
      agent_auto_loop_enabled: false,
      agent_auto_loop_max_rounds: 1,
      image_generation_enabled: false,
      group_id: "group-explicit",
      relation_sessions: ["s-explicit"],
      agent_app_id: "app-explicit",
      agent_app_owner_id: "owner-explicit",
      client_context_dir: "/explicit",
      long_term_memory_enabled: false,
      cross_session_memory_enabled: false,
    });
  });

  it("fills unset fields and maps image modes", () => {
    const defaults = resolveRequestDefaults({
      requestType: "agent",
      model: "model-a",
      reasoning: true,
      internetSearch: false,
      knowledgeScopes: ["scope"],
      knowledgeDocs: ["doc"],
      autoLoopEnabled: true,
      autoLoopMaxRounds: 3,
      imageGeneration: ImageGeneration.OFF,
      groupId: "group-1",
      relationSessions: ["s-1", "s-2"],
      agentAppId: "app-1",
      agentAppOwnerId: "owner-1",
      clientContextDir: "/context",
      longTermMemoryEnabled: true,
      crossSessionMemoryEnabled: false,
    });
    const request: ChatRequest = { inputValue: "hello" };
    applyRequestDefaults(defaults, request);

    const wire = ChatRequest.toWire(request);
    expect(wire).toMatchObject({
      request_type: "agent",
      model: "model-a",
      reasoning: true,
      internet_search: false,
      knowledge_scopes: ["scope"],
      knowledge_docs: ["doc"],
      agent_auto_loop_enabled: true,
      agent_auto_loop_max_rounds: 3,
      image_generation_enabled: false,
      group_id: "group-1",
      relation_sessions: ["s-1", "s-2"],
      agent_app_id: "app-1",
      agent_app_owner_id: "owner-1",
      client_context_dir: "/context",
      long_term_memory_enabled: true,
      cross_session_memory_enabled: false,
    });

    const onRequest: ChatRequest = { inputValue: "hello" };
    applyRequestDefaults(
      resolveRequestDefaults({ imageGeneration: ImageGeneration.ON }),
      onRequest,
    );
    expect(ChatRequest.toWire(onRequest).image_generation_enabled).toBe(true);
  });

  it("deep-copies knowledge values", () => {
    const scopes = ["scope-a"];
    const request: ChatRequest = { inputValue: "hello" };
    applyRequestDefaults(resolveRequestDefaults({ knowledgeScopes: scopes }), request);

    (request.knowledgeScopes as string[]).push("scope-b");
    expect(scopes).toEqual(["scope-a"]);
  });

  it("normalizes relation sessions for the session API", () => {
    expect(normalizeRelationSessions(undefined)).toBeUndefined();
    expect(normalizeRelationSessions([])).toBeUndefined();
    expect(normalizeRelationSessions(["  ", ""])).toBeUndefined();
    expect(normalizeRelationSessions([" s-1 ", "s-1", "s-2"])).toEqual(["s-1", "s-2"]);
    expect(normalizeRelationSessions(["1", "2", "3", "4", "5", "6", "7"])).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
    ]);
    const wire = ChatRequest.toWire({
      inputValue: "hello",
      relationSessions: [" s-1 ", "s-1", " "],
    });
    expect(wire.relation_sessions).toEqual(["s-1"]);
    expect(ChatRequest.toWire({ inputValue: "hello", relationSessions: [] })).not.toHaveProperty(
      "relation_sessions",
    );
  });

  it("fails fast on invalid configuration defaults", () => {
    expect(() => resolveRequestDefaults({ relationSessions: ["s-1", "  "] })).toThrow(/blank/);
    expect(() =>
      resolveRequestDefaults({ relationSessions: ["1", "2", "3", "4", "5", "6"] }),
    ).toThrow(/at most 5/);
    expect(
      resolveRequestDefaults({ relationSessions: [" s-1 ", "s-1", "s-2"] }).relationSessions,
    ).toEqual(["s-1", "s-2"]);
    expect(() => resolveRequestDefaults({ inputType: " " })).toThrow(ConfigurationError);
    expect(() => resolveRequestDefaults({ outputType: "" })).toThrow(ConfigurationError);
    expect(() => resolveRequestDefaults({ autoLoopMaxRounds: -1 })).toThrow(ConfigurationError);
  });
});

describe("request option snapshot", () => {
  const source: ChatRequest = {
    inputValue: "original",
    sessionId: "session-source",
    runId: "run-source",
    clientId: "client-source",
    deviceId: "device-source",
    clientType: "web",
    requestType: "plan",
    inputType: "chat",
    outputType: "chat",
    model: "model-a",
    reasoning: true,
    internetSearch: true,
    knowledgeScopes: ["scope"],
    knowledgeDocs: ["doc"],
    agentAutoLoopEnabled: true,
    agentAutoLoopMaxRounds: 2,
    imageGenerationEnabled: true,
    groupId: "group-1",
    relationSessions: ["s-1"],
    clientInstructions: { merged: "policy" },
    agentAppId: "app-1",
    agentAppOwnerId: "owner-1",
    clientContextDir: "/context",
    longTermMemoryEnabled: true,
    crossSessionMemoryEnabled: true,
    runtimeStrategy: "hermes",
    commandExecutionTarget: "client",
    maxIterations: 5,
    agentContinueWindows: 2,
    agentInputs: { key: "value" },
    masterFlowId: "master",
    outputComponent: "component",
  };

  it("copies request options only, without sharing nested values", () => {
    const target: ChatRequest = { inputValue: "new", sessionId: "session-target" };
    copyRequestOptions(target, source);

    const wire = ChatRequest.toWire(target);
    expect(wire).toMatchObject({
      input_value: "new",
      session_id: "session-target",
      client_type: "web",
      request_type: "plan",
      model: "model-a",
      reasoning: true,
      internet_search: true,
      agent_auto_loop_enabled: true,
      agent_auto_loop_max_rounds: 2,
      image_generation_enabled: true,
      group_id: "group-1",
      relation_sessions: ["s-1"],
      client_instructions: { merged: "policy" },
      agent_app_id: "app-1",
      agent_app_owner_id: "owner-1",
      client_context_dir: "/context",
      long_term_memory_enabled: true,
      cross_session_memory_enabled: true,
      runtime_strategy: "hermes",
      command_execution_target: "client",
      max_iterations: 5,
      agent_continue_windows: 2,
      agent_inputs: { key: "value" },
      master_flow_id: "master",
      output_component: "component",
    });
    expect(wire).not.toHaveProperty("run_id");
    expect(wire).not.toHaveProperty("client_id");
    expect(wire).not.toHaveProperty("device_id");

    (target.clientInstructions as Record<string, unknown>).merged = "tampered";
    expect(source.clientInstructions).toEqual({ merged: "policy" });
  });

  it("captures the options snapshot on begin", () => {
    const context = new RunContext();
    const request: ChatRequest = {
      inputValue: "hello",
      model: "model-a",
      clientType: "device",
      relationSessions: ["s-1"],
      agentAutoLoopEnabled: true,
    };
    context.begin(request);

    const snapshot = ChatRequest.toWire(context.optionsSnapshot!);
    expect(snapshot).toMatchObject({
      model: "model-a",
      client_type: "device",
      relation_sessions: ["s-1"],
      agent_auto_loop_enabled: true,
    });
    expect(snapshot).not.toHaveProperty("input_value");
    expect(snapshot).not.toHaveProperty("run_id");

    request.model = "mutated";
    expect(context.optionsSnapshot!.model).toBe("model-a");
  });
});
