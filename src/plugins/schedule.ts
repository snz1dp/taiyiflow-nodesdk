import { redact } from "../errors.js";
import { MAX_NOTICE_TTL_SECONDS, NOTICE_CHANNELS, NOTICE_INTENTS } from "../models/principal.js";
import { RestClient } from "../transport/rest.js";
import { ScheduleClient } from "../transport/platform.js";
import type { JsonMapping, QueryMapping } from "../transport/json.js";
import { toolCallArguments, ToolResult, type ToolCall } from "../models/tool.js";
import {
  toolDefinition,
  type PluginManager,
  type ToolExecutionContext,
  type ToolHandler,
} from "./manager.js";

// Top-level fields the backend schedule create/update schema accepts; the
// extension options have no backend columns and live in metadata_payload only.
const SCHEDULE_FIELDS = [
  "name",
  "description",
  "schedule_type",
  "run_at",
  "interval_seconds",
  "cron_expr",
  "prompt",
  "request_mode",
  "working_directory",
  "session_id",
  "group_id",
  "timezone",
  "effective_start_at",
  "effective_end_at",
  "action_kind",
  "notice_payload",
] as const;

// Notice payload keys the backend notice router consumes; others are dropped.
const NOTICE_STRING_FIELDS = new Set([
  "target_principal_id",
  "title",
  "dedup_key",
  "channel",
  "intent",
]);
const ACTION_KINDS = ["agent_prompt", "notice", "voice_broadcast"];
const SCHEDULE_OPTION_KEYS = ["timeout_seconds", "session_mode", "mcp_server_ids", "skill_names"];
const SCHEDULE_PROPERTIES: Readonly<Record<string, unknown>> = {
  name: { type: "string" },
  description: { type: "string" },
  schedule_type: { type: "string", enum: ["once", "interval", "cron"] },
  run_at: { type: "string" },
  interval_seconds: { type: "integer", minimum: 60 },
  cron_expr: { type: "string" },
  prompt: { type: "string" },
  request_mode: { type: "string", enum: ["agent", "ask", "plan", "command"] },
  working_directory: { type: "string" },
  session_mode: { type: "string", enum: ["always_new", "new_once", "existing"] },
  session_id: { type: "string" },
  group_id: { type: "string" },
  timezone: { type: "string" },
  effective_start_at: { type: "string" },
  effective_end_at: { type: "string" },
  timeout_seconds: { type: "integer", minimum: 1 },
  mcp_server_ids: { type: "array", items: { type: "string" } },
  skill_names: { type: "array", items: { type: "string" } },
  reasoning: { type: "boolean" },
  model: { type: "string" },
  action_kind: { type: "string", enum: [...ACTION_KINDS] },
  notice_payload: { type: "object" },
};
const NUMERIC = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

type Arguments = Readonly<Record<string, unknown>>;
type Payload = Record<string, unknown>;

/**
 * Trusted routing identity stamped onto schedule calls. Without it the platform
 * dispatches schedule tasks to the user's desktop client by default.
 */
export class ScheduleRoute {
  readonly clientType: string | undefined;
  readonly clientId: string | undefined;
  readonly deviceId: string | undefined;
  // Source principal for notice / voice_broadcast schedules; unset lets the backend resolve it.
  readonly principalId: string | undefined;

  constructor(
    init: {
      readonly clientType?: string;
      readonly clientId?: string;
      readonly deviceId?: string;
      readonly principalId?: string;
    } = {},
  ) {
    this.clientType = blankToUndefined(init.clientType);
    this.clientId = blankToUndefined(init.clientId);
    this.deviceId = blankToUndefined(init.deviceId);
    this.principalId = blankToUndefined(init.principalId);
  }

  /** Route of a collaboration worker connection (client type maps to cli). */
  static worker(clientId: string | undefined, deviceId: string | undefined): ScheduleRoute {
    return new ScheduleRoute({ clientType: "cli", clientId, deviceId });
  }

  get isComplete(): boolean {
    return (
      this.clientType !== undefined && (this.clientId !== undefined || this.deviceId !== undefined)
    );
  }

  query(): Record<string, string> {
    const query: Record<string, string> = {};
    if (this.clientId !== undefined) {
      query["client_id"] = this.clientId;
    }
    if (this.deviceId !== undefined) {
      query["device_id"] = this.deviceId;
    }
    return query;
  }
}

export class ScheduleTools {
  private readonly schedules: ScheduleClient;

  constructor(
    rest: RestClient,
    private readonly route: ScheduleRoute | undefined = undefined,
  ) {
    this.schedules = new ScheduleClient(rest);
  }

  async list(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult> {
    try {
      const filters: Record<string, unknown> = {
        offset: 0,
        limit: 100,
        is_template: toolCallArguments(call)["is_template"] === true,
        flow_id: flowId(context),
      };
      if (this.route) {
        Object.assign(filters, this.route.query());
      }
      return await this.run(call, () => this.schedules.list({ filters }));
    } catch (error) {
      return ToolResult.fail(call.id, errorText(error));
    }
  }

  async create(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult> {
    let payload: Payload;
    try {
      const args = toolCallArguments(call);
      validateSchedule(args);
      validateExistingSession(args);
      this.requireRoute();
      // Notice / voice_broadcast schedules carry action_kind and a normalized
      // notice_payload as backend columns; the prompt defaults to the notice
      // text because the backend requires a non-blank prompt.
      const actionKind = actionKindOf(args, "agent_prompt");
      payload = schedulePayload(args);
      if (actionKind === "agent_prompt") {
        delete payload["notice_payload"];
      } else {
        const notice = normalizeNoticePayload(args["notice_payload"], actionKind);
        payload["notice_payload"] = notice;
        payload["action_kind"] = actionKind;
        if (!text(payload["prompt"]).trim()) {
          payload["prompt"] = notice["text"];
        }
      }
      if (!text(payload["working_directory"]).trim() && context.workspace !== undefined) {
        payload["working_directory"] = context.workspace;
      }
      cleanScheduleParams(payload);
      payload["flow_id"] = flowId(context);
      this.applyRoute(payload);
      // Explicit tool arguments override the session capability snapshot.
      const metadata: Payload = {};
      const capabilities = context.capabilities ?? {};
      if ("reasoning" in args) {
        metadata["reasoning"] = booleanArg(args, "reasoning");
      } else {
        metadata["reasoning"] = capabilities["reasoning"] === true;
      }
      const model = "model" in args ? stringArg(args, "model") : capabilities["model"];
      if (typeof model === "string" && model.trim()) {
        metadata["model"] = model;
      }
      // The backend silently drops unknown top-level fields.
      mergeScheduleOptions(metadata, args);
      payload["metadata_payload"] = metadata;
    } catch (error) {
      return ToolResult.fail(call.id, errorText(error));
    }
    return this.run(call, () => this.schedules.create(asJson(payload)));
  }

  async update(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult> {
    let scheduleId: string;
    let payload: Payload;
    try {
      const args = toolCallArguments(call);
      scheduleId = requiredString(args, "schedule_id");
      this.requireRoute();
      payload = schedulePayload(args);
      if ("schedule_type" in payload) {
        validateSchedule(payload);
        cleanScheduleParams(payload);
      }
      const hasOptions =
        SCHEDULE_OPTION_KEYS.some((key) => key in args) || "reasoning" in args || "model" in args;
      const touchesSession = "session_mode" in args || "session_id" in args;
      const touchesAction = "action_kind" in args || "notice_payload" in args;
      let existing: Payload | undefined;
      if (Object.keys(payload).length === 0 && !hasOptions && !touchesSession && !touchesAction) {
        throw new RangeError("No schedule fields were supplied");
      }
      if (hasOptions || touchesSession) {
        // The backend replaces metadata_payload wholesale: read the saved task
        // first so untouched options and reasoning/model survive the update.
        existing = record(await this.schedules.get(scheduleId));
        const saved = existing["metadata_payload"];
        const metadata: Payload = record(saved);
        if (hasOptions) {
          mergeScheduleOptions(metadata, args);
          if ("reasoning" in args) {
            metadata["reasoning"] = booleanArg(args, "reasoning");
          }
          if ("model" in args) {
            const model = stringArg(args, "model");
            if (model.trim()) {
              metadata["model"] = model;
            } else {
              delete metadata["model"];
            }
          }
          payload["metadata_payload"] = metadata;
        }
        if (touchesSession) {
          // Validate the final state: clearing session_id while the saved mode
          // stays existing would persist a contradictory task.
          const finalMode =
            typeof args["session_mode"] === "string"
              ? args["session_mode"]
              : text(metadata["session_mode"]);
          const finalSessionId =
            "session_id" in payload ? text(payload["session_id"]) : text(existing["session_id"]);
          if (finalMode === "existing" && !finalSessionId.trim()) {
            throw new RangeError(
              "session_id is required when session_mode is existing (the saved task uses existing mode; supply a session_id or change session_mode)",
            );
          }
        }
      } else {
        validateExistingSession(args);
      }
      if (touchesAction) {
        // The backend rejects a notice task without a payload and an
        // agent_prompt task carrying one.
        const explicitKind = args["action_kind"];
        let finalKind = "";
        if (typeof explicitKind === "string" && explicitKind.trim()) {
          finalKind = actionKindOf(args, "agent_prompt");
          if (
            finalKind === "agent_prompt" &&
            args["notice_payload"] !== null &&
            args["notice_payload"] !== undefined
          ) {
            throw new RangeError(
              "notice_payload is only valid for notice/voice_broadcast schedules",
            );
          }
        }
        if (existing === undefined) {
          const needsSaved =
            finalKind === "" ||
            !("notice_payload" in args) ||
            (finalKind === "agent_prompt" && !text(payload["prompt"]).trim());
          if (needsSaved) {
            existing = record(await this.schedules.get(scheduleId));
          }
        }
        const savedTask: Payload = existing ?? {};
        if (finalKind === "") {
          finalKind = actionKindOf(args, savedActionKind(savedTask));
        }
        if (finalKind === "agent_prompt") {
          payload["notice_payload"] = null;
          if (!text(payload["prompt"]).trim()) {
            const savedPrompt = text(savedTask["prompt"]);
            if (!savedPrompt.trim()) {
              throw new RangeError("prompt is required when switching a schedule to agent_prompt");
            }
            payload["prompt"] = savedPrompt;
          }
        } else {
          payload["notice_payload"] = normalizeNoticePayload(
            "notice_payload" in args ? args["notice_payload"] : savedTask["notice_payload"],
            finalKind,
          );
        }
        payload["action_kind"] = finalKind;
      }
      payload["flow_id"] = flowId(context);
      this.applyRoute(payload);
    } catch (error) {
      return ToolResult.fail(call.id, errorText(error));
    }
    return this.run(call, () => this.schedules.update(scheduleId, asJson(payload)));
  }

  async delete(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult> {
    try {
      const scheduleId = requiredString(toolCallArguments(call), "schedule_id");
      await this.schedules.delete(scheduleId);
      return ToolResult.ok(call.id, { schedule_id: scheduleId, deleted: true });
    } catch (error) {
      return ToolResult.fail(call.id, errorText(error));
    }
  }

  async toggle(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult> {
    try {
      const args = toolCallArguments(call);
      const scheduleId = requiredString(args, "schedule_id");
      const disabled = args["disabled"];
      if (typeof disabled !== "boolean") {
        throw new RangeError("disabled must be boolean");
      }
      const route: QueryMapping = this.route?.query() ?? {};
      const result = disabled
        ? await this.schedules.disable(scheduleId, { route })
        : await this.schedules.enable(scheduleId, { route });
      // The REST client yields {} for a bodiless response.
      return ToolResult.ok(
        call.id,
        isPlainObject(result) && Object.keys(result).length > 0
          ? result
          : { schedule_id: scheduleId, disabled },
      );
    } catch (error) {
      return ToolResult.fail(call.id, errorText(error));
    }
  }

  async runs(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult> {
    let scheduleId: string;
    let limit: number;
    try {
      const args = toolCallArguments(call);
      scheduleId = requiredString(args, "schedule_id");
      limit = limitOf(args["limit"] ?? 10);
    } catch (error) {
      return ToolResult.fail(call.id, errorText(error));
    }
    return this.run(call, () => this.schedules.runs(scheduleId, { offset: 0, limit }));
  }

  private requireRoute(): void {
    if (!this.route?.isComplete) {
      throw new RangeError(
        "Schedule create/update requires a trusted route (client_type plus client_id or device_id); without it the platform would dispatch the task to the user's desktop client. Register ScheduleTools with a ScheduleRoute from the client identity.",
      );
    }
  }

  // The trusted identity always wins: model-supplied client_type/client_id/device_id can
  // never forge the dispatch target.
  private applyRoute(payload: Payload): void {
    if (!this.route) {
      throw new RangeError("Schedule route is not configured");
    }
    payload["client_type"] = this.route.clientType;
    delete payload["client_id"];
    delete payload["device_id"];
    delete payload["principal_id"];
    Object.assign(payload, this.route.query());
    if (this.route.principalId !== undefined) {
      payload["principal_id"] = this.route.principalId;
    }
  }

  private async run(call: ToolCall, operation: () => Promise<unknown>): Promise<ToolResult> {
    try {
      return ToolResult.ok(call.id, await operation());
    } catch (error) {
      return ToolResult.fail(call.id, errorText(error));
    }
  }

  static register(plugins: PluginManager, rest: RestClient, route?: ScheduleRoute): ScheduleTools {
    const tools = new ScheduleTools(rest, route);
    const entries: readonly [
      string,
      string,
      Readonly<Record<string, unknown>>,
      readonly string[],
      ToolHandler,
    ][] = [
      [
        "schedule_list",
        "List platform schedules visible to the current user.",
        { is_template: { type: "boolean" } },
        [],
        tools.list,
      ],
      [
        "schedule_create",
        "Create a platform schedule.",
        SCHEDULE_PROPERTIES,
        ["name", "schedule_type", "prompt"],
        tools.create,
      ],
      [
        "schedule_update",
        "Update selected fields of a platform schedule.",
        { schedule_id: { type: "string" }, ...SCHEDULE_PROPERTIES },
        ["schedule_id"],
        tools.update,
      ],
      [
        "schedule_delete",
        "Delete a platform schedule.",
        { schedule_id: { type: "string" } },
        ["schedule_id"],
        tools.delete,
      ],
      [
        "schedule_toggle",
        "Enable or disable a platform schedule.",
        { schedule_id: { type: "string" }, disabled: { type: "boolean" } },
        ["schedule_id", "disabled"],
        tools.toggle,
      ],
      [
        "schedule_runs",
        "List execution records for a schedule.",
        {
          schedule_id: { type: "string" },
          limit: { type: "integer", minimum: 1, maximum: 100 },
        },
        ["schedule_id"],
        tools.runs,
      ],
    ];
    for (const [name, description, properties, required, handler] of entries) {
      plugins.register(name, handler.bind(tools), {
        definition: toolDefinition(name, description, properties, { required }),
      });
    }
    return tools;
  }
}

function actionKindOf(args: Arguments, fallback: string): string {
  const value = args["action_kind"];
  const kind = typeof value === "string" && value.trim() ? value.trim() : fallback;
  if (!ACTION_KINDS.includes(kind)) {
    throw new RangeError("action_kind must be agent_prompt, notice, or voice_broadcast");
  }
  return kind;
}

/** Whitelists the notice fields; unknown keys are dropped instead of being persisted. */
function normalizeNoticePayload(source: unknown, actionKind: string): Payload {
  if (!isPlainObject(source)) {
    throw new RangeError(`notice_payload object is required for ${actionKind} schedules`);
  }
  const rawText = source["text"];
  const body = typeof rawText === "string" ? rawText.trim() : "";
  if (!body) {
    throw new RangeError("notice_payload.text is required");
  }
  const notice: Payload = { text: body };
  for (const [key, value] of Object.entries(source)) {
    if (key === "text" || value === null || value === undefined) {
      continue;
    }
    if (NOTICE_STRING_FIELDS.has(key)) {
      if (typeof value !== "string" || !value.trim()) {
        throw new RangeError(`notice_payload.${key} must be a non-empty string`);
      }
      const normalized = value.trim();
      if (key === "channel" && !NOTICE_CHANNELS.includes(normalized)) {
        throw new RangeError("notice_payload.channel must be auto, desktop_ws, voice, or inbox");
      }
      if (key === "intent" && !NOTICE_INTENTS.includes(normalized)) {
        throw new RangeError(
          "notice_payload.intent must be info, reminder, task_result, ask, or report",
        );
      }
      notice[key] = normalized;
    } else if (key === "ttl_seconds") {
      if (
        !Number.isInteger(value) ||
        (value as number) < 1 ||
        (value as number) > MAX_NOTICE_TTL_SECONDS
      ) {
        throw new RangeError(
          `notice_payload.ttl_seconds must be between 1 and ${MAX_NOTICE_TTL_SECONDS}`,
        );
      }
      notice[key] = value;
    } else if (key === "deliver_when_offline") {
      if (typeof value !== "boolean") {
        throw new RangeError("notice_payload.deliver_when_offline must be a boolean");
      }
      notice[key] = value;
    }
  }
  return notice;
}

function schedulePayload(args: Arguments): Payload {
  const payload: Payload = {};
  for (const key of SCHEDULE_FIELDS) {
    if (key in args) {
      payload[key] = args[key];
    }
  }
  return payload;
}

/**
 * Moves extension options from tool arguments into metadata. A present-but-wrong-typed
 * value is a parameter error instead of silently deleting the saved option; explicit
 * null/empty clears.
 */
function mergeScheduleOptions(metadata: Payload, args: Arguments): void {
  for (const key of SCHEDULE_OPTION_KEYS) {
    if (!(key in args)) {
      continue;
    }
    const value = args[key];
    if (key === "timeout_seconds") {
      if (value === null) {
        delete metadata[key];
        continue;
      }
      let seconds = NaN;
      if (typeof value === "number") {
        seconds = value;
      } else if (typeof value === "string" && NUMERIC.test(value.trim())) {
        seconds = Number(value.trim());
      }
      if (!Number.isFinite(seconds)) {
        throw new RangeError("timeout_seconds must be a number or numeric string");
      }
      const rounded = Math.floor(seconds + 0.5);
      if (rounded > 0) {
        metadata[key] = rounded;
      } else {
        delete metadata[key];
      }
    } else if (key === "session_mode") {
      if (value === null) {
        delete metadata[key];
        continue;
      }
      if (typeof value !== "string") {
        throw new RangeError("session_mode must be a string");
      }
      if (value.trim()) {
        metadata[key] = value;
      } else {
        delete metadata[key];
      }
    } else {
      if (value === null) {
        delete metadata[key];
        continue;
      }
      if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
        throw new RangeError(`${key} must be an array of strings`);
      }
      if (value.length > 0) {
        metadata[key] = [...value];
      } else {
        delete metadata[key];
      }
    }
  }
}

// The backend requires exactly one of run_at/interval_seconds/cron_expr: null the
// unrelated ones so an over-supplied set does not fail validation.
function cleanScheduleParams(payload: Payload): void {
  const scheduleType = payload["schedule_type"];
  if (scheduleType === "once") {
    payload["interval_seconds"] = null;
    payload["cron_expr"] = null;
  } else if (scheduleType === "interval") {
    payload["run_at"] = null;
    payload["cron_expr"] = null;
  } else if (scheduleType === "cron") {
    payload["run_at"] = null;
    payload["interval_seconds"] = null;
  }
}

function validateExistingSession(args: Arguments): void {
  if (args["session_mode"] === "existing" && !text(args["session_id"]).trim()) {
    throw new RangeError("session_id is required when session_mode is existing");
  }
}

function validateSchedule(args: Arguments): void {
  const scheduleType = requiredString(args, "schedule_type");
  if (scheduleType === "once") {
    requiredString(args, "run_at");
  } else if (scheduleType === "interval") {
    const interval = args["interval_seconds"];
    if (!Number.isInteger(interval) || (interval as number) < 60) {
      throw new RangeError("interval_seconds must be at least 60");
    }
  } else if (scheduleType === "cron") {
    if (requiredString(args, "cron_expr").split(/\s+/).length !== 5) {
      throw new RangeError("cron_expr must contain five fields");
    }
  } else {
    throw new RangeError("schedule_type must be once, interval, or cron");
  }
}

function requiredString(args: Arguments, name: string): string {
  const value = args[name];
  if (typeof value !== "string" || !value.trim()) {
    throw new RangeError(`${name} is required`);
  }
  return value.trim();
}

function stringArg(args: Arguments, name: string): string {
  if (typeof args[name] !== "string") {
    throw new RangeError(`${name} must be a string`);
  }
  return args[name];
}

function booleanArg(args: Arguments, name: string): boolean {
  if (typeof args[name] !== "boolean") {
    throw new RangeError(`${name} must be a boolean`);
  }
  return args[name];
}

function limitOf(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 100) {
    throw new RangeError("limit must be between 1 and 100");
  }
  return value as number;
}

function flowId(context: ToolExecutionContext): string {
  if (!context.flowId?.trim()) {
    throw new RangeError("Schedule tools require a trusted flowId");
  }
  return context.flowId;
}

function savedActionKind(savedTask: Payload): string {
  const savedKind = savedTask["action_kind"];
  return typeof savedKind === "string" && savedKind.trim() ? savedKind : "agent_prompt";
}

function isPlainObject(value: unknown): value is Payload {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// A plain object; anything else yields an empty record.
function record(value: unknown): Payload {
  return isPlainObject(value) ? value : {};
}

function text(value: unknown): string {
  if (value === undefined || value === null || value === false) {
    return "";
  }
  return typeof value === "string" ? value : String(value);
}

function blankToUndefined(value: string | undefined): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asJson(payload: Payload): JsonMapping {
  return payload as JsonMapping;
}

function errorText(error: unknown): string {
  return redact(error instanceof Error ? error.message : error);
}
