/**
 * Telemetry seam. The core reports spans and metrics to a `Telemetry` and never imports a
 * telemetry SDK; `taiyiflow-sdk/otel` adapts this interface to OpenTelemetry.
 *
 * Attributes carry identifiers and states only: never tokens, credential headers, message
 * bodies or tool result payloads.
 */
export type TelemetryValue = string | number | boolean;

export type TelemetryAttributes = Readonly<Record<string, TelemetryValue>>;

export interface TelemetrySpan {
  setAttribute(key: string, value: TelemetryValue): void;
  /** Ends the span; a user cancellation is not an error. */
  end(init?: { readonly error?: unknown; readonly cancelled?: boolean }): void;
}

export interface Telemetry {
  /** Starts an independent span; spans are never parents of each other. */
  startSpan(name: string, attributes?: TelemetryAttributes): TelemetrySpan | undefined;
  recordDuration(
    name: "chat_duration" | "tool_duration",
    durationMs: number,
    attributes: TelemetryAttributes,
  ): void;
  addCount(name: "ws_reconnect_count", amount: number, attributes: TelemetryAttributes): void;
  /** Registers a gauge that is read while the telemetry is active. */
  observeGauge(name: "outbox_depth", read: () => number): void;
}

export function endSpan(
  span: TelemetrySpan | undefined,
  init?: { readonly error?: unknown; readonly cancelled?: boolean },
): void {
  span?.end(init);
}

export function definedAttributes(
  attributes: Readonly<Record<string, TelemetryValue | undefined>>,
): TelemetryAttributes {
  const defined: Record<string, TelemetryValue> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (value !== undefined) {
      defined[key] = value;
    }
  }
  return defined;
}
