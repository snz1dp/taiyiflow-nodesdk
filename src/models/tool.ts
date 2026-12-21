import { z } from "zod";
import { ProtocolError } from "../errors.js";
import { EventType } from "./constants.js";
import { StreamEvent } from "./stream-event.js";
import { isRecord, looseWireModel, strictWireModel } from "./wire.js";

// The platform serializes an absent optional text as null; keep the public shape `string | undefined`.
const text = z
  .string()
  .nullable()
  .optional()
  .transform((value) => value ?? undefined);

function readText(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

const toolCallModel = looseWireModel("ToolCall", {
  id: z.string().default(""),
  name: z.string(),
  arguments: z.unknown().optional(),
  type: text,
  flow_id: text,
  session_id: text,
  run_id: text,
  message_id: text,
});

export type ToolCall = ReturnType<typeof toolCallModel.fromWire>;
export type ToolCallWire = ReturnType<typeof toolCallModel.toWire>;

export const ToolCall = {
  fromWire: toolCallModel.fromWire,
  toWire: toolCallModel.toWire,
  fromEvent(
    event: StreamEvent,
    defaults: { readonly defaultFlowId: string; readonly defaultSessionId: string },
  ): ToolCall {
    const data = event.data;
    if (!isRecord(data)) {
      throw new ProtocolError("Tool event data must be an object");
    }
    const functionOrCommand = data["function"] ?? data["command"];
    if (!isRecord(functionOrCommand)) {
      throw new ProtocolError("Tool event is missing function or command");
    }
    const context = isRecord(data["context"]) ? data["context"] : {};
    const defaultName = event.event === EventType.BUILT_IN ? "shell_exec" : "unknown";
    const timeoutSeconds = data["timeout_seconds"];
    return toolCallModel.fromWire({
      id: String(functionOrCommand["id"] ?? ""),
      name: String(functionOrCommand["name"] || defaultName),
      arguments: functionOrCommand["arguments"],
      type: event.event,
      flow_id: String(data["flow_id"] || defaults.defaultFlowId),
      session_id: String(context["session_id"] || defaults.defaultSessionId),
      run_id: readText(context["run_id"]),
      message_id: readText(context["message_id"]),
      // Kept as an extra field: the server-side budget a long tool must stay within.
      timeout_seconds: typeof timeoutSeconds === "number" ? timeoutSeconds : undefined,
    });
  },
};

export function toolCallArguments(toolCall: ToolCall): Readonly<Record<string, unknown>> {
  if (toolCall.arguments === undefined) {
    return {};
  }
  if (!isRecord(toolCall.arguments)) {
    throw new ProtocolError("Tool arguments must be an object");
  }
  return toolCall.arguments;
}

const toolSuspendPayloadModel = strictWireModel("ToolSuspendPayload", {
  result: z.unknown().optional(),
  response: z.string().optional(),
  deadline: z
    .string()
    .refine((value) => Number.isFinite(Date.parse(value)), {
      message: "suspend deadline must be an ISO 8601 timestamp",
    })
    .optional(),
});

/** Client tool suspension declaration. `resultToken` must never be logged or persisted. */
export type ToolSuspendPayload = ReturnType<typeof toolSuspendPayloadModel.fromWire>;

const toolResultModel = strictWireModel("ToolResult", {
  tool_call_id: z.string(),
  success: z.boolean().optional(),
  result: z.unknown().optional(),
  error: text,
  suspend: toolSuspendPayloadModel.schema.optional(),
});

export type ToolResult = ReturnType<typeof toolResultModel.fromWire>;
export type ToolResultWire = ReturnType<typeof toolResultModel.toWire>;

export const ToolResult = {
  fromWire: toolResultModel.fromWire,
  toWire: toolResultModel.toWire,
  ok(toolCallId: string, result?: unknown): ToolResult {
    return { toolCallId, success: true, result };
  },
  fail(toolCallId: string, error: string): ToolResult {
    return { toolCallId, success: false, error };
  },
  /** Accepted-but-not-finished: the platform waits for an external final result. */
  suspended(
    toolCallId: string,
    init: {
      readonly result?: unknown;
      readonly response?: string;
      readonly deadline?: string;
    } = {},
  ): ToolResult {
    return { toolCallId, suspend: init };
  },
};

export function isSuspend(toolResult: ToolResult): boolean {
  return toolResult.suspend !== undefined;
}

const suspendedToolResultItemModel = strictWireModel("SuspendedToolResultItem", {
  call_id: text,
  run_id: text,
  correlation_id: text,
  success: z.boolean().optional(),
  result: z.unknown().optional(),
  error: text,
});

/** One final-result backfill entry; `callId` and `correlationId` are mutually exclusive locators. */
export type SuspendedToolResultItem = ReturnType<typeof suspendedToolResultItemModel.fromWire>;
export const SuspendedToolResultItem = {
  fromWire: suspendedToolResultItemModel.fromWire,
  toWire: suspendedToolResultItemModel.toWire,
};

const toolSuspendAckModel = looseWireModel("ToolSuspendAck", {
  correlation_id: z.string(),
  deadline: text,
  notify: z.boolean().default(true),
  todo_url: text,
});

/** Server acknowledgement of a suspension report. */
export type ToolSuspendAck = ReturnType<typeof toolSuspendAckModel.fromWire>;
export const ToolSuspendAck = { fromWire: toolSuspendAckModel.fromWire };

const suspendedToolResultSubmitResultModel = looseWireModel("SuspendedToolResultSubmitResult", {
  checkpoint_id: z.string(),
  run_id: z.string(),
  session_id: z.string(),
  status: z.string(),
  changed: z.boolean(),
  ready: z.boolean(),
  waiting_call_ids: z.array(z.string()).default([]),
  uncertain_call_ids: z.array(z.string()).default([]),
});

/** Response of `POST /run/sessions/{sid}/tool-results`. */
export type SuspendedToolResultSubmitResult = ReturnType<
  typeof suspendedToolResultSubmitResultModel.fromWire
>;
export const SuspendedToolResultSubmitResult = {
  fromWire: suspendedToolResultSubmitResultModel.fromWire,
};

const approvalTallyModel = looseWireModel("ApprovalTally", {
  approved_by: z.array(z.string()).default([]),
  rejected_by: z.array(z.string()).default([]),
  pending: z.array(z.string()).default([]),
  approve_threshold: z.int().default(1),
  reject_min: z.int().default(1),
  outcome: z.string().default("pending"),
  reason: z.string().nullable().optional(),
});

/** Multi-approver tally snapshot; absent on a call means any-mode. */
export type ApprovalTally = ReturnType<typeof approvalTallyModel.fromWire>;
export const ApprovalTally = { fromWire: approvalTallyModel.fromWire };

const waitingToolCallModel = looseWireModel("WaitingToolCall", {
  call_id: z.string(),
  status: z.string(),
  run_id: text,
  session_id: text,
  session_title: text,
  flow_id: text,
  tool_name: text,
  requester_user_id: text,
  requester_name: text,
  requester_kind: text,
  correlation_id: text,
  result: z.unknown().optional(),
  response: text,
  suspended_at: text,
  deadline: text,
  approver_user_ids: z.array(z.string()).default([]),
  approval: z.record(z.string(), z.unknown()).default({}),
  notify: z.boolean().default(true),
  tally: approvalTallyModel.looseSchema.nullable().optional(),
});

/** Suspended tool call view; secrets are already stripped by the platform. */
export type WaitingToolCall = ReturnType<typeof waitingToolCallModel.fromWire>;
export const WaitingToolCall = { fromWire: waitingToolCallModel.fromWire };

const toolDecisionResultModel = looseWireModel("ToolDecisionResult", {
  decision: z.string(),
  outcome: z.string(),
  tally: approvalTallyModel.looseSchema.nullable().optional(),
  changed: z.boolean().default(false),
  ready: z.boolean().default(false),
});

/** Response of `POST /run/tool-calls/{run}/{call}/decisions`. */
export type ToolDecisionResult = ReturnType<typeof toolDecisionResultModel.fromWire>;
export const ToolDecisionResult = { fromWire: toolDecisionResultModel.fromWire };
