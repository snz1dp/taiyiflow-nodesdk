import type { JsonValue } from "../transport/json.js";

/** Notification delivery as built by the platform; the full record is kept in `raw`. */
export class Delivery {
  private constructor(
    readonly notificationId: string | undefined,
    readonly deliveryId: string | undefined,
    readonly senderPrincipalId: string | undefined,
    readonly targetPrincipalId: string | undefined,
    readonly intent: string | undefined,
    readonly channelHint: string | undefined,
    readonly correlationId: string | undefined,
    readonly dedupKey: string | undefined,
    readonly payload: JsonValue | undefined,
    readonly category: string | undefined,
    readonly level: string | undefined,
    readonly title: string | undefined,
    readonly content: JsonValue | undefined,
    readonly createdAt: string | undefined,
    readonly expiresAt: string | undefined,
    readonly metadata: JsonValue | undefined,
    readonly deliveryStatus: string | undefined,
    readonly attemptCount: number | undefined,
    readonly ackAt: string | undefined,
    readonly readAt: string | undefined,
    readonly ackKind: string | undefined,
    readonly playAt: string | undefined,
    readonly raw: Readonly<Record<string, unknown>>,
  ) {}

  static fromWire(value: Readonly<Record<string, unknown>>): Delivery {
    const delivery = value["delivery"];
    const nested =
      typeof delivery === "object" && delivery !== null && !Array.isArray(delivery)
        ? (delivery as Record<string, unknown>)
        : {};
    const attemptCount = nested["attempt_count"];
    return new Delivery(
      text(value, "notification_id"),
      text(value, "delivery_id"),
      text(value, "sender_principal_id"),
      text(value, "target_principal_id"),
      text(value, "intent"),
      text(value, "channel_hint"),
      text(value, "correlation_id"),
      text(value, "dedup_key"),
      json(value["payload"]),
      text(value, "category"),
      text(value, "level"),
      text(value, "title"),
      json(value["content"]),
      text(value, "created_at"),
      text(value, "expires_at"),
      json(value["metadata"]),
      text(nested, "status"),
      typeof attemptCount === "number" && Number.isInteger(attemptCount) ? attemptCount : undefined,
      text(nested, "ack_at"),
      text(nested, "read_at"),
      text(nested, "ack_kind"),
      text(nested, "play_at"),
      value,
    );
  }

  get acknowledged(): boolean {
    return this.ackAt !== undefined;
  }

  get read(): boolean {
    return this.readAt !== undefined;
  }
}

function text(value: Readonly<Record<string, unknown>>, field: string): string | undefined {
  const item = value[field];
  return typeof item === "string" ? item : undefined;
}

function json(value: unknown): JsonValue | undefined {
  return value === undefined ? undefined : (structuredClone(value) as JsonValue);
}
