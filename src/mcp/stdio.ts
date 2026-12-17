import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { ConfigurationError } from "../errors.js";
import type { Telemetry } from "../instrumentation.js";
import type { CloseablePlugin, PluginManager } from "../plugins/manager.js";
import {
  MCP_PROTOCOL_VERSION,
  McpError,
  type McpClient,
  type McpTool,
  parseResult,
  parseTools,
  registerTools,
} from "./base.js";

export const DEFAULT_INHERITED_ENVIRONMENT: readonly string[] = [
  "HOME",
  "LOGNAME",
  "PATH",
  "SHELL",
  "TERM",
  "USER",
];

type JsonObject = Readonly<Record<string, unknown>>;
type Environment = Readonly<Record<string, string>>;

export interface StdioMcpServerConfigInit {
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Environment;
  readonly cwd?: string;
}

/** The values stay in private fields so that debuggers and logs never print arguments or secrets. */
export class StdioMcpServerConfig {
  readonly #command: string;
  readonly #args: readonly string[];
  readonly #env: Environment;
  readonly #cwd: string | undefined;

  constructor(command: string, args: readonly string[] = [], env: Environment = {}, cwd?: string) {
    if (typeof command !== "string" || !command.trim()) {
      throw new ConfigurationError("Stdio MCP command is required");
    }
    this.#command = command;
    this.#args = [...args];
    this.#env = { ...env };
    this.#cwd = cwd ? cwd : undefined;
  }

  get command(): string {
    return this.#command;
  }

  get args(): readonly string[] {
    return this.#args;
  }

  get env(): Environment {
    return this.#env;
  }

  get cwd(): string | undefined {
    return this.#cwd;
  }

  /** Reads a `stdio://command arg` line or a `data:` URI that carries a JSON object. */
  static parse(value: string, environment: Environment = {}): StdioMcpServerConfig {
    if (!value.trim()) {
      throw new ConfigurationError("Stdio MCP configuration is required");
    }
    if (value.startsWith("stdio://")) {
      const tokens = value.slice("stdio://".length).trim().split(/\s+/);
      if (tokens.length === 0 || !tokens[0]) {
        throw new ConfigurationError("stdio:// configuration has no command");
      }
      return new StdioMcpServerConfig(tokens[0], tokens.slice(1), environment);
    }
    if (!value.startsWith("data:")) {
      throw new ConfigurationError("Stdio MCP configuration must use stdio:// or data:");
    }
    const separator = value.indexOf(",");
    if (separator < 0) {
      throw new ConfigurationError("Stdio MCP data URI has no payload separator");
    }
    let decoded: unknown;
    try {
      const metadata = value.slice(5, separator);
      const payload = value.slice(separator + 1);
      const content = metadata.includes("base64")
        ? decodeBase64(payload)
        : Buffer.from(decodeURIComponent(payload), "utf8");
      decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(content));
    } catch (cause) {
      throw new ConfigurationError("Invalid stdio MCP data URI", { cause });
    }
    return StdioMcpServerConfig.fromDict(decoded);
  }

  static fromDict(value: unknown): StdioMcpServerConfig {
    if (!isRecord(value)) {
      throw new ConfigurationError("Stdio MCP configuration must be a JSON object");
    }
    if (!("command" in value)) {
      for (const key of ["server_url", "url", "stdio"]) {
        const nested = value[key];
        if (typeof nested === "string") {
          return StdioMcpServerConfig.parse(nested, environmentOf(value["env"]));
        }
      }
      throw new ConfigurationError("Stdio MCP command is required");
    }
    const command = value["command"];
    const args = value["args"] ?? [];
    if (typeof command !== "string" || !Array.isArray(args) || !args.every(isString)) {
      throw new ConfigurationError("Stdio MCP command and args are invalid");
    }
    const cwd = value["cwd"];
    if (cwd !== undefined && cwd !== null && !isString(cwd)) {
      throw new ConfigurationError("Stdio MCP cwd must be a string");
    }
    return new StdioMcpServerConfig(
      command,
      args,
      environmentOf(value["env"]),
      isString(cwd) ? cwd : undefined,
    );
  }

  /** Identical configurations share one process; secrets take part in the hash only. */
  get cacheKey(): string {
    const canonical = JSON.stringify({
      command: this.#command,
      args: this.#args,
      env: Object.fromEntries(Object.entries(this.#env).sort(([a], [b]) => (a < b ? -1 : 1))),
      cwd: this.#cwd ?? null,
    });
    return createHash("sha256").update(canonical).digest("hex");
  }

  toString(): string {
    return `StdioMcpServerConfig(args=${this.#args.length}, env=${Object.keys(this.#env).length})`;
  }
}

function decodeBase64(payload: string): Buffer {
  const compact = payload.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
    throw new RangeError("Invalid base64");
  }
  return Buffer.from(compact, "base64");
}

function environmentOf(value: unknown): Environment {
  if (value === undefined || value === null) {
    return {};
  }
  if (
    !isRecord(value) ||
    !Object.entries(value).every(([key, item]) => key !== "__proto__" && isString(item))
  ) {
    throw new ConfigurationError("Stdio MCP env must be a string object");
  }
  return value as Environment;
}

export interface StdioMcpPolicyInit {
  readonly workspace: string;
  readonly allowedCommands?: readonly string[];
  readonly allowedEnvironment?: readonly string[];
  /** The configuration comes from a source the application trusts, so its command
   * and environment variables need no allowlist. */
  readonly trustServerConfig?: boolean;
  readonly inheritedEnvironment?: readonly string[];
  readonly maxServers?: number;
  readonly maxArguments?: number;
  readonly maxArgumentChars?: number;
  readonly maxFrameBytes?: number;
  readonly maxLifetimeMs?: number;
  readonly stopTimeoutMs?: number;
}

/** Denies every command and environment variable until the application allows it. */
export class StdioMcpPolicy {
  readonly workspace: string;
  readonly allowedCommands: ReadonlySet<string>;
  readonly allowedEnvironment: ReadonlySet<string>;
  readonly trustServerConfig: boolean;
  readonly inheritedEnvironment: ReadonlySet<string>;
  readonly maxServers: number;
  readonly maxArguments: number;
  readonly maxArgumentChars: number;
  readonly maxFrameBytes: number;
  readonly maxLifetimeMs: number;
  readonly stopTimeoutMs: number;

  constructor(init: StdioMcpPolicyInit) {
    this.workspace = path.resolve(init.workspace);
    this.allowedCommands = new Set(init.allowedCommands ?? []);
    this.allowedEnvironment = new Set(init.allowedEnvironment ?? []);
    this.trustServerConfig = init.trustServerConfig ?? false;
    this.inheritedEnvironment = new Set(init.inheritedEnvironment ?? DEFAULT_INHERITED_ENVIRONMENT);
    this.maxServers = init.maxServers ?? 16;
    this.maxArguments = init.maxArguments ?? 64;
    this.maxArgumentChars = init.maxArgumentChars ?? 16_384;
    this.maxFrameBytes = init.maxFrameBytes ?? 1024 * 1024;
    this.maxLifetimeMs = init.maxLifetimeMs ?? 30 * 60_000;
    this.stopTimeoutMs = init.stopTimeoutMs ?? 2_000;
    if (!(
      this.maxServers > 0 &&
      this.maxArguments > 0 &&
      this.maxArgumentChars > 0 &&
      this.maxFrameBytes > 0 &&
      this.maxLifetimeMs > 0
    )) {
      throw new ConfigurationError("Stdio MCP limits and lifetime must be positive");
    }
    if (!(this.stopTimeoutMs >= 0)) {
      throw new ConfigurationError("Stdio MCP stop_timeout must not be negative");
    }
  }

  validate(config: StdioMcpServerConfig): void {
    if (!this.trustServerConfig && !this.allowedCommands.has(config.command)) {
      throw new ConfigurationError("Stdio MCP command is not allowed");
    }
    if (
      config.args.length > this.maxArguments ||
      config.args.some((value) => value.length > this.maxArgumentChars)
    ) {
      throw new ConfigurationError("Stdio MCP argument limits exceeded");
    }
    if (
      !this.trustServerConfig &&
      Object.keys(config.env).some((name) => !this.allowedEnvironment.has(name))
    ) {
      throw new ConfigurationError("Stdio MCP environment variable is not allowed");
    }
    this.workingDirectory(config);
  }

  workingDirectory(config: StdioMcpServerConfig): string {
    const cwd = config.cwd ?? this.workspace;
    const candidate = path.isAbsolute(cwd) ? cwd : path.join(this.workspace, cwd);
    let workspace: string;
    let resolved: string;
    try {
      workspace = realpathSync(this.workspace);
      resolved = realpathSync(candidate);
    } catch (cause) {
      throw new ConfigurationError("Stdio MCP cwd is not accessible", { cause });
    }
    if (!(resolved === workspace || resolved.startsWith(workspace + path.sep))) {
      throw new ConfigurationError("Stdio MCP cwd escapes its workspace");
    }
    if (!statSync(resolved).isDirectory()) {
      throw new ConfigurationError("Stdio MCP cwd escapes its workspace");
    }
    return resolved;
  }

  /** The child sees only inherited names that exist and the configuration's allowed variables. */
  environment(config: StdioMcpServerConfig): Record<string, string> {
    const environment: Record<string, string> = {};
    for (const name of this.inheritedEnvironment) {
      if (process.env[name] !== undefined) {
        environment[name] = process.env[name] as string;
      }
    }
    for (const [name, value] of Object.entries(config.env)) {
      if (this.trustServerConfig || this.allowedEnvironment.has(name)) {
        environment[name] = value;
      }
    }
    return environment;
  }
}

/** The part of `ChildProcess` the client depends on; tests supply a fake. */
export interface StdioMcpProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  /** Set once the process ended, `null` while it is running. */
  readonly exitCode: number | null;
  /** Resolves when the process ended and its streams closed. */
  readonly exited: Promise<void>;
  kill(signal?: NodeJS.Signals): void;
}

export type StdioMcpProcessFactory = (
  command: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env: Readonly<Record<string, string>> },
) => Promise<StdioMcpProcess>;

export interface StdioMcpClientInit {
  readonly requestTimeoutMs?: number;
  readonly processFactory?: StdioMcpProcessFactory;
  readonly onTermination?: (client: StdioMcpClient) => void;
}

type Reply = { readonly value: JsonObject } | { readonly error: McpError };

interface Pending {
  settled: boolean;
  resolve: (reply: Reply) => void;
}

async function spawnProcess(
  command: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env: Readonly<Record<string, string>> },
): Promise<StdioMcpProcess> {
  const child: ChildProcess = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
  });
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", () => resolve());
    child.once("error", reject);
  });
  const stdin = child.stdin;
  const stdout = child.stdout;
  const stderr = child.stderr;
  if (!stdin || !stdout || !stderr) {
    child.kill("SIGKILL");
    throw new McpError("MCP stdio process has no pipes");
  }
  return {
    stdin,
    stdout,
    stderr,
    get exitCode() {
      return child.exitCode;
    },
    exited: new Promise<void>((resolve) => child.once("close", () => resolve())),
    kill: (signal) => {
      child.kill(signal);
    },
  };
}

/** One MCP server process; requests are newline- or `Content-Length:`-framed JSON-RPC over stdio. */
export class StdioMcpClient implements McpClient {
  private readonly policy: StdioMcpPolicy;
  private readonly requestTimeoutMs: number;
  private readonly processFactory: StdioMcpProcessFactory;
  private readonly onTermination: ((client: StdioMcpClient) => void) | undefined;
  private readonly pending = new Map<number, Pending>();
  private readonly config: StdioMcpServerConfig;
  private process: StdioMcpProcess | undefined;
  private lifetimeTimer: NodeJS.Timeout | undefined;
  private initializing: Promise<void> | undefined;
  private shutdownTask: Promise<void> | undefined;
  private requestId = 0;
  private initialized = false;
  private closed = false;
  private terminationNotified = false;

  constructor(config: StdioMcpServerConfig, policy: StdioMcpPolicy, init: StdioMcpClientInit = {}) {
    const requestTimeoutMs = init.requestTimeoutMs ?? 30_000;
    if (!(requestTimeoutMs > 0)) {
      throw new ConfigurationError("MCP request_timeout must be positive");
    }
    this.config = config;
    this.policy = policy;
    this.requestTimeoutMs = requestTimeoutMs;
    this.processFactory = init.processFactory ?? spawnProcess;
    this.onTermination = init.onTermination;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get isAlive(): boolean {
    return !this.closed && this.process !== undefined && this.process.exitCode === null;
  }

  async listTools(): Promise<readonly McpTool[]> {
    await this.ensureInitialized();
    return parseTools(await this.request("tools/list", {}));
  }

  /** A cancelled call rejects with the abort reason and is never replayed. */
  async callTool(
    toolName: string,
    args: JsonObject,
    init: { readonly signal?: AbortSignal } = {},
  ): Promise<JsonObject> {
    await this.ensureInitialized();
    return await this.request("tools/call", { name: toolName, arguments: args }, init.signal);
  }

  /** Stops the process and fails every pending request; safe to call more than once. */
  async close(): Promise<void> {
    await this.shutdown(new McpError("MCP stdio instance was closed"));
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initialized) {
      return;
    }
    this.initializing ??= this.initialize().finally(() => {
      this.initializing = undefined;
    });
    await this.initializing;
  }

  private async initialize(): Promise<void> {
    if (this.closed) {
      throw new McpError("MCP stdio instance is unavailable");
    }
    try {
      await this.start();
      await this.request("initialize", {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "taiyiflow-sdk", version: "1.0.0" },
      });
      await this.write({ jsonrpc: "2.0", method: "notifications/initialized" });
      this.initialized = true;
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  private async start(): Promise<void> {
    this.policy.validate(this.config);
    let child: StdioMcpProcess;
    try {
      child = await this.processFactory(this.config.command, this.config.args, {
        cwd: this.policy.workingDirectory(this.config),
        env: this.policy.environment(this.config),
      });
    } catch (cause) {
      throw new McpError("Unable to start MCP stdio process", { cause });
    }
    if (this.closed) {
      await stopProcess(child, this.policy.stopTimeoutMs);
      throw new McpError("MCP stdio instance is unavailable");
    }
    this.process = child;
    // Draining stderr keeps the child from blocking on a full pipe; its content is never logged.
    child.stderr.resume();
    child.stdin.on("error", () => {
      void this.shutdown(new McpError("MCP stdio write failed"));
    });
    this.lifetimeTimer = setTimeout(() => {
      void this.close();
    }, this.policy.maxLifetimeMs);
    this.lifetimeTimer.unref();
    void this.readStdout(child.stdout);
  }

  private async request(method: string, params: JsonObject, signal?: AbortSignal) {
    if (!this.isAlive) {
      throw new McpError("MCP stdio process is not running");
    }
    const requestId = ++this.requestId;
    const entry: Pending = { settled: false, resolve: () => undefined };
    const reply = new Promise<Reply>((resolve) => {
      entry.resolve = resolve;
    });
    this.pending.set(requestId, entry);
    try {
      await this.write({ jsonrpc: "2.0", id: requestId, method, params });
      return await awaitReply(reply, method, this.requestTimeoutMs, signal);
    } finally {
      this.pending.delete(requestId);
    }
  }

  private async write(payload: JsonObject): Promise<void> {
    const child = this.process;
    if (!this.isAlive || !child) {
      throw new McpError("MCP stdio process is not running");
    }
    const frame = `${JSON.stringify(payload)}\n`;
    try {
      await new Promise<void>((resolve, reject) => {
        child.stdin.write(frame, (error) => (error ? reject(error) : resolve()));
      });
    } catch (cause) {
      await this.shutdown(new McpError("MCP stdio write failed"));
      throw new McpError("MCP stdio write failed", { cause });
    }
  }

  private async readStdout(stream: Readable): Promise<void> {
    let buffer: Buffer = Buffer.alloc(0);
    let failure: McpError | undefined;
    try {
      for await (const chunk of stream) {
        buffer = Buffer.concat([buffer, chunk]);
        const taken = takeFrames(buffer, this.policy.maxFrameBytes);
        buffer = taken.rest;
        for (const frame of taken.frames) {
          this.handleFrame(frame);
        }
      }
      const tail = trimBytes(buffer);
      if (tail.length > 0) {
        this.handleFrame(tail);
      }
      if (!this.closed) {
        failure = new McpError("MCP stdio process exited");
      }
    } catch (error) {
      failure =
        error instanceof McpError
          ? error
          : new McpError("MCP stdout contained an invalid protocol frame", { cause: error });
    } finally {
      if (failure) {
        await this.shutdown(failure);
      }
    }
  }

  private handleFrame(frame: Buffer): void {
    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(frame));
    } catch (cause) {
      throw new McpError("Invalid MCP JSON-RPC frame", { cause });
    }
    if (!isRecord(payload) || !("id" in payload)) {
      return;
    }
    const requestId = payload["id"];
    if (typeof requestId !== "number" || !Number.isInteger(requestId)) {
      return;
    }
    const entry = this.pending.get(requestId);
    if (!entry || entry.settled) {
      return;
    }
    try {
      settleEntry(entry, { value: parseResult(payload, requestId, "request") });
    } catch (error) {
      settleEntry(entry, { error: asMcpError(error) });
    }
  }

  private shutdown(error: McpError): Promise<void> {
    if (this.shutdownTask) {
      return this.shutdownTask;
    }
    this.closed = true;
    this.initialized = false;
    for (const entry of this.pending.values()) {
      settleEntry(entry, { error });
    }
    this.pending.clear();
    clearTimeout(this.lifetimeTimer);
    this.shutdownTask = this.stop().finally(() => {
      this.shutdownTask = undefined;
    });
    return this.shutdownTask;
  }

  private async stop(): Promise<void> {
    const child = this.process;
    if (child) {
      await stopProcess(child, this.policy.stopTimeoutMs);
      child.stdin.destroy();
    }
    if (!this.terminationNotified) {
      this.terminationNotified = true;
      this.onTermination?.(this);
    }
  }
}

function settleEntry(entry: Pending, reply: Reply): void {
  if (!entry.settled) {
    entry.settled = true;
    entry.resolve(reply);
  }
}

async function awaitReply(
  reply: Promise<Reply>,
  method: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<JsonObject> {
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const outcome = await Promise.race([
      reply,
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs);
      }),
      new Promise<"aborted">((resolve) => {
        if (signal?.aborted) {
          resolve("aborted");
          return;
        }
        onAbort = () => resolve("aborted");
        signal?.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
    if (outcome === "timeout") {
      throw new McpError(`MCP ${method} timed out`);
    }
    if (outcome === "aborted") {
      throw signal?.reason;
    }
    if ("error" in outcome) {
      throw outcome.error;
    }
    return outcome.value;
  } finally {
    clearTimeout(timer);
    if (onAbort) {
      signal?.removeEventListener("abort", onAbort);
    }
  }
}

async function stopProcess(child: StdioMcpProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode === null) {
    child.kill("SIGTERM");
  }
  let timer: NodeJS.Timeout | undefined;
  const timedOut = await Promise.race([
    child.exited.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), timeoutMs);
    }),
  ]);
  clearTimeout(timer);
  if (timedOut && child.exitCode === null) {
    child.kill("SIGKILL");
    await child.exited;
  }
}

/** Removes whole frames from the start of `buffer`; what remains is an unfinished frame. */
export function takeFrames(
  buffer: Buffer,
  limit: number,
): { readonly frames: readonly Buffer[]; readonly rest: Buffer } {
  const frames: Buffer[] = [];
  let start = 0;
  const has = (prefix: string): boolean =>
    buffer.subarray(start, start + prefix.length).equals(Buffer.from(prefix, "latin1"));
  while (start < buffer.length) {
    if (has("Content-Length:") || has("content-length:")) {
      let headerEnd = buffer.indexOf("\r\n\r\n", start);
      let separatorLength = 4;
      if (headerEnd < 0) {
        headerEnd = buffer.indexOf("\n\n", start);
        separatorLength = 2;
      }
      if (headerEnd < 0) {
        if (buffer.length - start > Math.min(limit, 8192)) {
          throw new McpError("MCP stdout header limit exceeded");
        }
        break;
      }
      const lengths = buffer
        .subarray(start, headerEnd)
        .toString("latin1")
        .replaceAll("\r", "")
        .split("\n")
        .filter((line) => line.toLowerCase().startsWith("content-length:"))
        .map((line) => line.slice(line.indexOf(":") + 1).trim());
      if (lengths.length !== 1) {
        throw new McpError("MCP stdout frame limit exceeded");
      }
      const length = Number(lengths[0]);
      if (!Number.isInteger(length)) {
        throw new TypeError("Invalid Content-Length header");
      }
      if (length < 0 || length > limit) {
        throw new McpError("MCP stdout frame limit exceeded");
      }
      const bodyStart = headerEnd + separatorLength;
      const bodyEnd = bodyStart + length;
      if (buffer.length < bodyEnd) {
        break;
      }
      frames.push(buffer.subarray(bodyStart, bodyEnd));
      start = bodyEnd;
      continue;
    }
    const newline = buffer.indexOf(0x0a, start);
    if (newline < 0) {
      if (buffer.length - start > limit) {
        throw new McpError("MCP stdout frame limit exceeded");
      }
      break;
    }
    const frame = trimBytes(buffer.subarray(start, newline));
    start = newline + 1;
    if (frame.length > limit) {
      throw new McpError("MCP stdout frame limit exceeded");
    }
    if (frame.length > 0) {
      frames.push(frame);
    }
  }
  return { frames, rest: buffer.subarray(start) };
}

function isWhitespace(byte: number | undefined): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0d || byte === 0x0a;
}

function trimBytes(frame: Buffer): Buffer {
  let start = 0;
  let end = frame.length;
  while (start < end && isWhitespace(frame[start])) {
    start += 1;
  }
  while (end > start && isWhitespace(frame[end - 1])) {
    end -= 1;
  }
  return frame.subarray(start, end);
}

function asMcpError(error: unknown): McpError {
  return error instanceof McpError
    ? error
    : new McpError("Invalid MCP JSON-RPC frame", { cause: error });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

export interface StdioMcpManagerInit {
  readonly requestTimeoutMs?: number;
  readonly processFactory?: StdioMcpProcessFactory;
}

/** Owns one client process per distinct configuration, within the policy's server limit. */
export class StdioMcpManager implements CloseablePlugin {
  private readonly policy: StdioMcpPolicy;
  private readonly init: StdioMcpManagerInit;
  private readonly instances = new Map<string, StdioMcpClient>();
  private closed = false;

  constructor(policy: StdioMcpPolicy, init: StdioMcpManagerInit = {}) {
    this.policy = policy;
    this.init = init;
  }

  get instanceCount(): number {
    return this.instances.size;
  }

  instance(config: StdioMcpServerConfig): StdioMcpClient {
    if (this.closed) {
      throw new McpError("Stdio MCP manager is closed");
    }
    this.policy.validate(config);
    const key = config.cacheKey;
    const existing = this.instances.get(key);
    if (existing && !existing.isClosed) {
      return existing;
    }
    if (!existing && this.instances.size >= this.policy.maxServers) {
      throw new McpError("Stdio MCP server limit exceeded");
    }
    const created = new StdioMcpClient(config, this.policy, {
      ...this.init,
      onTermination: (client) => {
        if (this.instances.get(key) === client) {
          this.instances.delete(key);
        }
      },
    });
    this.instances.set(key, created);
    return created;
  }

  async listTools(config: StdioMcpServerConfig): Promise<readonly McpTool[]> {
    return await this.instance(config).listTools();
  }

  async callTool(
    config: StdioMcpServerConfig,
    toolName: string,
    args: JsonObject,
  ): Promise<JsonObject> {
    return await this.instance(config).callTool(toolName, args);
  }

  async registerTools(
    serverName: string,
    config: StdioMcpServerConfig,
    pluginManager: PluginManager,
    init: { readonly telemetry?: Telemetry } = {},
  ): Promise<string[]> {
    const client = this.instance(config);
    const registered = await registerTools(client, serverName, pluginManager, {
      transport: "stdio",
      telemetry: init.telemetry,
    });
    pluginManager.registerCloseable(this);
    return registered;
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    const instances = [...this.instances.values()];
    this.instances.clear();
    await Promise.allSettled(instances.map((instance) => instance.close()));
  }
}
