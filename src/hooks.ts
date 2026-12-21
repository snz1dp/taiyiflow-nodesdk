import type { StreamEvent } from "./models/stream-event.js";
import type { ToolCall, ToolResult } from "./models/tool.js";

export type MaybePromise<T> = T | Promise<T>;

/** Observes one session's stream; the SDK logs and swallows errors thrown by these callbacks. */
export interface StreamHook {
  onChunk?(sessionId: string, chunk: string): MaybePromise<void>;
  onEvent?(sessionId: string, event: StreamEvent): MaybePromise<void>;
  onError?(sessionId: string, error: unknown): MaybePromise<void>;
  onClose?(sessionId: string, reason: string | null): MaybePromise<void>;
}

/** Extends tool execution; errors thrown by these callbacks fail the tool call. */
export interface ToolExecutionHook {
  /** May replace or refuse the call; returning `undefined` refuses it. */
  before?(sessionId: string, toolCall: ToolCall): MaybePromise<ToolCall | undefined>;
  /** May replace the result; returning `undefined` keeps it. */
  after?(
    sessionId: string,
    toolCall: ToolCall,
    result: ToolResult,
  ): MaybePromise<ToolResult | undefined>;
  /** Takes the call over only when a result is returned. */
  takeover?(sessionId: string, toolCall: ToolCall): MaybePromise<ToolResult | undefined>;
}

export interface PermissionHook {
  onPermission(
    sessionId: string,
    toolCall: ToolCall,
  ): MaybePromise<PermissionDecision | PermissionResult>;
  /** When present the dispatcher prefers it so the deny reason reaches the model. */
  evaluate?(sessionId: string, toolCall: ToolCall): MaybePromise<PermissionResult>;
}

/** Observes the session lifecycle; the SDK logs and swallows errors thrown by these callbacks. */
export interface SessionHook {
  onStart?(sessionId: string): MaybePromise<void>;
  onFinish?(sessionId: string): MaybePromise<void>;
  onInterrupt?(sessionId: string, reason: string): MaybePromise<void>;
  onClose?(sessionId: string): MaybePromise<void>;
}

export const PermissionDecision = { ALLOW: "allow", DENY: "deny", ASK: "ask" } as const;
export type PermissionDecision = (typeof PermissionDecision)[keyof typeof PermissionDecision];

export interface PermissionResult {
  readonly decision: PermissionDecision;
  readonly reason?: string;
}

export const PermissionPolicy = { AUTO: "auto", CONFIRM: "confirm", READONLY: "readonly" } as const;
export type PermissionPolicy = (typeof PermissionPolicy)[keyof typeof PermissionPolicy];

export function permissionPolicyFromKey(key: string | undefined): PermissionPolicy | undefined {
  if (key === undefined) {
    return undefined;
  }
  const normalized = key.trim().toLowerCase();
  return (Object.values(PermissionPolicy) as string[]).includes(normalized)
    ? (normalized as PermissionPolicy)
    : undefined;
}

const READONLY_PREFIXES: Readonly<Record<string, ReadonlySet<string>>> = {
  "taiyiflow-in-chrome__": new Set(["tabs_context", "read_text", "read_console"]),
  "taiyiflow-computer__": new Set(["displays_context", "windows_context", "screenshot"]),
};

export const MUTATING_TOOLS: ReadonlySet<string> = new Set([
  "shell",
  "bash",
  "execute_command",
  "shell_exec",
  "process_stop",
  "process_cleanup",
  "task_stop",
  "task_delete",
  "task_cleanup",
  "todo_write",
  "schedule_create",
  "schedule_update",
  "schedule_delete",
  "schedule_toggle",
  "skill_create",
  "skill_upload",
  "skill_delete",
  "file_edit",
  "document_unstructured",
  "write_file",
  "run_subtask",
  "request_user_action",
  "run_code",
]);

/** Read-only whitelist for the READONLY policy; desktop-only tool names are intentionally excluded. */
export const READONLY_TOOLS: ReadonlySet<string> = new Set([
  "deliver_file",
  "read_file",
  "glob_files",
  "search_files",
  "list_files",
  "search",
  "grep",
  "task_list",
  "task_output",
  "process_list",
  "process_output",
  "ask_user",
  "skill_list",
  "skill_fetch",
  "image_understanding",
  "audio_understanding",
  "video_understanding",
  "schedule_list",
  "schedule_runs",
  "session_context",
]);

export function isMutatingTool(toolName: string): boolean {
  for (const [prefix, readonly] of Object.entries(READONLY_PREFIXES)) {
    if (toolName.startsWith(prefix)) {
      return !readonly.has(toolName.slice(prefix.length));
    }
  }
  return MUTATING_TOOLS.has(toolName);
}

/** Whitelist classification (fail-closed): unknown names such as MCP or custom tools are not read-only. */
export function isReadOnlyTool(toolName: string): boolean {
  for (const [prefix, readonly] of Object.entries(READONLY_PREFIXES)) {
    if (toolName.startsWith(prefix)) {
      return readonly.has(toolName.slice(prefix.length));
    }
  }
  return READONLY_TOOLS.has(toolName);
}

export function decidePermission(policy: PermissionPolicy, toolName: string): PermissionDecision {
  if (policy === PermissionPolicy.AUTO) {
    return PermissionDecision.ALLOW;
  }
  if (policy === PermissionPolicy.READONLY) {
    return isReadOnlyTool(toolName) ? PermissionDecision.ALLOW : PermissionDecision.DENY;
  }
  return isMutatingTool(toolName) ? PermissionDecision.ASK : PermissionDecision.ALLOW;
}
