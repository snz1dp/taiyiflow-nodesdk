export const EventType = {
  MESSAGE: "message",
  HEARTBEAT: "heartbeat",
  ERROR: "error",
  CLOSE: "close",
  CUSTOM: "custom",
  BYTES: "bytes",
  TOOL_CALL: "tool_call",
  FILE_WRITTEN: "file_written",
  CLIENT_TOOL: "client_tool",
  MCP_TOOL: "mcp_tool",
  BUILT_IN: "built_in",
} as const;

export type EventType = (typeof EventType)[keyof typeof EventType];

export const TOOL_EVENT_TYPES: readonly string[] = [
  EventType.TOOL_CALL,
  EventType.CLIENT_TOOL,
  EventType.MCP_TOOL,
  EventType.BUILT_IN,
];

export const CloseCode = {
  NORMAL: 1000,
  // Server draining for a restart: a recoverable disconnect, not an error.
  SERVICE_RESTART: 1012,
  INVALID_PATH: 4000,
  AUTH_FAILED: 4001,
  INVALID_FIRST_FRAME: 4002,
  PERMISSION_DENIED: 4003,
  FLOW_UNAVAILABLE: 4004,
  SESSION_CONFLICT: 4009,
  SESSION_CONCURRENCY_EXCEEDED: 4029,
} as const;

export type CloseCode = (typeof CloseCode)[keyof typeof CloseCode];

const CLOSE_DESCRIPTIONS: Readonly<Record<number, string>> = {
  [CloseCode.NORMAL]: "Normal closure",
  [CloseCode.SERVICE_RESTART]: "Service restart (server draining)",
  [CloseCode.INVALID_PATH]: "Invalid WebSocket endpoint path",
  [CloseCode.AUTH_FAILED]: "Authentication failed",
  [CloseCode.INVALID_FIRST_FRAME]: "First frame timeout or invalid request",
  [CloseCode.PERMISSION_DENIED]: "Permission, quota, license, or model key denied",
  [CloseCode.FLOW_UNAVAILABLE]: "Flow not found or unavailable",
  [CloseCode.SESSION_CONFLICT]: "Session execution conflict",
  [CloseCode.SESSION_CONCURRENCY_EXCEEDED]: "Session concurrency exceeded",
};

export function isErrorCloseCode(code: number): boolean {
  return code >= 4000;
}

export function describeClose(code: number, reason?: string | null): string {
  const description = CLOSE_DESCRIPTIONS[code] ?? `Unknown close code: ${code}`;
  return reason ? `${description}: ${reason}` : description;
}

export const StreamProtocol = { AUTO: "auto", SSE: "sse", WEBSOCKET: "websocket" } as const;
export type StreamProtocol = (typeof StreamProtocol)[keyof typeof StreamProtocol];

export const RecoveryPolicy = { MANUAL: "manual", AUTO: "auto" } as const;
export type RecoveryPolicy = (typeof RecoveryPolicy)[keyof typeof RecoveryPolicy];

export const SessionState = {
  IDLE: "idle",
  CONNECTING: "connecting",
  STREAMING: "streaming",
  TOOL_CALLING: "tool_calling",
  PAUSING: "pausing",
  PAUSED: "paused",
  RESUMING: "resuming",
  CANCELLED: "cancelled",
  DISCONNECTED: "disconnected",
  RESTARTING: "restarting",
  DONE: "done",
  INTERRUPTED: "interrupted",
  ERROR: "error",
  SUSPENDED: "suspended",
} as const;
export type SessionState = (typeof SessionState)[keyof typeof SessionState];

export const CLIENT_TYPES = ["web", "device", "cli", "desktop"] as const;
export type ClientType = (typeof CLIENT_TYPES)[number];

export const REQUEST_TYPES = ["ask", "agent", "plan"] as const;
export type RequestType = (typeof REQUEST_TYPES)[number];

export const EXECUTION_MODES = ["start", "attach", "resume"] as const;
export type ExecutionMode = (typeof EXECUTION_MODES)[number];
