import { ApiError, ConfigurationError } from "../errors.js";
import { Delivery } from "../models/delivery.js";
import { NoticeCreate, NotificationPolicy, TodoCreate } from "../models/principal.js";
import type { JsonObject, JsonMapping, JsonValue, QueryMapping } from "./json.js";
import { jsonObject, recordText } from "./json.js";
import { appendQuery, pathSegment, type RestClient, type RequestOptions } from "./rest.js";

export class ScheduleClient {
  private static readonly BASE = "/api/v1/agents/client/schedules";

  constructor(private readonly rest: RestClient) {}

  list(init: { filters?: QueryMapping } & RequestOptions = {}): Promise<unknown> {
    const { filters, ...options } = init;
    return this.rest.get(ScheduleClient.BASE, { ...options, params: filters });
  }

  get(scheduleId: string, options: RequestOptions = {}): Promise<unknown> {
    return this.rest.get(this.path(scheduleId), options);
  }

  create(schedule: JsonMapping, options: RequestOptions = {}): Promise<unknown> {
    return this.rest.post(ScheduleClient.BASE, schedule, options);
  }

  update(
    scheduleId: string,
    schedule: JsonMapping,
    options: RequestOptions = {},
  ): Promise<unknown> {
    return this.rest.patch(this.path(scheduleId), schedule, options);
  }

  async delete(scheduleId: string, options: RequestOptions = {}): Promise<void> {
    await this.rest.delete(this.path(scheduleId), options);
  }

  enable(
    scheduleId: string,
    init: { route?: QueryMapping } & RequestOptions = {},
  ): Promise<unknown> {
    const { route, ...options } = init;
    return this.rest.post(`${this.path(scheduleId)}/enable`, undefined, {
      ...options,
      params: route,
    });
  }

  disable(
    scheduleId: string,
    init: { route?: QueryMapping } & RequestOptions = {},
  ): Promise<unknown> {
    const { route, ...options } = init;
    return this.rest.post(`${this.path(scheduleId)}/disable`, undefined, {
      ...options,
      params: route,
    });
  }

  runs(
    scheduleId: string,
    init: { offset?: number; limit?: number; filters?: QueryMapping } & RequestOptions = {},
  ): Promise<unknown> {
    const { offset = 0, limit = 20, filters = {}, ...options } = init;
    return this.rest.get(`${this.path(scheduleId)}/runs`, {
      ...options,
      params: { ...filters, offset, limit },
    });
  }

  report(runRecordId: string, report: JsonMapping, options: RequestOptions = {}): Promise<unknown> {
    return this.rest.post(
      `${ScheduleClient.BASE}/runs/${pathSegment(runRecordId)}/report`,
      report,
      options,
    );
  }

  private path(scheduleId: string): string {
    return `${ScheduleClient.BASE}/${pathSegment(scheduleId)}`;
  }
}

export interface CollaborationVersion {
  readonly expectedVersion?: number;
}

export class CollaborationTaskClient {
  private static readonly BASE = "/api/v1/agents/client/collaborations";

  constructor(private readonly rest: RestClient) {}

  create(payload: JsonMapping, options: RequestOptions = {}): Promise<unknown> {
    return this.rest.post(CollaborationTaskClient.BASE, payload, options);
  }

  get(taskId: string, options: RequestOptions = {}): Promise<unknown> {
    return this.rest.get(this.path(taskId), options);
  }

  list(init: { filters?: QueryMapping } & RequestOptions = {}): Promise<unknown> {
    const { filters, ...options } = init;
    return this.rest.get(CollaborationTaskClient.BASE, { ...options, params: filters });
  }

  cancel(
    taskId: string,
    requestId: string,
    init: CollaborationVersion & RequestOptions = {},
  ): Promise<unknown> {
    const { expectedVersion, ...options } = init;
    return this.rest.post(
      `${this.path(taskId)}/cancel`,
      withVersion({ request_id: requestId }, expectedVersion),
      options,
    );
  }

  /** REST twin of the WS task.* events; `event` is ack/status/result/error. A conflict is 409. */
  feedback(
    taskId: string,
    event: string,
    fields: JsonObject,
    options: RequestOptions = {},
  ): Promise<unknown> {
    return this.rest.post(`${this.path(taskId)}/feedback`, { ...fields, event }, options);
  }

  /** dispatched -> acknowledged; with a version the transition is validated strictly (409). */
  acknowledged(taskId: string, init: CollaborationVersion & RequestOptions = {}): Promise<unknown> {
    return this.transition(taskId, { status: "acknowledged" }, init);
  }

  running(
    taskId: string,
    progress?: JsonValue,
    init: CollaborationVersion & RequestOptions = {},
  ): Promise<unknown> {
    return this.progressPayload(taskId, progress, init, "running");
  }

  /**
   * In-flight progress update: `status_payload` only. The platform rejects running -> running
   * (409); omitting status skips the transition check.
   */
  progress(
    taskId: string,
    progress?: JsonValue,
    init: CollaborationVersion & RequestOptions = {},
  ): Promise<unknown> {
    return this.progressPayload(taskId, progress, init, undefined);
  }

  success(
    taskId: string,
    result?: JsonValue,
    init: CollaborationVersion & RequestOptions = {},
  ): Promise<unknown> {
    return this.transition(
      taskId,
      { status: "success", result_payload: objectPayload(result, "result") },
      init,
    );
  }

  failure(
    taskId: string,
    error?: string,
    init: CollaborationVersion & RequestOptions = {},
  ): Promise<unknown> {
    return this.transition(
      taskId,
      { status: "failed", error_message: error?.trim() || "Task execution failed" },
      init,
    );
  }

  /**
   * The backend rejects this transition (422): its status enum has no cancelled. Kept for
   * wire-contract parity only; the authoritative confirmation is the collaboration WS task.status.
   */
  cancelled(
    taskId: string,
    cancelRequestId: string,
    init: CollaborationVersion & RequestOptions = {},
  ): Promise<unknown> {
    return this.transition(
      taskId,
      { status: "cancelled", status_payload: { cancel_request_id: cancelRequestId } },
      init,
    );
  }

  private progressPayload(
    taskId: string,
    progress: JsonValue | undefined,
    init: CollaborationVersion & RequestOptions,
    status: "running" | undefined,
  ): Promise<unknown> {
    const payload: Record<string, unknown> = {};
    if (status !== undefined) {
      payload["status"] = status;
    }
    if (progress !== undefined && progress !== null) {
      payload["status_payload"] = objectPayload(progress, "progress");
    }
    return this.transition(taskId, payload, init);
  }

  private transition(
    taskId: string,
    payload: Record<string, unknown>,
    init: CollaborationVersion & RequestOptions,
  ): Promise<unknown> {
    const { expectedVersion, ...options } = init;
    return this.rest.patch(this.path(taskId), withVersion(payload, expectedVersion), options);
  }

  private path(taskId: string): string {
    return `${CollaborationTaskClient.BASE}/${pathSegment(taskId)}`;
  }
}

function withVersion(
  payload: Record<string, unknown>,
  expectedVersion: number | undefined,
): Record<string, unknown> {
  if (expectedVersion !== undefined) {
    payload["expected_version"] = expectedVersion;
  }
  return payload;
}

function objectPayload(
  value: JsonValue | undefined | null,
  field: string,
): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : { [field]: value };
}

export interface NotificationReadResult {
  readonly notificationId: string;
  readonly readAt: string | undefined;
}

/** Notification REST fallback for the unread pull after a restart. */
export class NotificationClient {
  private static readonly BASE = "/api/v1/client/notifications";

  constructor(private readonly rest: RestClient) {}

  async recent(limit = 100, options: RequestOptions = {}): Promise<Delivery[]> {
    if (!(limit >= 1 && limit <= 100)) {
      throw new RangeError("limit must be within 1..100");
    }
    const response = jsonObject(
      await this.rest.get(`${NotificationClient.BASE}/recent`, {
        ...options,
        params: { limit },
      }),
      "Notification recent list",
    );
    const items = response["notifications"];
    if (!Array.isArray(items)) {
      return [];
    }
    return items
      .filter((item): item is Record<string, unknown> => isObject(item))
      .map((item) => Delivery.fromWire(item));
  }

  /** Marks read by notification_id (not delivery_id); 404 when missing or expired. */
  async markRead(
    notificationId: string,
    options: RequestOptions = {},
  ): Promise<NotificationReadResult> {
    if (!notificationId.trim()) {
      throw new RangeError("notification_id is required");
    }
    const response = jsonObject(
      await this.rest.post(
        `${NotificationClient.BASE}/${pathSegment(notificationId)}/read`,
        undefined,
        options,
      ),
      "Notification mark read",
    );
    return {
      notificationId: recordText(response, "notification_id") ?? notificationId,
      readAt: recordText(response, "read_at"),
    };
  }
}

export class McpServerClient {
  private static readonly BASE = "/api/v1/agents/mcp/servers";

  constructor(private readonly rest: RestClient) {}

  list(flowId: string, init: { clientType?: string } & RequestOptions = {}): Promise<unknown> {
    const { clientType = "web", ...options } = init;
    return this.rest.get(McpServerClient.BASE, {
      ...options,
      params: { flow_id: flowId, client_type: clientType },
    });
  }

  create(server: JsonMapping, options: RequestOptions = {}): Promise<unknown> {
    return this.rest.post(McpServerClient.BASE, server, options);
  }

  update(serverId: string, server: JsonMapping, options: RequestOptions = {}): Promise<unknown> {
    return this.rest.post(this.path(serverId), server, options);
  }

  async delete(serverId: string, options: RequestOptions = {}): Promise<void> {
    await this.rest.delete(this.path(serverId), options);
  }

  setEnabled(serverId: string, enabled: boolean, options: RequestOptions = {}): Promise<unknown> {
    return this.rest.postForm(
      `${this.path(serverId)}/status`,
      { enabled: String(enabled) },
      options,
    );
  }

  private path(serverId: string): string {
    return `${McpServerClient.BASE}/${pathSegment(serverId)}`;
  }
}

/** Run/message intention records, used as a fallback after stream close. */
export class IntentionClient {
  constructor(private readonly rest: RestClient) {}

  forRun(
    flowId: string,
    runId: string,
    options: RequestOptions = {},
  ): Promise<JsonObject | undefined> {
    return this.getOrNull(
      `/api/v1/agents/flows/${pathSegment(flowId)}/runs/${pathSegment(runId)}/intention`,
      options,
    );
  }

  forMessage(
    flowId: string,
    messageId: string,
    options: RequestOptions = {},
  ): Promise<JsonObject | undefined> {
    return this.getOrNull(
      `/api/v1/agents/flows/${pathSegment(flowId)}/messages/${pathSegment(messageId)}/intention`,
      options,
    );
  }

  private async getOrNull(path: string, options: RequestOptions): Promise<JsonObject | undefined> {
    try {
      return jsonObject(await this.rest.get(path, options), "Intention") as JsonObject;
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        return undefined;
      }
      throw error;
    }
  }
}

/**
 * Todo dispatch and notification policy. `/agents/client/principals/*` needs an account
 * credential; error details pass through as `ApiError`.
 */
export class PrincipalClient {
  private static readonly BASE = "/api/v1/agents/client/principals";

  constructor(private readonly rest: RestClient) {}

  /** 201 with the collaboration task; `id` is the todo task id. */
  createTodo(request: TodoCreate, options: RequestOptions = {}): Promise<unknown> {
    return this.rest.post(`${PrincipalClient.BASE}/todos`, request.toPayload(), options);
  }

  /** 201 with the notice (notification_id, sender_principal_id, deliveries). */
  createNotice(request: NoticeCreate, options: RequestOptions = {}): Promise<unknown> {
    return this.rest.post(`${PrincipalClient.BASE}/notices`, request.toPayload(), options);
  }

  getNotificationPolicy(principalId: string, options: RequestOptions = {}): Promise<unknown> {
    return this.rest.get(this.policyPath(principalId), options);
  }

  updateNotificationPolicy(
    principalId: string,
    policy: NotificationPolicy,
    options: RequestOptions = {},
  ): Promise<unknown> {
    return this.rest.request("PUT", this.policyPath(principalId), {
      ...options,
      json: policy.toPayload(),
    });
  }

  private policyPath(principalId: string): string {
    const trimmed = principalId.trim();
    if (!trimmed) {
      throw new ConfigurationError("principal_id is required");
    }
    return `${PrincipalClient.BASE}/${pathSegment(trimmed)}/notification-policy`;
  }
}

/**
 * Initiator-side directory for remote subtask dispatch. Callers must filter out connections
 * with `can_receive_task == false` before dispatching; the SDK does not filter them.
 */
export class ClientDirectoryClient {
  constructor(private readonly rest: RestClient) {}

  async onlineDesktops(options: RequestOptions = {}): Promise<JsonObject> {
    return jsonObject(
      await this.rest.get("/api/v1/agents/client/online-desktops", options),
      "Online desktops",
    ) as JsonObject;
  }

  async principals(options: RequestOptions = {}): Promise<JsonObject> {
    return jsonObject(
      await this.rest.get("/api/v1/agents/client/principals", options),
      "Principals",
    ) as JsonObject;
  }
}

/** Quota and credit preflight. HTTP 4003 is a WebSocket close code, not an HTTP status. */
export class QuotaCreditClient {
  constructor(private readonly rest: RestClient) {}

  async currentUsage(options: RequestOptions = {}): Promise<JsonObject> {
    return object(await this.rest.get("/api/v1/quotas/usage/current", options), "Quota usage");
  }

  async checkQuota(requiredCredits: number, options: RequestOptions = {}): Promise<JsonObject> {
    if (requiredCredits < 1) {
      throw new ConfigurationError("required_credits must be >= 1");
    }
    return object(
      await this.rest.post("/api/v1/quotas/check", { required_credits: requiredCredits }, options),
      "Quota check",
    );
  }

  async balance(init: { ownerAppId?: string } & RequestOptions = {}): Promise<JsonObject> {
    const { ownerAppId, ...options } = init;
    return object(
      await this.rest.get(
        appendQuery("/api/v1/credits/balance", { owner_appid: ownerAppId }),
        options,
      ),
      "Credit balance",
    );
  }

  async checkCredits(
    init: {
      readonly modelKey: string;
      readonly modelFeature?: string;
      readonly estimatedInputTokens?: number;
      readonly estimatedOutputTokens?: number;
      readonly ownerAppId?: string;
    } & RequestOptions,
  ): Promise<JsonObject> {
    const {
      modelKey,
      modelFeature,
      estimatedInputTokens,
      estimatedOutputTokens,
      ownerAppId,
      ...options
    } = init;
    const body: Record<string, unknown> = { model_key: modelKey };
    if (modelFeature !== undefined) {
      body["model_feature"] = modelFeature;
    }
    if (estimatedInputTokens !== undefined) {
      body["estimated_input_tokens"] = estimatedInputTokens;
    }
    if (estimatedOutputTokens !== undefined) {
      body["estimated_output_tokens"] = estimatedOutputTokens;
    }
    if (ownerAppId !== undefined) {
      body["owner_appid"] = ownerAppId;
    }
    return object(
      await this.rest.post("/api/v1/credits/check", body as JsonMapping, options),
      "Credit check",
    );
  }
}

/**
 * Liveness/readiness probes and server version.
 *
 * All endpoints require authentication: the gateway intercepts anonymous access
 * to `/health` and `/api/health_check` with a 302/401 redirect
 * (confirmed by integration testing 2026-12-14).
 */
export class PlatformProbeClient {
  constructor(private readonly rest: RestClient) {}

  async health(): Promise<JsonObject> {
    return object(await this.rest.get("/health"), "Health probe");
  }

  async healthCheck(): Promise<JsonObject> {
    return object(await this.rest.get("/api/health_check"), "Health check");
  }

  async version(options: RequestOptions = {}): Promise<JsonObject> {
    return object(await this.rest.get("/api/v1/version", options), "Server version");
  }
}

export interface AgentAppListInit extends RequestOptions {
  readonly installedOnly?: boolean;
  readonly offset?: number;
  readonly limit?: number;
}

/** Read-only agent app catalog; installation lifecycle stays on the platform/desktop. */
export class AgentAppClient {
  private static readonly BASE = "/api/v1/agents/agent-apps";

  constructor(private readonly rest: RestClient) {}

  list(init: AgentAppListInit = {}): Promise<unknown> {
    const { installedOnly, offset = 0, limit = 100, ...options } = init;
    return this.rest.get(AgentAppClient.BASE, {
      ...options,
      params: { installed_only: installedOnly, offset, limit },
    });
  }

  async get(appId: string, options: RequestOptions = {}): Promise<JsonObject> {
    return object(
      await this.rest.get(`${AgentAppClient.BASE}/${pathSegment(appId)}`, options),
      "Agent app",
    );
  }

  /** Download artifacts may be zip/tgz/tar.gz. */
  download(appId: string, options: RequestOptions = {}): Promise<Uint8Array> {
    return this.rest.getBytes(`${AgentAppClient.BASE}/${pathSegment(appId)}/download`, options);
  }

  /** 404 for non-image icons. */
  icon(appId: string, options: RequestOptions = {}): Promise<Uint8Array> {
    return this.rest.getBytes(`${AgentAppClient.BASE}/${pathSegment(appId)}/icon`, options);
  }
}

export interface AgentPluginListInit extends RequestOptions {
  readonly installedOnly?: boolean;
  readonly agentAppId?: string;
  readonly terminalType?: string;
  readonly offset?: number;
  readonly limit?: number;
}

/** Read-only agent plugin catalog; install/uninstall/enable are desktop lifecycle operations. */
export class AgentPluginClient {
  private static readonly BASE = "/api/v1/agents/plugins";

  constructor(private readonly rest: RestClient) {}

  list(init: AgentPluginListInit = {}): Promise<unknown> {
    const { installedOnly, agentAppId, terminalType, offset = 0, limit = 100, ...options } = init;
    return this.rest.get(AgentPluginClient.BASE, {
      ...options,
      params: {
        installed_only: installedOnly,
        agent_app_id: agentAppId,
        terminal_type: terminalType,
        offset,
        limit,
      },
    });
  }

  async get(pluginId: string, options: RequestOptions = {}): Promise<JsonObject> {
    return object(
      await this.rest.get(`${AgentPluginClient.BASE}/${pathSegment(pluginId)}`, options),
      "Agent plugin",
    );
  }

  download(pluginId: string, options: RequestOptions = {}): Promise<Uint8Array> {
    return this.rest.getBytes(
      `${AgentPluginClient.BASE}/${pathSegment(pluginId)}/download`,
      options,
    );
  }
}

function object(value: unknown, operation: string): JsonObject {
  return jsonObject(value, operation) as JsonObject;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
