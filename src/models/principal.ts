import { ConfigurationError } from "../errors.js";
import type { JsonObject } from "../transport/json.js";

export const NOTICE_CHANNELS: readonly string[] = ["auto", "desktop_ws", "voice", "inbox"];
export const NOTICE_INTENTS: readonly string[] = [
  "info",
  "reminder",
  "task_result",
  "ask",
  "report",
];
export const TODO_DELIVERY_POLICIES: readonly string[] = ["queue_until_online", "fail_if_offline"];
export const MAX_TODO_EXPIRES_IN_SECONDS = 86400;
export const MAX_NOTICE_TTL_SECONDS = 31536000;
export const MAX_NOTICE_PER_HOUR = 60;

/** Body of POST /agents/client/principals/todos; the source principal is fixed by the platform. */
export class TodoCreate {
  readonly targetPrincipalId: string;
  readonly prompt: string;
  readonly flowId: string | undefined;
  readonly requestMode: string | undefined;
  readonly expiresInSeconds: number | undefined;
  readonly deliveryPolicy: string | undefined;
  readonly idempotencyKey: string | undefined;
  readonly files: readonly string[] | undefined;

  constructor(init: {
    readonly targetPrincipalId: string;
    readonly prompt: string;
    readonly flowId?: string;
    readonly requestMode?: string;
    readonly expiresInSeconds?: number;
    readonly deliveryPolicy?: string;
    readonly idempotencyKey?: string;
    readonly files?: readonly string[];
  }) {
    this.targetPrincipalId = init.targetPrincipalId.trim();
    this.prompt = init.prompt.trim();
    if (!this.targetPrincipalId) {
      throw new ConfigurationError("target_principal_id is required");
    }
    if (!this.prompt) {
      throw new ConfigurationError("prompt is required");
    }
    this.flowId = optionalText(init.flowId);
    this.requestMode = optionalText(init.requestMode);
    this.idempotencyKey = optionalText(init.idempotencyKey);
    this.deliveryPolicy = optionalText(init.deliveryPolicy);
    if (
      this.deliveryPolicy !== undefined &&
      !TODO_DELIVERY_POLICIES.includes(this.deliveryPolicy)
    ) {
      throw new ConfigurationError("delivery_policy must be queue_until_online or fail_if_offline");
    }
    this.expiresInSeconds = init.expiresInSeconds;
    if (
      this.expiresInSeconds !== undefined &&
      !(this.expiresInSeconds >= 1 && this.expiresInSeconds <= MAX_TODO_EXPIRES_IN_SECONDS)
    ) {
      throw new ConfigurationError(
        `expires_in_seconds must be within 1..${MAX_TODO_EXPIRES_IN_SECONDS}`,
      );
    }
    this.files = init.files;
  }

  toPayload(): JsonObject {
    const payload: Record<string, unknown> = {
      target_principal_id: this.targetPrincipalId,
      prompt: this.prompt,
    };
    if (this.flowId !== undefined) {
      payload["flow_id"] = this.flowId;
    }
    if (this.requestMode !== undefined) {
      payload["request_mode"] = this.requestMode;
    }
    if (this.expiresInSeconds !== undefined) {
      payload["expires_in_seconds"] = this.expiresInSeconds;
    }
    if (this.deliveryPolicy !== undefined) {
      payload["delivery_policy"] = this.deliveryPolicy;
    }
    if (this.idempotencyKey !== undefined) {
      payload["idempotency_key"] = this.idempotencyKey;
    }
    if (this.files?.length) {
      payload["files"] = [...this.files];
    }
    return payload as JsonObject;
  }
}

/** Body of POST /agents/client/principals/notices; the sender is fixed by the platform. */
export class NoticeCreate {
  readonly targetPrincipalId: string;
  readonly text: string;
  readonly intent: string | undefined;
  readonly channel: string | undefined;
  readonly title: string | undefined;
  readonly ttlSeconds: number | undefined;
  readonly dedupKey: string | undefined;
  readonly correlationId: string | undefined;
  readonly deliverWhenOffline: boolean | undefined;

  constructor(init: {
    readonly targetPrincipalId: string;
    readonly text: string;
    readonly intent?: string;
    readonly channel?: string;
    readonly title?: string;
    readonly ttlSeconds?: number;
    readonly dedupKey?: string;
    readonly correlationId?: string;
    readonly deliverWhenOffline?: boolean;
  }) {
    this.targetPrincipalId = init.targetPrincipalId.trim();
    this.text = init.text.trim();
    if (!this.targetPrincipalId) {
      throw new ConfigurationError("target_principal_id is required");
    }
    if (!this.text) {
      throw new ConfigurationError("text is required");
    }
    this.intent = optionalText(init.intent);
    this.channel = optionalText(init.channel);
    this.title = optionalText(init.title);
    this.dedupKey = optionalText(init.dedupKey);
    this.correlationId = optionalText(init.correlationId);
    if (this.intent !== undefined && !NOTICE_INTENTS.includes(this.intent)) {
      throw new ConfigurationError(`intent must be one of ${NOTICE_INTENTS.join(", ")}`);
    }
    if (this.channel !== undefined && !NOTICE_CHANNELS.includes(this.channel)) {
      throw new ConfigurationError(`channel must be one of ${NOTICE_CHANNELS.join(", ")}`);
    }
    this.ttlSeconds = init.ttlSeconds;
    if (
      this.ttlSeconds !== undefined &&
      !(this.ttlSeconds >= 1 && this.ttlSeconds <= MAX_NOTICE_TTL_SECONDS)
    ) {
      throw new ConfigurationError(`ttl_seconds must be within 1..${MAX_NOTICE_TTL_SECONDS}`);
    }
    this.deliverWhenOffline = init.deliverWhenOffline;
  }

  toPayload(): JsonObject {
    return compact({
      target_principal_id: this.targetPrincipalId,
      text: this.text,
      intent: this.intent,
      channel: this.channel,
      title: this.title,
      ttl_seconds: this.ttlSeconds,
      dedup_key: this.dedupKey,
      correlation_id: this.correlationId,
      deliver_when_offline: this.deliverWhenOffline,
    });
  }
}

/** Body of PUT /agents/client/principals/{id}/notification-policy. */
export class NotificationPolicy {
  readonly channels: readonly string[];
  readonly preferredChannel: string;
  readonly quietHours: string | undefined;
  readonly maxNoticePerHour: number;

  constructor(init: {
    readonly channels: readonly string[];
    readonly preferredChannel?: string;
    readonly quietHours?: string;
    readonly maxNoticePerHour?: number;
  }) {
    this.channels = [...init.channels];
    if (
      this.channels.length === 0 ||
      this.channels.some((channel) => !NOTICE_CHANNELS.includes(channel))
    ) {
      throw new ConfigurationError(
        `channels must be a non-empty subset of ${NOTICE_CHANNELS.join(", ")}`,
      );
    }
    const preferred = init.preferredChannel?.trim() || "auto";
    if (preferred !== "auto" && !NOTICE_CHANNELS.includes(preferred)) {
      throw new ConfigurationError(
        `preferred_channel must be auto or one of ${NOTICE_CHANNELS.join(", ")}`,
      );
    }
    this.preferredChannel = preferred;
    const quiet = init.quietHours?.trim() || "";
    this.quietHours = quiet || undefined;
    if (quiet && !isClockRange(quiet)) {
      throw new ConfigurationError("quiet_hours must use the HH:MM-HH:MM format");
    }
    this.maxNoticePerHour = init.maxNoticePerHour ?? 20;
    if (!(this.maxNoticePerHour >= 1 && this.maxNoticePerHour <= MAX_NOTICE_PER_HOUR)) {
      throw new ConfigurationError(`max_notice_per_hour must be within 1..${MAX_NOTICE_PER_HOUR}`);
    }
  }

  toPayload(): JsonObject {
    return {
      channels: [...this.channels],
      preferred_channel: this.preferredChannel,
      quiet_hours: this.quietHours ?? null,
      max_notice_per_hour: this.maxNoticePerHour,
    };
  }
}

function optionalText(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function compact(value: Record<string, unknown>): JsonObject {
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== undefined),
  ) as JsonObject;
}

function isClockRange(value: string): boolean {
  const separator = value.indexOf("-");
  if (separator < 0) {
    return false;
  }
  return isClock(value.slice(0, separator)) && isClock(value.slice(separator + 1));
}

function isClock(value: string): boolean {
  if (value.length !== 5 || value[2] !== ":") {
    return false;
  }
  const hour = value.slice(0, 2);
  const minute = value.slice(3);
  if (!/^\d+$/.test(hour) || !/^\d+$/.test(minute)) {
    return false;
  }
  return Number(hour) <= 23 && Number(minute) <= 59;
}
