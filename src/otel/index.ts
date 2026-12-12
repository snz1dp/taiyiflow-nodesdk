/**
 * Optional OpenTelemetry adapter for the core telemetry seam. Importing this subpath requires
 * `@opentelemetry/api`; the core package never loads it. Exporters, samplers and the resource
 * are left to the application: pass the providers it configured.
 *
 *   const telemetry = createOtelTelemetry({ tracerProvider, meterProvider });
 *   const agent = new TaiyiAgent({ telemetry, ... });
 *   const worker = new DigitalWorker({ telemetry, ... });
 */
import {
  metrics,
  SpanStatusCode,
  trace,
  type MeterProvider,
  type TracerProvider,
} from "@opentelemetry/api";

import { redact } from "../errors.js";
import type { Telemetry } from "../instrumentation.js";

export type { Telemetry, TelemetryAttributes, TelemetrySpan } from "../instrumentation.js";

const INSTRUMENTATION_NAME = "taiyiflow-sdk";

/** Providers the adapter reads; omitted ones fall back to the globally registered ones. */
export interface OtelTelemetryInit {
  /** Defaults to the globally registered tracer provider. */
  readonly tracerProvider?: TracerProvider;
  /** Defaults to the globally registered meter provider. */
  readonly meterProvider?: MeterProvider;
}

/**
 * Adapts the SDK telemetry seam to OpenTelemetry. Spans stay independent of each other and
 * carry identifiers and states only; a cancellation is recorded as `cancelled`, not as an error.
 */
export function createOtelTelemetry(init: OtelTelemetryInit = {}): Telemetry {
  const tracer = (init.tracerProvider ?? trace.getTracerProvider()).getTracer(INSTRUMENTATION_NAME);
  const meter = (init.meterProvider ?? metrics.getMeterProvider()).getMeter(INSTRUMENTATION_NAME);
  const chatDuration = meter.createHistogram("chat_duration", {
    unit: "ms",
    description: "Session stream duration",
  });
  const toolDuration = meter.createHistogram("tool_duration", {
    unit: "ms",
    description: "Tool dispatch chain duration",
  });
  const wsReconnects = meter.createCounter("ws_reconnect_count", {
    description: "Automatic stream recovery attempts",
  });
  const outboxDepth = meter.createObservableGauge("outbox_depth", {
    description: "Report outbox entries awaiting delivery or reconciliation",
  });

  return {
    startSpan(name, attributes) {
      const span = tracer.startSpan(name, { attributes });
      let ended = false;
      return {
        setAttribute: (key, value) => void span.setAttribute(key, value),
        end: (end) => {
          if (ended) {
            return;
          }
          ended = true;
          if (end?.cancelled && !end.error) {
            span.setAttribute("cancelled", true);
          } else if (end?.error !== undefined) {
            const type = end.error instanceof Error ? end.error.name : typeof end.error;
            const message = redact(end.error);
            span.setAttribute("error.type", type);
            span.addEvent("exception", { "exception.type": type, "exception.message": message });
            span.setStatus({ code: SpanStatusCode.ERROR, message });
          }
          span.end();
        },
      };
    },
    recordDuration(name, durationMs, attributes) {
      (name === "chat_duration" ? chatDuration : toolDuration).record(durationMs, attributes);
    },
    addCount(_name, amount, attributes) {
      wsReconnects.add(amount, attributes);
    },
    observeGauge(_name, read) {
      outboxDepth.addCallback((result) => result.observe(read()));
    },
  };
}
