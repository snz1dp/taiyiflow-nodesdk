import { copyFileSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

import { parse as parseYaml } from "yaml";

import { ConfigurationError } from "../errors.js";
import { NOOP_LOGGER } from "../logger.js";
import { PermissionPolicy } from "../hooks.js";
import { RecoveryPolicy } from "../models/constants.js";
import {
  ImageGeneration,
  type RequestDefaultsInput,
  resolveRequestDefaults,
} from "../models/request-defaults.js";
import {
  PermissionSettings,
  browserPermissionModeOf,
  permissionRulesOf,
  type PermissionRuleInput,
  type WriteConfirmation,
} from "../security/permission.js";
import { BrowserMode, BrowserSettings } from "../browser/settings.js";
import { SkillSyncMode } from "../skills/constants.js";
import { WorkerAuth } from "./auth.js";
import { EncryptedFileCredentialStore } from "./credentials.js";
import { HealthServer } from "./health.js";
import { Ability, WorkerIdentity, WorkerRole } from "./identity.js";
import { DigitalWorker, type DigitalWorkerInit, type WorkerHook } from "./worker.js";
import type { ApprovalAudit, DecisionEvaluator } from "./approvals.js";
import type { WorkerIdentityValidator, WorkerRegistrar } from "./identity.js";
import type { TaskReporter, WorkerTaskHandler } from "./tasks.js";
import type { SubtaskMcpResolver } from "./subtasks.js";

export const WorkerAuthType = {
  API_KEY: "api_key",
  JWT: "jwt",
  PERSISTENT_TOKEN: "persistent_token",
  /** One-time deploy ticket traded for a persistent token of the worker's own on first start. */
  SSO_TICKET: "sso_ticket",
  /** Short-lived RS256 gateway tokens signed by the worker with an RSA private key. */
  RS256_PRIVATE_KEY: "rs256_private_key",
} as const;
export type WorkerAuthType = (typeof WorkerAuthType)[keyof typeof WorkerAuthType];

export interface WorkerAuthConfig {
  /** Environment variable that holds the token; the configuration never stores the token itself. */
  readonly type: WorkerAuthType;
  readonly tokenSecret: string;
  readonly deviceId: string;
  readonly credentialFile?: string;
  readonly keyFile?: string;
  /** Environment variable that holds the optional `tyac-` principal credential. */
  readonly principalCredentialSecret: string;
  /** Environment variable that holds the RSA private key of `rs256_private_key`. */
  readonly privateKeySecret: string;
  /**
   * JSON file holding the credentials in plaintext (`token`, optional `principal-credential`
   * and `private-key`); exclusive with the `*-secret` names. Only the path is kept here, never
   * the contents.
   */
  readonly secretsFile?: string;
}

export interface WorkerIdentityConfig {
  readonly workerId: string;
  readonly displayName: string;
  readonly role: WorkerRole;
  readonly abilities: readonly string[];
  readonly principalId: string;
  readonly deviceName: string;
}

export class WorkerPermissionConfig {
  constructor(
    readonly rules: readonly PermissionRuleInput[],
    readonly writeConfirmation: string,
    readonly categories: Readonly<Record<string, string>>,
  ) {}

  /** Invalid rules and categories are dropped by the gate, never widened. */
  toPermissionSettings(
    policy: PermissionPolicy,
    browserPermissionMode?: string,
  ): PermissionSettings {
    return new PermissionSettings({
      policy,
      browserPermissionMode: browserPermissionModeOf(browserPermissionMode),
      rules: permissionRulesOf(this.rules),
      ...(this.writeConfirmation
        ? { writeConfirmation: this.writeConfirmation as WriteConfirmation }
        : {}),
      categoryPolicies: this.categories as unknown as Record<string, PermissionPolicy>,
    });
  }
}

export interface WorkerExecutionConfig {
  readonly concurrency: number;
  readonly connectTimeoutMs: number;
  readonly drainTimeoutMs: number;
  readonly requestTimeoutMs: number;
  readonly streamIdleTimeoutMs: number;
  readonly toolExecutionTimeoutMs: number | undefined;
}

export interface WorkerHealthCheckConfig {
  /** 0 disables the local health endpoint. */
  readonly port: number;
  readonly host: string;
}

export interface WorkerExtensionsConfig {
  readonly identityValidator: string;
  readonly workerRegistrar: string;
  readonly taskHandler: string;
  readonly taskReporter: string;
  readonly approvalHandler: string;
  readonly approvalAudit: string;
  readonly subtaskMcpResolver: string;
  readonly hooks: readonly string[];
}

export interface WorkerOutboxConfig {
  readonly maxEntries: number;
  readonly maxEntryBytes: number;
  readonly maxTotalBytes: number;
  readonly maxRetries: number;
}

export interface WorkerSkillsConfig {
  readonly enabled: boolean;
  readonly platformEnabled: boolean;
  readonly workspaceDir: string | undefined;
  readonly userDir: string | undefined;
  readonly compatDir: string | undefined;
  readonly defaultNames: readonly string[];
  readonly bundledResources: readonly string[];
  readonly toleratePlatformFailure: boolean;
  readonly syncMode: string;
}

export interface WorkerSubtaskConfig {
  readonly maxTasks: number;
  readonly maxParallelism: number;
  readonly timeoutMs: number;
}

/** The `tools.browser` section; secrets are resolved from the environment only when the worker is built. */
export class WorkerBrowserConfig {
  constructor(
    readonly mode: BrowserMode,
    readonly executablePath: string | undefined,
    readonly launchArguments: readonly string[],
    readonly actionTimeoutMs: number,
    readonly maxPagesPerSession: number,
    readonly maxReadTextCharacters: number,
    readonly maxConsoleMessages: number,
    readonly maxScreenshotBytes: number,
    readonly executeJsEnabled: boolean,
    readonly allowedHosts: readonly string[],
    readonly allowedCidrs: readonly string[],
    /** Environment variables holding the CDP endpoint and the `Authorization` header value. */
    readonly remoteEndpointSecret: string,
    readonly remoteAuthorizationSecret: string,
    readonly permissionMode: string,
    readonly loginGateDetection: boolean,
    readonly loginPathPatterns: readonly string[],
    readonly ssoLoginUrl: string | undefined,
  ) {}

  createSettings(secrets: Readonly<Record<string, string | undefined>>): BrowserSettings {
    const headers: Record<string, string> = {};
    if (this.remoteAuthorizationSecret) {
      const authorization = secrets[this.remoteAuthorizationSecret] ?? "";
      if (!authorization.trim()) {
        throw new ConfigurationError(
          `Secret is missing or blank: ${this.remoteAuthorizationSecret}`,
        );
      }
      headers["Authorization"] = authorization;
    }
    return new BrowserSettings({
      mode: this.mode,
      executablePath: this.executablePath,
      launchArguments: this.launchArguments,
      actionTimeoutMs: this.actionTimeoutMs,
      maxPagesPerSession: this.maxPagesPerSession,
      maxReadTextCharacters: this.maxReadTextCharacters,
      maxConsoleMessages: this.maxConsoleMessages,
      maxScreenshotBytes: this.maxScreenshotBytes,
      executeJsEnabled: this.executeJsEnabled,
      allowedHosts: this.allowedHosts,
      allowedCidrs: this.allowedCidrs,
      remoteEndpoint: this.remoteEndpointSecret ? secrets[this.remoteEndpointSecret] : undefined,
      remoteHeaders: headers,
      loginGateDetection: this.loginGateDetection,
      loginPathPatterns: this.loginPathPatterns,
      ssoLoginUrl: this.ssoLoginUrl,
    });
  }
}

/** The `mcp` section: platform via-client MCP servers the Worker connects itself. */
export interface WorkerMcpConfig {
  readonly enabled: boolean;
  readonly requestTimeoutMs: number;
}

export interface WorkerToolsConfig {
  readonly builtinTools: boolean;
  readonly allowedShellCommands: readonly string[];
  readonly media: boolean;
  readonly requestUserAction: boolean;
  readonly shellCommandTimeoutMs: number;
  readonly skills: WorkerSkillsConfig;
  readonly subtask: WorkerSubtaskConfig;
  readonly browser: WorkerBrowserConfig;
}

type Raw = Record<string, unknown>;

const DEFAULT_OUTBOX: WorkerOutboxConfig = {
  maxEntries: 1000,
  maxEntryBytes: 1024 * 1024,
  maxTotalBytes: 16 * 1024 * 1024,
  maxRetries: 32,
};
const DURATION_PATTERN =
  /^PT(?:(?<hours>\d+(?:\.\d+)?)H)?(?:(?<minutes>\d+(?:\.\d+)?)M)?(?:(?<seconds>\d+(?:\.\d+)?)S)?$/i;
const REQUEST_TYPES = new Set(["ask", "agent", "plan"]);
const COLLABORATION_CLIENT_TYPES = new Set(["text", "agentbot", "assistant"]);

function mapping(value: unknown, name: string): Raw {
  if (value === undefined || value === null) {
    return {};
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new ConfigurationError(`${name} must be a mapping`);
  }
  return kebab(value as Raw);
}

/** Accepts both `kebab-case` and `snake_case` keys. */
function kebab(values: Raw): Raw {
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [key.replace(/-/g, "_"), value]),
  );
}

function text(values: Raw, name: string, fallback = ""): string {
  const value = values[name];
  return value === undefined ? fallback : String(value);
}

function optionalPath(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function strings(value: unknown, name: string): string[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new ConfigurationError(`${name} must be a list of strings`);
  }
  return value;
}

function integer(value: unknown, name: string, fallback: number): number {
  if (value === undefined || value === null) {
    return fallback;
  }
  if (typeof value === "boolean" || !/^-?\d+$/.test(String(value))) {
    throw new ConfigurationError(`${name} must be an integer`);
  }
  return Number(value);
}

function boolean(value: unknown, name: string, fallback: boolean): boolean {
  if (value === undefined || value === null) {
    return fallback;
  }
  if (typeof value !== "boolean") {
    throw new ConfigurationError(`${name} must be a boolean`);
  }
  return value;
}

/** A plain number is milliseconds; a string must be an ISO-8601 duration such as `PT15S`. */
function durationMs(value: unknown, name: string, fallbackMs: number): number {
  if (value === undefined || value === null) {
    return fallbackMs;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string") {
    const match = DURATION_PATTERN.exec(value.trim());
    if (match?.groups) {
      const ms =
        (Number(match.groups["hours"] ?? 0) * 3600 +
          Number(match.groups["minutes"] ?? 0) * 60 +
          Number(match.groups["seconds"] ?? 0)) *
        1000;
      if (ms > 0) {
        return ms;
      }
    }
  }
  throw new ConfigurationError(`${name} must be a duration in ISO-8601 PT format or milliseconds`);
}

function oneOf<T extends string>(
  allowed: ReadonlySet<string>,
  value: unknown,
  name: string,
  fallback: string,
): T {
  const candidate = String(value ?? fallback);
  for (const variant of [candidate, candidate.toLowerCase(), candidate.toUpperCase()]) {
    if (allowed.has(variant)) {
      return variant as T;
    }
  }
  throw new ConfigurationError(`Unsupported ${name}`);
}

function optionalDurationMs(values: Raw, name: string, fallbackMs: number): number | undefined {
  return values[name] === undefined || values[name] === null
    ? undefined
    : durationMs(values[name], name, fallbackMs);
}

function request(values: Raw): RequestDefaultsInput {
  const section = mapping(values["request"], "request");
  const instructionDirectories = strings(
    section["instruction_directories"],
    "request.instruction-directories",
  );
  if (instructionDirectories.length > 0) {
    throw new ConfigurationError(
      "request.instruction-directories is not supported: pass instruction files as session inputs",
    );
  }
  if (text(section, "client_type").trim()) {
    throw new ConfigurationError("request.client-type is not supported");
  }
  const requestType = text(section, "request_type");
  if (requestType && !REQUEST_TYPES.has(requestType)) {
    throw new ConfigurationError("Unsupported request.request-type");
  }
  return resolveRequestDefaults({
    ...(requestType ? { requestType: requestType as RequestDefaultsInput["requestType"] } : {}),
    inputType: text(section, "input_type", "chat"),
    outputType: text(section, "output_type", "chat"),
    ...(section["model"] === undefined ? {} : { model: text(section, "model") }),
    ...(section["reasoning"] === undefined
      ? {}
      : { reasoning: boolean(section["reasoning"], "request.reasoning", false) }),
    ...(section["internet_search"] === undefined
      ? {}
      : { internetSearch: boolean(section["internet_search"], "request.internet-search", false) }),
    ...(section["knowledge_scopes"] === undefined
      ? {}
      : { knowledgeScopes: strings(section["knowledge_scopes"], "request.knowledge-scopes") }),
    ...(section["knowledge_docs"] === undefined
      ? {}
      : { knowledgeDocs: strings(section["knowledge_docs"], "request.knowledge-docs") }),
    autoLoopEnabled: boolean(section["auto_loop_enabled"], "request.auto-loop-enabled", false),
    ...(section["auto_loop_max_rounds"] === undefined
      ? {}
      : {
          autoLoopMaxRounds: integer(
            section["auto_loop_max_rounds"],
            "request.auto-loop-max-rounds",
            0,
          ),
        }),
    imageGeneration: oneOf<ImageGeneration>(
      new Set(Object.values(ImageGeneration)),
      section["image_generation"],
      "request.image-generation",
      ImageGeneration.AUTO,
    ),
    ...(section["group_id"] === undefined ? {} : { groupId: text(section, "group_id") }),
    ...(section["relation_sessions"] === undefined
      ? {}
      : { relationSessions: strings(section["relation_sessions"], "request.relation-sessions") }),
    ...(section["agent_app_id"] === undefined ? {} : { agentAppId: text(section, "agent_app_id") }),
    ...(section["agent_app_owner_id"] === undefined
      ? {}
      : { agentAppOwnerId: text(section, "agent_app_owner_id") }),
    ...(section["client_context_dir"] === undefined
      ? {}
      : { clientContextDir: text(section, "client_context_dir") }),
    ...(section["long_term_memory_enabled"] === undefined
      ? {}
      : {
          longTermMemoryEnabled: boolean(
            section["long_term_memory_enabled"],
            "request.long-term-memory-enabled",
            false,
          ),
        }),
    ...(section["cross_session_memory_enabled"] === undefined
      ? {}
      : {
          crossSessionMemoryEnabled: boolean(
            section["cross_session_memory_enabled"],
            "request.cross-session-memory-enabled",
            false,
          ),
        }),
  });
}

function execution(values: Raw): WorkerExecutionConfig {
  const section = mapping(values["execution"], "execution");
  const config: WorkerExecutionConfig = {
    concurrency: integer(section["concurrency"], "execution.concurrency", 3),
    connectTimeoutMs: durationMs(section["connect_timeout"], "execution.connect-timeout", 15_000),
    drainTimeoutMs: durationMs(section["drain_timeout"], "execution.drain-timeout", 30_000),
    requestTimeoutMs: durationMs(section["request_timeout"], "execution.request-timeout", 30_000),
    streamIdleTimeoutMs: durationMs(
      section["stream_idle_timeout"],
      "execution.stream-idle-timeout",
      1_200_000,
    ),
    toolExecutionTimeoutMs: optionalDurationMs(section, "tool_execution_timeout", 0),
  };
  if (
    config.concurrency <= 0 ||
    Math.min(config.connectTimeoutMs, config.drainTimeoutMs, config.requestTimeoutMs) <= 0
  ) {
    throw new ConfigurationError("execution.concurrency and timeouts must be positive");
  }
  if (config.streamIdleTimeoutMs < 0) {
    throw new ConfigurationError("execution.stream-idle-timeout must be non-negative");
  }
  if (config.toolExecutionTimeoutMs !== undefined && config.toolExecutionTimeoutMs <= 0) {
    throw new ConfigurationError("execution.tool-execution-timeout must be positive");
  }
  return config;
}

function healthCheck(values: Raw): WorkerHealthCheckConfig {
  const section = mapping(values["health_check"], "health_check");
  const config: WorkerHealthCheckConfig = {
    port: integer(section["port"], "health_check.port", 0),
    host: text(section, "host", "127.0.0.1"),
  };
  if (config.port < 0 || config.port > 65535) {
    throw new ConfigurationError("health_check.port must be between 0 and 65535");
  }
  if (!config.host.trim()) {
    throw new ConfigurationError("health_check.host must not be blank");
  }
  return config;
}

function outbox(values: Raw): WorkerOutboxConfig {
  const section = mapping(values["outbox"], "outbox");
  const config: WorkerOutboxConfig = {
    maxEntries: integer(section["max_entries"], "outbox.max-entries", DEFAULT_OUTBOX.maxEntries),
    maxEntryBytes: integer(
      section["max_entry_bytes"],
      "outbox.max-entry-bytes",
      DEFAULT_OUTBOX.maxEntryBytes,
    ),
    maxTotalBytes: integer(
      section["max_total_bytes"],
      "outbox.max-total-bytes",
      DEFAULT_OUTBOX.maxTotalBytes,
    ),
    maxRetries: integer(section["max_retries"], "outbox.max-retries", DEFAULT_OUTBOX.maxRetries),
  };
  if (Object.values(config).some((limit) => limit <= 0)) {
    throw new ConfigurationError("outbox limits must be positive");
  }
  return config;
}

function mcp(values: Raw): WorkerMcpConfig {
  const section = mapping(values["mcp"], "mcp");
  const config: WorkerMcpConfig = {
    enabled: boolean(section["enabled"], "mcp.enabled", true),
    requestTimeoutMs: durationMs(section["request_timeout"], "mcp.request-timeout", 30_000),
  };
  if (config.requestTimeoutMs <= 0) {
    throw new ConfigurationError("mcp.request-timeout must be positive");
  }
  return config;
}

function tools(values: Raw): WorkerToolsConfig {
  const section = mapping(values["tools"], "tools");
  const shell = mapping(section["shell"], "tools.shell");
  const skills = mapping(section["skills"], "tools.skills");
  const subtask = mapping(section["subtask"], "tools.subtask");
  const browser = mapping(section["browser"], "tools.browser");
  const shellCommandTimeoutMs = durationMs(
    shell["command_timeout"],
    "tools.shell.command-timeout",
    30_000,
  );
  const subtaskConfig: WorkerSubtaskConfig = {
    maxTasks: integer(subtask["max_tasks"], "tools.subtask.max-tasks", 16),
    maxParallelism: integer(subtask["max_parallelism"], "tools.subtask.max-parallelism", 4),
    timeoutMs: durationMs(subtask["timeout"], "tools.subtask.timeout", 3_600_000),
  };
  if (
    shellCommandTimeoutMs <= 0 ||
    subtaskConfig.maxTasks <= 0 ||
    subtaskConfig.maxParallelism <= 0 ||
    subtaskConfig.timeoutMs <= 0
  ) {
    throw new ConfigurationError("tools.shell and tools.subtask limits must be positive");
  }
  const syncMode = oneOf(
    new Set(Object.values(SkillSyncMode)),
    skills["sync_mode"],
    "skills.sync-mode",
    SkillSyncMode.DISABLED,
  );
  if (syncMode !== SkillSyncMode.DISABLED) {
    throw new ConfigurationError("Only skills.sync-mode=DISABLED is supported by the runtime");
  }
  return {
    builtinTools: boolean(section["builtin_tools"], "tools.builtin-tools", false),
    allowedShellCommands: strings(
      section["allowed_shell_commands"],
      "tools.allowed-shell-commands",
    ),
    media: boolean(section["media"], "tools.media", false),
    requestUserAction: boolean(
      mapping(section["request_user_action"], "tools.request_user_action")["enabled"],
      "tools.request-user-action.enabled",
      false,
    ),
    shellCommandTimeoutMs,
    skills: {
      enabled: boolean(skills["enabled"], "skills.enabled", true),
      platformEnabled: boolean(skills["platform_enabled"], "skills.platform-enabled", true),
      workspaceDir: optionalPath(skills["workspace_dir"]),
      userDir: optionalPath(skills["user_dir"]),
      compatDir: optionalPath(skills["compat_dir"]),
      defaultNames: strings(skills["default_names"], "skills.default-names"),
      bundledResources: strings(skills["bundled_resources"], "skills.bundled-resources"),
      toleratePlatformFailure: boolean(
        skills["tolerate_platform_failure"],
        "skills.tolerate-platform-failure",
        true,
      ),
      syncMode,
    },
    subtask: subtaskConfig,
    browser: new WorkerBrowserConfig(
      oneOf(
        new Set<string>(Object.values(BrowserMode)),
        browser["mode"],
        "tools.browser.mode",
        BrowserMode.DISABLED,
      ) as BrowserMode,
      optionalPath(browser["executable_path"]),
      strings(browser["launch_arguments"], "tools.browser.launch-arguments"),
      durationMs(browser["action_timeout"], "tools.browser.action-timeout", 15_000),
      integer(browser["max_pages_per_session"], "tools.browser.max-pages-per-session", 10),
      integer(browser["max_read_text_characters"], "tools.browser.max-read-text-characters", 8000),
      integer(browser["max_console_messages"], "tools.browser.max-console-messages", 200),
      integer(
        browser["max_screenshot_bytes"],
        "tools.browser.max-screenshot-bytes",
        10 * 1024 * 1024,
      ),
      boolean(browser["execute_js_enabled"], "tools.browser.execute-js-enabled", false),
      strings(browser["allowed_hosts"], "tools.browser.allowed-hosts"),
      strings(browser["allowed_cidrs"], "tools.browser.allowed-cidrs"),
      text(browser, "remote_endpoint_secret"),
      text(browser, "remote_authorization_secret"),
      text(browser, "permission_mode"),
      boolean(browser["login_gate_detection"], "tools.browser.login-gate-detection", true),
      strings(browser["login_path_patterns"], "tools.browser.login-path-patterns"),
      typeof browser["sso_login_url"] === "string" && browser["sso_login_url"].trim()
        ? String(browser["sso_login_url"]).trim()
        : undefined,
    ),
  };
}

function permission(values: Raw): WorkerPermissionConfig {
  const section = mapping(values["permission"], "permission");
  const rawRules = section["rules"];
  const rules: PermissionRuleInput[] = [];
  if (rawRules !== undefined && rawRules !== null) {
    if (!Array.isArray(rawRules)) {
      throw new ConfigurationError("permission.rules must be a list");
    }
    for (const entry of rawRules) {
      const rule = mapping(entry, "permission.rules entries");
      rules.push({
        action: text(rule, "action") || undefined,
        tool_name: text(rule, "tool_name") || undefined,
        command_prefix: text(rule, "command_prefix") || undefined,
      });
    }
  }
  const rawCategories = section["categories"];
  const categories: Record<string, string> = {};
  if (rawCategories !== undefined && rawCategories !== null) {
    for (const [key, value] of Object.entries(mapping(rawCategories, "permission.categories"))) {
      categories[key] = value === null ? "" : String(value);
    }
  }
  return new WorkerPermissionConfig(rules, text(section, "write_confirmation"), categories);
}

/** Validated `worker.yml`; secrets are referenced by environment variable name only. */
export class WorkerConfig {
  readonly baseUrl: string;
  readonly auth: WorkerAuthConfig;
  readonly identity: WorkerIdentityConfig;
  readonly workspace: string;
  readonly authBaseUrl: string;
  readonly loginPathPatterns: readonly string[];
  readonly collaborationClientType: string;
  readonly clientId: string;
  readonly deviceId: string;
  readonly recoveryPolicy: (typeof RecoveryPolicy)[keyof typeof RecoveryPolicy];
  readonly permissionPolicy: PermissionPolicy;
  readonly permission: WorkerPermissionConfig;
  readonly approvalChannel: "platform" | "local";
  readonly request: RequestDefaultsInput;
  readonly defaultFlowId: string;
  readonly execution: WorkerExecutionConfig;
  readonly extensions: WorkerExtensionsConfig;
  readonly healthCheck: WorkerHealthCheckConfig;
  readonly stateDir: string | undefined;
  readonly outbox: WorkerOutboxConfig;
  readonly tools: WorkerToolsConfig;
  readonly mcp: WorkerMcpConfig;

  private constructor(values: Raw) {
    this.baseUrl = text(values, "base_url").trim();
    if (!this.baseUrl) {
      throw new ConfigurationError("base_url is required");
    }
    if (text(values, "service_base_url").trim()) {
      throw new ConfigurationError(
        "service_base_url is not supported: tool results are reported through base_url",
      );
    }
    const auth = mapping(values["auth"], "auth");
    this.auth = {
      type: oneOf(new Set(Object.values(WorkerAuthType)), auth["type"], "auth.type", ""),
      tokenSecret: text(auth, "token_secret"),
      deviceId: text(auth, "device_id"),
      credentialFile: optionalPath(auth["credential_file"]),
      keyFile: optionalPath(auth["key_file"]),
      principalCredentialSecret: text(auth, "principal_credential_secret"),
      privateKeySecret: text(auth, "private_key_secret"),
      secretsFile: optionalPath(auth["secrets_file"]),
    };
    const identity = mapping(values["identity"], "identity");
    this.identity = {
      workerId: text(identity, "worker_id"),
      displayName: text(identity, "display_name"),
      role: oneOf(
        new Set(Object.values(WorkerRole)),
        identity["role"],
        "identity.role",
        WorkerRole.COLLABORATION_WORKER,
      ),
      abilities: strings(identity["abilities"], "identity.abilities"),
      principalId: text(identity, "principal_id"),
      deviceName: text(identity, "device_name"),
    };
    this.workspace = optionalPath(values["workspace"]) ?? "";
    if (!this.workspace) {
      throw new ConfigurationError("workspace is required");
    }
    this.authBaseUrl = text(values, "auth_base_url");
    this.loginPathPatterns = strings(values["login_path_patterns"], "login_path_patterns").filter(
      (item) => item.trim(),
    );
    const collaborationClientType = text(values, "collaboration_client_type").trim();
    this.collaborationClientType = collaborationClientType
      ? oneOf(COLLABORATION_CLIENT_TYPES, collaborationClientType, "collaboration-client-type", "")
      : "";
    this.clientId = text(values, "client_id");
    this.deviceId = text(values, "device_id");
    this.recoveryPolicy = oneOf(
      new Set(Object.values(RecoveryPolicy)),
      values["recovery_policy"],
      "recovery-policy",
      RecoveryPolicy.AUTO,
    );
    this.permissionPolicy = oneOf(
      new Set<string>(Object.values(PermissionPolicy)),
      values["permission_policy"],
      "permission-policy",
      PermissionPolicy.CONFIRM,
    );
    this.permission = permission(values);
    this.approvalChannel = oneOf(
      new Set(["platform", "local"]),
      mapping(values["approval"], "approval")["channel"],
      "approval.channel",
      "platform",
    );
    this.request = request(values);
    this.defaultFlowId = text(mapping(values["request"], "request"), "default_flow_id");
    this.execution = execution(values);
    const extensions = mapping(values["extensions"], "extensions");
    this.extensions = {
      identityValidator: text(extensions, "identity_validator"),
      workerRegistrar: text(extensions, "worker_registrar"),
      taskHandler: text(extensions, "task_handler"),
      taskReporter: text(extensions, "task_reporter"),
      approvalHandler: text(extensions, "approval_handler"),
      approvalAudit: text(extensions, "approval_audit"),
      subtaskMcpResolver: text(extensions, "subtask_mcp_resolver"),
      hooks: strings(extensions["hooks"], "extensions.hooks"),
    };
    this.healthCheck = healthCheck(values);
    this.stateDir = optionalPath(values["state_dir"]);
    this.outbox = outbox(values);
    this.tools = tools(values);
    this.mcp = mcp(values);
  }

  static async load(file: string): Promise<WorkerConfig> {
    let source: string;
    try {
      source = await readFile(file, "utf8");
    } catch {
      throw new ConfigurationError("Unable to load worker YAML configuration");
    }
    return WorkerConfig.parse(source);
  }

  static parse(source: string): WorkerConfig {
    let raw: unknown;
    try {
      raw = parseYaml(source);
    } catch {
      throw new ConfigurationError("Unable to load worker YAML configuration");
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new ConfigurationError("Worker configuration must be a mapping");
    }
    return new WorkerConfig(kebab(raw as Raw));
  }

  /**
   * Resolves the secrets named by this configuration, or reads them from the file named by
   * `auth.secrets-file`; the configuration object itself never holds a credential.
   */
  createAuth(secrets: Readonly<Record<string, string | undefined>> = process.env): WorkerAuth {
    const file = this.auth.secretsFile;
    if (file !== undefined) {
      const conflicting = [
        this.auth.tokenSecret ? "auth.token-secret" : "",
        this.auth.principalCredentialSecret ? "auth.principal-credential-secret" : "",
        this.auth.privateKeySecret ? "auth.private-key-secret" : "",
      ].filter(Boolean);
      if (conflicting.length > 0) {
        throw new ConfigurationError(
          `auth.secrets-file cannot be combined with ${conflicting.join(", ")}: ${file}`,
        );
      }
    }
    const fromFile = file === undefined ? undefined : readSecretsFile(file);
    const token =
      fromFile === undefined
        ? this.auth.tokenSecret
          ? (secrets[this.auth.tokenSecret] ?? "")
          : ""
        : (fromFile["token"] ?? "");
    let auth: WorkerAuth;
    if (
      this.auth.type === WorkerAuthType.PERSISTENT_TOKEN ||
      this.auth.type === WorkerAuthType.SSO_TICKET
    ) {
      if (this.auth.credentialFile === undefined || this.auth.keyFile === undefined) {
        throw new ConfigurationError(
          "auth.credential-file and auth.key-file are required for persistent tokens and SSO tickets",
        );
      }
      const store = new EncryptedFileCredentialStore(this.auth.credentialFile, this.auth.keyFile, {
        workspace: this.workspace,
      });
      if (this.auth.type === WorkerAuthType.SSO_TICKET && !token.trim()) {
        throw new ConfigurationError(
          "A deploy ticket is required for sso_ticket: put it in the token key of auth.secrets-file",
        );
      }
      auth =
        this.auth.type === WorkerAuthType.SSO_TICKET
          ? WorkerAuth.ssoTicket(token, store, this.auth.deviceId || this.deviceId)
          : WorkerAuth.persistentToken(token, this.auth.deviceId || this.deviceId, store);
    } else {
      if (!token.trim()) {
        throw new ConfigurationError(
          file === undefined
            ? `Secret is missing or blank: ${this.auth.tokenSecret || "<unset>"}`
            : `Token is blank in auth.secrets-file: ${file}`,
        );
      }
      if (this.auth.type === WorkerAuthType.RS256_PRIVATE_KEY) {
        const privateKey =
          fromFile === undefined
            ? this.auth.privateKeySecret
              ? (secrets[this.auth.privateKeySecret] ?? "")
              : ""
            : (fromFile["private-key"] ?? "");
        if (!privateKey.trim()) {
          throw new ConfigurationError(
            `Secret is missing or blank: ${
              file === undefined
                ? this.auth.privateKeySecret || "<unset>"
                : "'private-key' key of auth.secrets-file"
            }`,
          );
        }
        auth = WorkerAuth.rs256PrivateKey(token, privateKey);
      } else {
        auth =
          this.auth.type === WorkerAuthType.API_KEY
            ? WorkerAuth.apiKey(token)
            : WorkerAuth.jwt(token);
      }
    }
    if (fromFile !== undefined) {
      const credential = fromFile["principal-credential"];
      return credential === undefined ? auth : auth.withPrincipalCredential(credential);
    }
    const name = this.auth.principalCredentialSecret;
    if (!name) {
      return auth;
    }
    const credential = secrets[name] ?? "";
    if (!credential.trim()) {
      throw new ConfigurationError(`Secret is missing or blank: ${name}`);
    }
    return auth.withPrincipalCredential(credential);
  }
}

/**
 * Reads the JSON file named by `auth.secrets-file`: `token` is required, `principal-credential`
 * and `private-key` are optional. Failures name the path only, never the contents.
 */
function readSecretsFile(
  file: string,
): Readonly<Record<"token" | "principal-credential" | "private-key", string | undefined>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (typeof (error as { code?: unknown }).code === "string") {
      throw new ConfigurationError(`Unable to read auth.secrets-file: ${file}`);
    }
    throw new ConfigurationError(`auth.secrets-file must be a JSON object: ${file}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ConfigurationError(`auth.secrets-file must be a JSON object: ${file}`);
  }
  const values = parsed as Record<string, unknown>;
  const token = values["token"];
  if (typeof token !== "string") {
    throw new ConfigurationError(`auth.secrets-file is missing the "token" key: ${file}`);
  }
  const credential = values["principal-credential"];
  if (credential !== undefined && (typeof credential !== "string" || !credential.trim())) {
    throw new ConfigurationError(
      `auth.secrets-file "principal-credential" must be a non-blank string: ${file}`,
    );
  }
  const privateKey = values["private-key"];
  if (privateKey !== undefined && (typeof privateKey !== "string" || !privateKey.trim())) {
    throw new ConfigurationError(
      `auth.secrets-file "private-key" must be a non-blank string: ${file}`,
    );
  }
  return {
    token,
    "principal-credential": credential as string | undefined,
    "private-key": privateKey as string | undefined,
  };
}

/** The workspace instructions shipped next to worker.yml replace the workspace root copy. */
function installWorkspaceInstructions(configDir: string, workspace: string): void {
  const source = path.join(configDir, "AGENTS.md");
  let isFile = false;
  try {
    isFile = statSync(source).isFile();
  } catch {
    // Nothing was shipped: the workspace keeps its own file.
  }
  if (!isFile) {
    return;
  }
  mkdirSync(workspace, { recursive: true });
  const temporary = path.join(workspace, `.AGENTS.md.${randomUUID()}.tmp`);
  try {
    copyFileSync(source, temporary);
    renameSync(temporary, path.join(workspace, "AGENTS.md"));
  } finally {
    try {
      unlinkSync(temporary);
    } catch {
      // The rename already consumed the temporary file.
    }
  }
}

export interface WorkerExtensions {
  readonly identityValidator: WorkerIdentityValidator;
  readonly workerRegistrar?: WorkerRegistrar;
  readonly taskHandler?: WorkerTaskHandler;
  readonly taskReporter?: TaskReporter;
  readonly approvalHandler?: DecisionEvaluator;
  readonly approvalAudit?: ApprovalAudit;
  readonly subtaskMcpResolver?: SubtaskMcpResolver;
  readonly hooks: readonly WorkerHook[];
}

export type ExtensionLoader = (specifier: string) => Promise<unknown>;

async function extension(
  path_: string,
  name: string,
  method: string,
  load: ExtensionLoader,
  args: readonly unknown[] = [],
): Promise<unknown> {
  if (!path_.trim()) {
    throw new ConfigurationError(`extensions.${name} is required`);
  }
  const [specifier, attribute] = splitExtension(path_);
  const target = /^[./]/.test(specifier) ? pathToFileURL(path.resolve(specifier)).href : specifier;
  let exported: unknown;
  try {
    const module = (await load(target)) as Record<string, unknown>;
    if (!Object.hasOwn(module, attribute)) {
      throw new Error("export is missing");
    }
    exported = module[attribute];
  } catch {
    throw new ConfigurationError(`Unable to load extension: ${path_}`);
  }
  const instance =
    typeof exported === "function"
      ? construct(exported as new () => unknown, path_, args)
      : exported;
  if (
    typeof instance !== "object" ||
    instance === null ||
    typeof (instance as Record<string, unknown>)[method] !== "function"
  ) {
    throw new ConfigurationError(`Extension ${path_} does not provide ${method}()`);
  }
  return instance;
}

/** `module#export` names an export; without `#` the default export is used. */
function splitExtension(path_: string): [string, string] {
  const separator = path_.indexOf("#");
  const specifier = separator === -1 ? path_ : path_.slice(0, separator);
  const attribute = separator === -1 ? "default" : path_.slice(separator + 1);
  if (!specifier.trim() || !attribute.trim()) {
    throw new ConfigurationError(`Invalid extension path: ${path_}`);
  }
  return [specifier.trim(), attribute.trim()];
}

/** A class is instantiated without arguments unless its constructor declares parameters. */
function construct(target: new () => unknown, path_: string, args: readonly unknown[]): unknown {
  try {
    return target.length > 0
      ? new (target as new (...values: unknown[]) => unknown)(...args)
      : new target();
  } catch {
    throw new ConfigurationError(`Unable to load extension: ${path_}`);
  }
}

export async function loadWorkerExtensions(
  config: WorkerConfig,
  load: ExtensionLoader = (specifier) => import(specifier),
): Promise<WorkerExtensions> {
  const paths = config.extensions;
  const optional = async (path_: string, name: string, method: string) =>
    path_.trim() ? extension(path_, name, method, load) : undefined;
  return {
    identityValidator: (await extension(
      paths.identityValidator,
      "identity-validator",
      "validate",
      load,
      // The only value a validator class may ask for: the fixed `identity.worker-id`, if any.
      [config.identity.workerId],
    )) as WorkerIdentityValidator,
    workerRegistrar: (await optional(paths.workerRegistrar, "worker-registrar", "register")) as
      WorkerRegistrar | undefined,
    taskHandler: (await optional(paths.taskHandler, "task-handler", "execute")) as
      WorkerTaskHandler | undefined,
    taskReporter: (await optional(paths.taskReporter, "task-reporter", "running")) as
      TaskReporter | undefined,
    approvalHandler: (await optional(paths.approvalHandler, "approval-handler", "onPermission")) as
      DecisionEvaluator | undefined,
    approvalAudit: (await optional(paths.approvalAudit, "approval-audit", "record")) as
      ApprovalAudit | undefined,
    hooks: (await Promise.all(
      paths.hooks.map((path_) => extension(path_, "hooks", "onReady", load)),
    )) as WorkerHook[],
    subtaskMcpResolver: (await optional(
      paths.subtaskMcpResolver,
      "subtask-mcp-resolver",
      "resolve",
    )) as SubtaskMcpResolver | undefined,
  };
}

export function buildWorker(
  config: WorkerConfig,
  extensions: WorkerExtensions,
  secrets: Readonly<Record<string, string | undefined>> = process.env,
): DigitalWorker {
  const identity = config.identity;
  return new DigitalWorker({
    baseUrl: config.baseUrl,
    auth: config.createAuth(secrets),
    workspace: config.workspace,
    ...(identity.workerId.trim()
      ? { identity: new WorkerIdentity(identity.workerId, identity.displayName) }
      : { displayName: identity.displayName }),
    role: identity.role,
    abilities: identity.abilities.map((name) => new Ability(name)),
    workerRegistrar: extensions.workerRegistrar,
    identityValidator: extensions.identityValidator,
    clientId: config.clientId || undefined,
    deviceId: config.deviceId || undefined,
    deviceName: identity.deviceName || undefined,
    stateDir: config.stateDir,
    outboxLimits: config.outbox,
    concurrency: config.execution.concurrency,
    recoveryPolicy: config.recoveryPolicy,
    permissionSettings: config.permission.toPermissionSettings(
      config.permissionPolicy,
      config.tools.browser.permissionMode,
    ),
    approvalChannel: config.approvalChannel,
    approvalHandler: extensions.approvalHandler,
    approvalAudit: extensions.approvalAudit,
    taskHandler: extensions.taskHandler,
    taskReporter: extensions.taskReporter,
    workerHooks: extensions.hooks,
    connectTimeoutMs: config.execution.connectTimeoutMs,
    drainTimeoutMs: config.execution.drainTimeoutMs,
    requestTimeoutMs: config.execution.requestTimeoutMs,
    streamIdleTimeoutMs: config.execution.streamIdleTimeoutMs,
    toolExecutionTimeoutMs: config.execution.toolExecutionTimeoutMs,
    enableBuiltinTools: config.tools.builtinTools,
    allowedShellCommands: config.tools.allowedShellCommands,
    shellCommandTimeoutMs: config.tools.shellCommandTimeoutMs,
    enableMediaTools: config.tools.media,
    enableRequestUserAction: config.tools.requestUserAction,
    ...(config.tools.browser.mode === BrowserMode.DISABLED
      ? {}
      : { browserSettings: config.tools.browser.createSettings(secrets) }),
    requestDefaults: config.request,
    defaultFlowId: config.defaultFlowId || undefined,
    authBaseUrl: config.authBaseUrl || undefined,
    loginPathPatterns: config.loginPathPatterns,
    collaborationClientType: (config.collaborationClientType ||
      undefined) as DigitalWorkerInit["collaborationClientType"],
    principalId: identity.principalId || undefined,
    subtaskMcpResolver: extensions.subtaskMcpResolver,
    subtaskMaxTasks: config.tools.subtask.maxTasks,
    subtaskMaxParallelism: config.tools.subtask.maxParallelism,
    subtaskTimeoutMs: config.tools.subtask.timeoutMs,
    ...(config.tools.skills.enabled
      ? {
          skills: {
            workspaceDir: config.tools.skills.workspaceDir,
            userDir: config.tools.skills.userDir,
            compatDir: config.tools.skills.compatDir,
            bundledResources: config.tools.skills.bundledResources,
            platformEnabled: config.tools.skills.platformEnabled,
            toleratePlatformFailure: config.tools.skills.toleratePlatformFailure,
            defaultNames: config.tools.skills.defaultNames,
          },
        }
      : {}),
    ...(config.mcp.enabled
      ? {
          mcp: {
            requestTimeoutMs: config.mcp.requestTimeoutMs,
          },
        }
      : {}),
  });
}

export interface RunWorkerInit {
  readonly secrets?: Readonly<Record<string, string | undefined>>;
  readonly load?: ExtensionLoader;
  readonly logger?: DigitalWorkerInit["logger"];
  /** Aborting it stops the worker; by default SIGINT and SIGTERM are handled. */
  readonly signal?: AbortSignal;
}

/** Loads the configuration, starts the worker and resolves when a stop is requested. */
export async function runWorker(
  configPath: string,
  init: RunWorkerInit = {},
): Promise<"signal" | "offline"> {
  const config = await WorkerConfig.load(configPath);
  installWorkspaceInstructions(path.dirname(configPath), config.workspace);
  const extensions = await loadWorkerExtensions(config, init.load);
  const worker = buildWorker(config, extensions, init.secrets);
  const health = config.healthCheck.port
    ? new HealthServer(() => worker.healthStatus(), config.healthCheck.port, {
        host: config.healthCheck.host,
        logger: init.logger,
      })
    : undefined;
  const stop = new AbortController();
  const onSignal = (): void => stop.abort();
  const usesProcessSignals = init.signal === undefined;
  if (usesProcessSignals) {
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  } else {
    init.signal?.addEventListener("abort", onSignal, { once: true });
  }
  const logger = init.logger ?? NOOP_LOGGER;
  try {
    await health?.start();
    if (stop.signal.aborted) {
      return "signal";
    }
    let failure: { error: unknown } | undefined;
    const starting = worker.start().then(undefined, (error: unknown) => {
      failure = { error };
    });
    const outcome = await Promise.race([
      starting.then(() => "started" as const),
      new Promise<"signal">((resolve) =>
        stop.signal.addEventListener("abort", () => resolve("signal"), { once: true }),
      ),
    ]);
    if (outcome === "signal") {
      logger.info("Worker stopping: signal received");
      return "signal";
    }
    if (failure) {
      throw failure.error;
    }
    logger.info(
      `Worker started: worker_id=${worker.identity?.workerId ?? ""} client_id=${worker.resolvedClientId ?? ""}`,
    );
    const reason = await waitForStop(worker, stop.signal);
    logger.info(
      `Worker stopping: ${reason === "signal" ? "signal received" : "worker went offline"}`,
    );
    return reason;
  } finally {
    if (usesProcessSignals) {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    } else {
      init.signal?.removeEventListener("abort", onSignal);
    }
    try {
      await worker.close();
    } finally {
      logger.info(`Worker stopped: state=${worker.state}`);
      await health?.close();
    }
  }
}

function waitForStop(worker: DigitalWorker, signal: AbortSignal): Promise<"signal" | "offline"> {
  return new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve("signal"), { once: true });
    void worker.wait().then(() => resolve("offline"));
  });
}
