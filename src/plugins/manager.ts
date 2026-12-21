import { redact } from "../errors.js";
import { isMutatingTool, isReadOnlyTool, type PermissionPolicy } from "../hooks.js";
import { NOOP_LOGGER, type Logger } from "../logger.js";
import { type ChatRequest } from "../models/chat-request.js";
import { type ToolCall, ToolResult } from "../models/tool.js";

export type MaybePromise<T> = T | Promise<T>;

/** Flow capability view used to hide tools the platform does not support. */
export interface FlowFeatures {
  supports(feature: string): boolean;
}

export class ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly requiredFeature: string | undefined;
  private readonly extras: Readonly<Record<string, unknown>>;

  constructor(
    name: string,
    description: string,
    inputSchema: Readonly<Record<string, unknown>>,
    requiredFeature?: string,
    extras: Readonly<Record<string, unknown>> = {},
  ) {
    if (!name.trim() || !description.trim()) {
      throw new RangeError("Tool name and description are required");
    }
    if (typeof inputSchema !== "object" || inputSchema === null || Array.isArray(inputSchema)) {
      throw new RangeError("Tool inputSchema must be an object");
    }
    this.name = name;
    this.description = description;
    this.inputSchema = structuredClone(inputSchema);
    this.requiredFeature = requiredFeature;
    this.extras = { ...extras };
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      description: this.description,
      input_schema: structuredClone(this.inputSchema),
      ...this.extras,
    };
  }
}

export function toolDefinition(
  name: string,
  description: string,
  properties: Readonly<Record<string, unknown>>,
  init: {
    readonly required?: readonly string[];
    readonly feature?: string;
    /** Additional wire fields of the definition, such as `waiting_for_response`. */
    readonly extras?: Readonly<Record<string, unknown>>;
  } = {},
): ToolDefinition {
  const schema: Record<string, unknown> = {
    type: "object",
    properties: { ...properties },
    additionalProperties: false,
  };
  if (init.required?.length) {
    schema["required"] = [...init.required];
  }
  return new ToolDefinition(name, description, schema, init.feature, init.extras);
}

/** Identity and limits of one tool invocation; passed to every handler. */
export interface ToolExecutionContext {
  readonly sessionId: string;
  readonly runId?: string;
  readonly taskId?: string;
  readonly requestMode?: string;
  readonly flowId?: string;
  readonly messageId?: string;
  readonly chatRequest?: ChatRequest;
  readonly allowedTools?: ReadonlySet<string>;
  /** Absolute path of the workspace; handlers must confine file access to it. */
  readonly workspace?: string;
  readonly cancellationRequested?: () => boolean;
  /** Aborts when the run is cancelled or interrupted; long operations should stop and release. */
  readonly signal?: AbortSignal;
  readonly capabilities?: Readonly<Record<string, unknown>>;
  /**
   * Internal: present on a `run_code` call; runs one script tool call through the same
   * dispatch chain with the confirmation already granted to the script.
   */
  readonly dispatchScriptCall?: (call: ToolCall) => Promise<ToolResult>;
}

/** Returns a `ToolResult`, or any value which is reported as a successful result. */
export type ToolHandler = (
  context: ToolExecutionContext,
  call: ToolCall,
) => MaybePromise<ToolResult | unknown>;

export type SessionCleanup = (sessionId: string) => MaybePromise<void>;

export interface CloseablePlugin {
  close(): Promise<void>;
}

export class PluginManager {
  private readonly handlers = new Map<string, ToolHandler>();
  private readonly definitionsByName = new Map<string, ToolDefinition>();
  private readonly toolTimeoutsMs = new Map<string, number>();
  private readonly closeables: CloseablePlugin[] = [];
  private readonly sessionCleanups: SessionCleanup[] = [];
  private readonly sessionFinishes: SessionCleanup[] = [];

  constructor(private readonly logger: Logger = NOOP_LOGGER) {}

  register(
    toolName: string,
    handler: ToolHandler,
    init: {
      readonly definition?: ToolDefinition;
      readonly maxExecutionTimeMs?: number;
    } = {},
  ): void {
    if (!toolName.trim()) {
      throw new RangeError("tool_name is required");
    }
    if (init.definition && init.definition.name !== toolName) {
      throw new RangeError("Tool definition name must match tool_name");
    }
    if (init.maxExecutionTimeMs !== undefined && !(init.maxExecutionTimeMs > 0)) {
      throw new RangeError("max_execution_time must be positive");
    }
    this.handlers.set(toolName, handler);
    if (init.definition) {
      this.definitionsByName.set(toolName, init.definition);
    } else {
      this.definitionsByName.delete(toolName);
    }
    if (init.maxExecutionTimeMs === undefined) {
      this.toolTimeoutsMs.delete(toolName);
    } else {
      this.toolTimeoutsMs.set(toolName, init.maxExecutionTimeMs);
    }
  }

  maxToolExecutionTimeMs(): number | undefined {
    let largest: number | undefined;
    for (const value of this.toolTimeoutsMs.values()) {
      largest = largest === undefined || value > largest ? value : largest;
    }
    return largest;
  }

  getDefinition(toolName: string): ToolDefinition | undefined {
    return this.definitionsByName.get(toolName);
  }

  get definitions(): readonly ToolDefinition[] {
    return [...this.definitionsByName.values()];
  }

  /** Tools offered to the model when the caller did not list them explicitly. */
  automaticTools(
    metadata: FlowFeatures | undefined,
    requestMode: string | undefined,
    allowedTools: ReadonlySet<string> | undefined,
    permissionPolicy: PermissionPolicy,
  ): Record<string, unknown>[] {
    return [...this.definitionsByName.values()]
      .sort((left, right) => left.name.localeCompare(right.name))
      .filter((definition) =>
        isVisible(definition, metadata, requestMode, allowedTools, permissionPolicy),
      )
      .map((definition) => definition.toJSON());
  }

  /** Keeps caller-listed tools, replacing bare local names with their definitions. */
  explicitTools(
    requested: readonly unknown[] | undefined,
    metadata: FlowFeatures | undefined,
    requestMode: string | undefined,
    allowedTools: ReadonlySet<string> | undefined,
    permissionPolicy: PermissionPolicy,
  ): unknown[] {
    const result: unknown[] = [];
    for (const candidate of requested ?? []) {
      const name =
        typeof candidate === "string"
          ? candidate
          : isRecord(candidate) && typeof candidate["name"] === "string"
            ? candidate["name"]
            : undefined;
      if (name === undefined) {
        continue;
      }
      const local = this.getDefinition(name);
      if (!local) {
        if (!this.hasHandler(name)) {
          result.push(structuredClone(candidate));
        }
        continue;
      }
      if (isVisible(local, metadata, requestMode, allowedTools, permissionPolicy)) {
        result.push(typeof candidate === "string" ? local.toJSON() : candidate);
      }
    }
    return result;
  }

  registerCloseable(plugin: CloseablePlugin): void {
    this.closeables.push(plugin);
  }

  registerSessionCleanup(cleanup: SessionCleanup): void {
    this.sessionCleanups.push(cleanup);
  }

  registerSessionFinish(finish: SessionCleanup): void {
    this.sessionFinishes.push(finish);
  }

  /** Notifies plugins that a session reached a terminal state; it may still be closed later. */
  async finishSession(sessionId: string): Promise<void> {
    await this.notify(this.sessionFinishes, sessionId, "Session plugin finish failed");
  }

  async closeSession(sessionId: string): Promise<void> {
    await this.notify(this.sessionCleanups, sessionId, "Session plugin cleanup failed");
  }

  unregister(toolName: string): void {
    this.handlers.delete(toolName);
    this.definitionsByName.delete(toolName);
    this.toolTimeoutsMs.delete(toolName);
  }

  hasHandler(toolName: string): boolean {
    return this.handlers.has(toolName);
  }

  get toolNames(): ReadonlySet<string> {
    return new Set(this.handlers.keys());
  }

  async execute(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult> {
    const handler = this.handlers.get(call.name);
    if (!handler) {
      return ToolResult.fail(call.id, `No handler for tool: ${call.name}`);
    }
    try {
      const result = await handler(context, call);
      if (
        typeof result === "object" &&
        result !== null &&
        "toolCallId" in result &&
        typeof result.toolCallId === "string"
      ) {
        return result as ToolResult;
      }
      return ToolResult.ok(call.id, result);
    } catch (error) {
      this.logger.error(`Tool execution failed: ${call.name}`, { error: redact(error) });
      return ToolResult.fail(call.id, redact(error));
    }
  }

  async close(): Promise<void> {
    for (const plugin of [...this.closeables].reverse()) {
      try {
        await plugin.close();
      } catch (error) {
        this.logger.error("Plugin cleanup failed", { error: redact(error) });
      }
    }
    this.closeables.length = 0;
  }

  private async notify(callbacks: readonly SessionCleanup[], sessionId: string, message: string) {
    for (const callback of callbacks) {
      try {
        await callback(sessionId);
      } catch (error) {
        this.logger.error(message, { error: redact(error) });
      }
    }
  }
}

function isVisible(
  definition: ToolDefinition,
  metadata: FlowFeatures | undefined,
  requestMode: string | undefined,
  allowedTools: ReadonlySet<string> | undefined,
  permissionPolicy: PermissionPolicy,
): boolean {
  if (allowedTools && !allowedTools.has(definition.name)) {
    return false;
  }
  if (definition.requiredFeature !== undefined && !metadata?.supports(definition.requiredFeature)) {
    return false;
  }
  if (requestMode === "ask" || requestMode === "plan") {
    return !isMutatingTool(definition.name);
  }
  if (permissionPolicy === "readonly") {
    return isReadOnlyTool(definition.name);
  }
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
