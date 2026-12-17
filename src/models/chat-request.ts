import { z } from "zod";
import { CLIENT_TYPES, EXECUTION_MODES, REQUEST_TYPES } from "./constants.js";
import { strictWireModel } from "./wire.js";

export const MAX_RELATION_SESSIONS = 5;

/** Strip blanks, dedupe in order, cap at 5, and collapse an empty result so the wire omits the field. */
export function normalizeRelationSessions(
  value: readonly string[] | undefined,
): string[] | undefined {
  if (!value) {
    return undefined;
  }
  const normalized: string[] = [];
  for (const item of value) {
    const trimmed = item.trim();
    if (!trimmed || normalized.includes(trimmed)) {
      continue;
    }
    normalized.push(trimmed);
    if (normalized.length >= MAX_RELATION_SESSIONS) {
      break;
    }
  }
  return normalized.length > 0 ? normalized : undefined;
}

const jsonRecord = z.record(z.string(), z.unknown());
const text = z.string().optional();
const flag = z.boolean().optional();

const chatRequestModel = strictWireModel(
  "ChatRequest",
  {
    input_value: text,
    session_id: text,
    tweaks: jsonRecord.optional(),
    run_id: text,
    execution_mode: z.enum(EXECUTION_MODES).optional(),
    execution_attempt_id: text,
    after_event_id: text,
    subscription_id: text,
    checkpoint_id: text,
    checkpoint_version: z.int().min(1).optional(),
    tool_results: z.array(jsonRecord).optional(),
    submission_id: text,
    message_id: text,
    files: z.array(z.string()).optional(),
    request_type: z.enum(REQUEST_TYPES).optional(),
    parent_id: text,
    reasoning: flag,
    thinking_effort: z.enum(["low", "medium", "high"]).optional(),
    internet_search: flag,
    knowledge_scopes: z.array(z.string()).or(z.string()).optional(),
    knowledge_docs: z.array(z.string()).or(z.string()).optional(),
    requested_skill_names: z.array(z.string()).optional(),
    available_tools: z.array(z.unknown()).optional(),
    client_mcp_servers: jsonRecord.or(z.string()).optional(),
    client_id: text,
    device_id: text,
    client_type: z.enum(CLIENT_TYPES).optional(),
    input_type: text,
    output_type: text,
    output_component: text,
    async: flag,
    long_term_memory_enabled: flag,
    cross_session_memory_enabled: flag,
    relation_sessions: z.array(z.string()).optional(),
    client_context_dir: text,
    current_context_dir: text,
    client_ip: text,
    is_voice_dialogue: flag,
    agent_auto_loop_enabled: flag,
    agent_auto_loop_max_rounds: z.int().min(0).optional(),
    image_generation_enabled: flag,
    command_execution_target: z.enum(["server", "client"]).optional(),
    max_iterations: z.int().positive().optional(),
    agent_continue_windows: z.int().min(0).optional(),
    agent_app_id: text,
    agent_app_owner_id: text,
    // Session-ownership and acting principal; the agent fills principal_id lazily when left unset.
    principal_id: text,
    actor_principal_id: text,
    agent_inputs: jsonRecord.optional(),
    group_id: text,
    master_flow_id: text,
    client_skill_packages: jsonRecord.or(z.array(jsonRecord)).or(z.string()).optional(),
    client_instructions: jsonRecord.or(z.string()).optional(),
    model: text,
  },
  (wire) => {
    const normalized = normalizeRelationSessions(wire["relation_sessions"] as string[] | undefined);
    if (normalized) {
      wire["relation_sessions"] = normalized;
    } else {
      delete wire["relation_sessions"];
    }
  },
);

export type ChatRequest = ReturnType<typeof chatRequestModel.fromWire>;
export type ChatRequestWire = ReturnType<typeof chatRequestModel.toWire>;

export const ChatRequest = {
  fromWire: chatRequestModel.fromWire,
  toWire: chatRequestModel.toWire,
};

/** Request-option fields replayed by retry/repeat/restart; identity and run-correlation fields are excluded. */
export const REQUEST_OPTION_FIELDS = [
  "requestType",
  "inputType",
  "outputType",
  "model",
  "reasoning",
  "thinkingEffort",
  "internetSearch",
  "knowledgeScopes",
  "knowledgeDocs",
  "agentAutoLoopEnabled",
  "agentAutoLoopMaxRounds",
  "imageGenerationEnabled",
  "groupId",
  "relationSessions",
  "clientInstructions",
  "agentAppId",
  "agentAppOwnerId",
  "clientContextDir",
  "longTermMemoryEnabled",
  "crossSessionMemoryEnabled",
  "commandExecutionTarget",
  "maxIterations",
  "agentContinueWindows",
  "agentInputs",
  "masterFlowId",
  "outputComponent",
  "clientType",
] as const satisfies readonly (keyof ChatRequest)[];

export function copyRequestOptions(target: ChatRequest, source: ChatRequest): void {
  const to = target as unknown as Record<string, unknown>;
  const from = source as unknown as Record<string, unknown>;
  for (const field of REQUEST_OPTION_FIELDS) {
    to[field] = structuredClone(from[field]);
  }
}
