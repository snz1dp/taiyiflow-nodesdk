import { ConfigurationError } from "../errors.js";
import type { RequestType } from "./constants.js";
import { MAX_RELATION_SESSIONS, type ChatRequest } from "./chat-request.js";

export const ImageGeneration = { AUTO: "auto", ON: "on", OFF: "off" } as const;
export type ImageGeneration = (typeof ImageGeneration)[keyof typeof ImageGeneration];

export interface RequestDefaultsInput {
  readonly requestType?: RequestType;
  readonly inputType?: string;
  readonly outputType?: string;
  readonly model?: string;
  readonly reasoning?: boolean;
  readonly internetSearch?: boolean;
  readonly knowledgeScopes?: string[] | string;
  readonly knowledgeDocs?: string[] | string;
  readonly autoLoopEnabled?: boolean;
  readonly autoLoopMaxRounds?: number;
  readonly imageGeneration?: ImageGeneration;
  readonly groupId?: string;
  readonly relationSessions?: readonly string[];
  readonly agentAppId?: string;
  readonly agentAppOwnerId?: string;
  readonly clientContextDir?: string;
  readonly longTermMemoryEnabled?: boolean;
  readonly crossSessionMemoryEnabled?: boolean;
}

export interface RequestDefaults extends Omit<RequestDefaultsInput, "relationSessions"> {
  readonly inputType: string;
  readonly outputType: string;
  readonly autoLoopEnabled: boolean;
  readonly imageGeneration: ImageGeneration;
  readonly relationSessions: readonly string[];
}

/** Agent-level defaults filled into every new start request when the caller leaves the field unset. */
export function resolveRequestDefaults(input: RequestDefaultsInput = {}): RequestDefaults {
  const inputType = input.inputType ?? "chat";
  const outputType = input.outputType ?? "chat";
  if (!inputType.trim() || !outputType.trim()) {
    throw new ConfigurationError("inputType and outputType must not be blank");
  }
  const autoLoopMaxRounds = input.autoLoopMaxRounds;
  if (autoLoopMaxRounds !== undefined && autoLoopMaxRounds < 0) {
    throw new ConfigurationError("autoLoopMaxRounds must be >= 0");
  }
  const relationSessions: string[] = [];
  for (const session of input.relationSessions ?? []) {
    const trimmed = session.trim();
    if (!trimmed) {
      throw new ConfigurationError("relationSessions entries must not be blank");
    }
    if (!relationSessions.includes(trimmed)) {
      relationSessions.push(trimmed);
    }
  }
  if (relationSessions.length > MAX_RELATION_SESSIONS) {
    throw new ConfigurationError(
      `relationSessions supports at most ${MAX_RELATION_SESSIONS} sessions`,
    );
  }
  return {
    ...input,
    inputType,
    outputType,
    autoLoopEnabled: input.autoLoopEnabled ?? false,
    autoLoopMaxRounds,
    imageGeneration: input.imageGeneration ?? ImageGeneration.AUTO,
    relationSessions,
  };
}

export function applyRequestDefaults(defaults: RequestDefaults, request: ChatRequest): void {
  if (request.requestType === undefined && defaults.requestType !== undefined) {
    request.requestType = defaults.requestType;
  }
  request.inputType ??= defaults.inputType;
  request.outputType ??= defaults.outputType;
  if (request.model === undefined && defaults.model !== undefined) {
    request.model = defaults.model;
  }
  if (request.reasoning === undefined && defaults.reasoning !== undefined) {
    request.reasoning = defaults.reasoning;
  }
  if (request.internetSearch === undefined && defaults.internetSearch !== undefined) {
    request.internetSearch = defaults.internetSearch;
  }
  if (request.knowledgeScopes === undefined && defaults.knowledgeScopes !== undefined) {
    request.knowledgeScopes = structuredClone(defaults.knowledgeScopes);
  }
  if (request.knowledgeDocs === undefined && defaults.knowledgeDocs !== undefined) {
    request.knowledgeDocs = structuredClone(defaults.knowledgeDocs);
  }
  request.agentAutoLoopEnabled ??= defaults.autoLoopEnabled;
  if (request.agentAutoLoopMaxRounds === undefined && defaults.autoLoopMaxRounds !== undefined) {
    request.agentAutoLoopMaxRounds = defaults.autoLoopMaxRounds;
  }
  if (
    request.imageGenerationEnabled === undefined &&
    defaults.imageGeneration !== ImageGeneration.AUTO
  ) {
    request.imageGenerationEnabled = defaults.imageGeneration === ImageGeneration.ON;
  }
  if (request.groupId === undefined && defaults.groupId !== undefined) {
    request.groupId = defaults.groupId;
  }
  if (request.relationSessions === undefined && defaults.relationSessions.length > 0) {
    request.relationSessions = [...defaults.relationSessions];
  }
  if (request.agentAppId === undefined && defaults.agentAppId !== undefined) {
    request.agentAppId = defaults.agentAppId;
  }
  if (request.agentAppOwnerId === undefined && defaults.agentAppOwnerId !== undefined) {
    request.agentAppOwnerId = defaults.agentAppOwnerId;
  }
  if (request.clientContextDir === undefined && defaults.clientContextDir !== undefined) {
    request.clientContextDir = defaults.clientContextDir;
  }
  if (request.longTermMemoryEnabled === undefined && defaults.longTermMemoryEnabled !== undefined) {
    request.longTermMemoryEnabled = defaults.longTermMemoryEnabled;
  }
  if (
    request.crossSessionMemoryEnabled === undefined &&
    defaults.crossSessionMemoryEnabled !== undefined
  ) {
    request.crossSessionMemoryEnabled = defaults.crossSessionMemoryEnabled;
  }
}
