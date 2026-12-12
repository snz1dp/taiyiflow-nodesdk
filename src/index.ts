export {
  ConfigurationError,
  LICENSE_EXPIRED_DETAIL,
  LICENSE_NOT_STARTED_DETAIL,
  TaiyiFlowError,
  TransportError,
  StreamConnectionError,
  RequestTimeoutError,
  StreamIdleTimeoutError,
  ProtocolError,
  AuthenticationError,
  StreamClosedError,
  LicenseError,
  LicenseExpiredError,
  LicenseTerminalLimitError,
  ApiError,
  type ApiErrorInit,
  SessionClosedError,
  SessionConflictError,
  ToolExecutionError,
  ApprovalTimeoutError,
  RecoveryError,
  OutboxError,
  ReportConflictError,
  isLicenseDetail,
  licenseErrorFromCloseReason,
  redact,
} from "./errors.js";

export {
  PermissionDecision,
  PermissionPolicy,
  type PermissionHook,
  type PermissionResult,
  type SessionHook,
  type StreamHook,
  type ToolExecutionHook,
  READONLY_TOOLS,
  MUTATING_TOOLS,
  decidePermission,
  isMutatingTool,
  isReadOnlyTool,
  permissionPolicyFromKey,
} from "./hooks.js";

export {
  AGENT_DEFAULTS,
  type AgentOptions,
  type ResolvedAgentOptions,
  resolveAgentOptions,
  TaiyiAgent,
} from "./agent.js";

export {
  AgentSession,
  SessionEventQueue,
  SessionManager,
  SessionStream,
  type ChatOptions,
  type CreateSessionOptions,
  type SessionHooks,
} from "./session.js";

export { EXECUTING_STATES } from "./session.js";

export {
  CLIENT_TYPES,
  type ClientType,
  CloseCode,
  EventType,
  EXECUTION_MODES,
  type ExecutionMode,
  REQUEST_TYPES,
  type RequestType,
  RecoveryPolicy,
  SessionState,
  StreamProtocol,
  describeClose,
  isErrorCloseCode,
} from "./models/constants.js";

export {
  MAX_RELATION_SESSIONS,
  REQUEST_OPTION_FIELDS,
  ChatRequest,
  type ChatRequestWire,
  copyRequestOptions,
  normalizeRelationSessions,
} from "./models/chat-request.js";

export {
  ImageGeneration,
  type RequestDefaults,
  type RequestDefaultsInput,
  applyRequestDefaults,
  resolveRequestDefaults,
} from "./models/request-defaults.js";

export {
  RunContext,
  ResumableCheckpoint,
  AgentLoopControlResult,
  hasUncertainSideEffects,
} from "./models/run.js";

export { StreamEvent, type StreamEventInit, type StreamEventWire } from "./models/stream-event.js";

export {
  ApprovalTally,
  SuspendedToolResultItem,
  SuspendedToolResultSubmitResult,
  ToolCall,
  type ToolCallWire,
  ToolDecisionResult,
  ToolResult,
  type ToolResultWire,
  ToolSuspendAck,
  type ToolSuspendPayload,
  WaitingToolCall,
  isSuspend,
  toolCallArguments,
} from "./models/tool.js";

export { ServiceConfig, type LicenseSummary } from "./models/service-config.js";

export { FlowMetadata } from "./models/flow-metadata.js";

export {
  PluginManager,
  ToolDefinition,
  toolDefinition,
  type CloseablePlugin,
  type FlowFeatures,
  type SessionCleanup,
  type ToolExecutionContext,
  type ToolHandler,
} from "./plugins/manager.js";

export {
  WorkspaceAudit,
  IGNORED_DIRECTORIES,
  type AuditLimits,
  type AuditResult,
  type FileMetadata,
  type WorkspaceChange,
  type WorkspaceScan,
} from "./plugins/workspace.js";

export { registerBuiltinPlugins, type BuiltinPluginsInit } from "./plugins/builtin.js";
export { FilePlugin, type FilePluginOptions, type FilePluginCallOptions } from "./plugins/files.js";
export { SearchPlugin, FILE_SEARCH_SKIP_DIRS, type SearchPluginOptions } from "./plugins/search.js";
export { ShellPlugin, type ShellPluginInit, type DeclaredOperation } from "./plugins/shell.js";

export {
  PermissionSettings,
  PermissionRule,
  type PermissionRuleInput,
  type PermissionSettingsInit,
} from "./security/permission.js";

export { PermissionGate, extractCommand, analyzeCommandArguments } from "./security/gate.js";

export { ApprovalBroker, type Approval, type ApprovalWaitOptions } from "./tools/approval.js";

export {
  ToolDispatcher,
  capabilityAllows,
  confirmationTimeoutMessage,
  type DispatchOptions,
  type DispatcherInit,
} from "./tools/dispatch.js";

export {
  ReportStatus,
  TOOL_RESULT_PATH,
  ToolResultReporter,
  isTerminalRejection,
  type ReportOutcome,
  type ReporterInit,
} from "./tools/reporter.js";

export {
  DEFAULT_LOGIN_PATH_PATTERNS,
  LOGIN_PAGE_DETAIL,
  LOGIN_REDIRECT_DETAIL,
  RestClient,
  type RestClientInit,
  type RequestOptions,
  type RawRequestOptions,
  type StreamRequestOptions,
  type MultipartUpload,
  type QueryParams,
  type TokenProvider,
  type UnauthorizedHandler,
  appendQuery,
  isLoginRedirect,
  normalizeLoginPathPatterns,
  pathSegment,
} from "./transport/rest.js";

export {
  SseStreamClient,
  SseFrameParser,
  parseSseEvent,
  type SseFrame,
  type SseStreamOptions,
} from "./transport/sse.js";

export {
  WebSocketStreamClient,
  buildWebSocketUrl,
  parseWebSocketEvent,
  type WebSocketStreamInit,
  type WebSocketStreamOptions,
} from "./transport/websocket.js";

export { NOOP_LOGGER, type Logger } from "./logger.js";

export { ExecutionController } from "./transport/execution.js";

export { StreamProtocolResolver } from "./transport/protocol.js";

export { StreamIdleWatchdog, withIdleWatchdog } from "./watchdog.js";
