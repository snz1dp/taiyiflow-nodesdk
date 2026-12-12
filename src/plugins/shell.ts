import { type ChildProcess, spawn } from "node:child_process";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { redact, ToolExecutionError } from "../errors.js";
import { NOOP_LOGGER, type Logger } from "../logger.js";
import { type ToolCall, ToolResult, toolCallArguments } from "../models/tool.js";
import {
  PluginManager,
  toolDefinition,
  type ToolExecutionContext,
  type ToolHandler,
} from "./manager.js";
import {
  BackgroundProcessRegistry,
  ManagedProcess,
  OutputBuffer,
  readStream,
  processReturnCode,
  terminateProcess,
} from "./processes.js";
import type { UserInteractionHandler, UserInteractionResponse } from "./interaction.js";
import { FILE_SEARCH_SKIP_DIRS } from "./search.js";
import {
  AUDIT_NOTE,
  WorkspaceAudit,
  type AuditResult,
  type WorkspaceScan,
  isIgnoredDirectory,
} from "./workspace.js";

const MAX_TIMEOUT_SECONDS = 6000;
const MAX_STDIN_CHARS = 1_000_000;
const STDIN_PROMPT_TIMEOUT_SECONDS = 300;
const DIRECTORY_OPS_MAX_FILES = 1000;
const DIRECTORY_LIST_DEPTH = 12;
const CANCELLATION_POLL_MS = 50;
const INTERPRETERS: ReadonlySet<string> = new Set([
  "python",
  "python3",
  "node",
  "deno",
  "bun",
  "bash",
  "sh",
  "zsh",
]);
const BUILD_COMMANDS: ReadonlySet<string> = new Set([
  "npm",
  "yarn",
  "pnpm",
  "mvn",
  "mvnw",
  "gradle",
  "gradlew",
  "cargo",
  "go",
  "make",
]);
const BUILD_ACTIONS: ReadonlySet<string> = new Set([
  "run",
  "build",
  "install",
  "test",
  "generate",
  "compile",
  "package",
]);
const GREP_SHORT_OPTIONS = /^-[A-Za-z]*[rR][A-Za-z]*$/;

export interface DeclaredOperation {
  readonly type: string;
  readonly path: string | undefined;
  readonly newPath: string | undefined;
  readonly artifact: boolean;
  readonly directory: boolean;
}

/** The run was cancelled while a foreground command was executing; the child is terminated. */
export class ShellCommandCancelledError extends ToolExecutionError {
  constructor() {
    super("Shell command cancelled");
  }
}

export interface ShellPluginInit {
  readonly timeoutMs?: number;
  readonly maxOutputChars?: number;
  readonly processRegistry?: BackgroundProcessRegistry;
  readonly workspaceAudit?: WorkspaceAudit;
  readonly logger?: Logger;
  readonly userInteractionHandler?: UserInteractionHandler;
}

interface BackgroundAudit {
  readonly sessionId: string;
  readonly runId: string | undefined;
  readonly declared: readonly DeclaredOperation[];
  readonly baseline: WorkspaceScan | undefined;
  readonly extraReasons: string[];
  effective: readonly DeclaredOperation[];
  audit: AuditResult | undefined;
  settled: boolean;
}

type OperationMap = Map<string, Record<string, unknown>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function present(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function isRelativeTo(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function degradedScan(reason: string): WorkspaceScan {
  return { complete: false, degradationReasons: [reason], entries: new Map(), scannedEntries: 0 };
}

function degradedAudit(reason: string): AuditResult {
  return { complete: false, degradationReasons: [reason], changes: [], scannedEntries: 0 };
}

/** Mirrors Python's `:g` formatting of a duration in seconds. */
function formatSeconds(value: number): string {
  if (Number.isInteger(value) && Math.abs(value) < 1_000_000) {
    return String(value);
  }
  const [mantissa, exponent] = value.toPrecision(6).split("e");
  const trimmed = mantissa?.includes(".") ? mantissa.replace(/\.?0+$/, "") : mantissa;
  if (exponent === undefined) {
    return trimmed ?? String(value);
  }
  const power = Number(exponent);
  return `${trimmed}e${power < 0 ? "-" : "+"}${String(Math.abs(power)).padStart(2, "0")}`;
}

function shellLikeSplit(command: string): string[] {
  const tokens: string[] = [];
  let token = "";
  let quote: "'" | '"' | undefined;
  let hasToken = false;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index] ?? "";
    if (quote === "'") {
      if (char === "'") {
        quote = undefined;
      } else {
        token += char;
      }
      continue;
    }
    if (quote === '"') {
      if (char === '"') {
        quote = undefined;
      } else if (
        char === "\\" &&
        index + 1 < command.length &&
        /["\\`$\n]/.test(command[index + 1] ?? "")
      ) {
        index += 1;
        token += command[index];
      } else {
        token += char;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      hasToken = true;
      continue;
    }
    if (char === "\\") {
      if (index + 1 >= command.length) {
        throw new SyntaxError("No escaped character");
      }
      index += 1;
      token += command[index];
      hasToken = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (hasToken) {
        tokens.push(token);
        token = "";
        hasToken = false;
      }
      continue;
    }
    token += char;
    hasToken = true;
  }
  if (quote !== undefined) {
    throw new SyntaxError("No closing quotation");
  }
  if (hasToken) {
    tokens.push(token);
  }
  return tokens;
}

function baseExecutableName(executable: string): string {
  const name = executable.replaceAll("\\", "/").split("/").pop() ?? "";
  const lowered = name.toLowerCase();
  return lowered.endsWith(".exe") ? lowered.slice(0, -4) : lowered;
}

export function withDefaultGrepExcludes(arguments_: readonly string[]): string[] {
  const executable = arguments_[0];
  if (executable === undefined || baseExecutableName(executable) !== "grep") {
    return [...arguments_];
  }
  let recursive = false;
  for (const option of arguments_.slice(1)) {
    if (option === "--") {
      break;
    }
    if (
      option === "--recursive" ||
      option === "--dereference-recursive" ||
      GREP_SHORT_OPTIONS.test(option)
    ) {
      recursive = true;
    } else if (option.startsWith("--exclude-dir") || option.startsWith("--no-exclude-dir")) {
      return [...arguments_];
    }
  }
  if (!recursive) {
    return [...arguments_];
  }
  return [
    executable,
    ...[...FILE_SEARCH_SKIP_DIRS].map((name) => `--exclude-dir=${name}`),
    ...arguments_.slice(1),
  ];
}

export function shouldScan(
  args: Readonly<Record<string, unknown>>,
  arguments_: readonly string[],
): boolean {
  if (Object.hasOwn(args, "scan_workspace")) {
    return args["scan_workspace"] === true;
  }
  if (Object.hasOwn(args, "scanWorkspace")) {
    return args["scanWorkspace"] === true;
  }
  if (!arguments_.length) {
    return false;
  }
  const executable = path.basename(arguments_[0] ?? "").toLowerCase();
  if (INTERPRETERS.has(executable)) {
    return true;
  }
  if (BUILD_COMMANDS.has(executable)) {
    return arguments_.slice(1).some((value) => BUILD_ACTIONS.has(value.toLowerCase()));
  }
  return false;
}

function resolveArgv(command: string, rawArgs: unknown): string[] {
  if (!present(rawArgs)) {
    return shellLikeSplit(command);
  }
  if (!Array.isArray(rawArgs) || rawArgs.some((item) => typeof item !== "string")) {
    throw new TypeError("'args' must be an array of strings");
  }
  return [command, ...(rawArgs as string[])];
}

function callTimeout(value: unknown, defaultSeconds: number): number {
  if (!present(value)) {
    return defaultSeconds;
  }
  if (typeof value === "boolean" || typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError("'timeout' must be a positive number of seconds");
  }
  if (value <= 0 || value > MAX_TIMEOUT_SECONDS) {
    throw new RangeError(
      `'timeout' must be within (0, ${formatSeconds(MAX_TIMEOUT_SECONDS)}] seconds`,
    );
  }
  return value;
}

function mergeEnv(rawEnv: unknown): Record<string, string> | undefined {
  if (!present(rawEnv)) {
    return undefined;
  }
  if (
    !isRecord(rawEnv) ||
    Object.values(rawEnv).some((value) => typeof value !== "string") ||
    Object.keys(rawEnv).some((key) => typeof key !== "string")
  ) {
    throw new TypeError("'env' must be an object of string values");
  }
  const entries = Object.entries(rawEnv).map(([key, value]) => [key, value as string] as const);
  if (
    entries.some(
      ([key, value]) => value.includes("\0") || key.includes("\0") || !key || key.includes("="),
    )
  ) {
    throw new RangeError("'env' contains an invalid variable name or value");
  }
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      merged[key] = value;
    }
  }
  for (const [key, value] of entries) {
    merged[key] = value;
  }
  return merged;
}

function tryParseJson(output: string): unknown {
  try {
    return JSON.parse(output);
  } catch {
    return null;
  }
}

function handleOf(args: Readonly<Record<string, unknown>>): string | undefined {
  const value = present(args["process_handle"]) ? args["process_handle"] : args["handle"];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function offsetOf(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

function asBoolean(value: unknown, defaultValue: boolean): boolean {
  if (!present(value)) {
    return defaultValue;
  }
  if (typeof value === "boolean") {
    return value;
  }
  return typeof value === "string" && value.toLowerCase() === "true";
}

function declaredPaths(declared: readonly DeclaredOperation[]): string[] {
  return declared
    .flatMap((operation) => [operation.path, operation.newPath])
    .filter((item): item is string => !!item);
}

function mergeDeclaredOperations(
  declared: readonly DeclaredOperation[],
  operations: OperationMap,
): number {
  let declaredCount = 0;
  for (const operation of declared) {
    if (!operation.artifact || operation.path === undefined) {
      continue;
    }
    declaredCount += 1;
    const output: Record<string, unknown> = { type: operation.type, path: operation.path };
    if (operation.newPath !== undefined) {
      output["newPath"] = operation.newPath;
    }
    const target =
      operation.type === "rename" && operation.newPath !== undefined
        ? operation.newPath
        : operation.path;
    addMetadata(target, output);
    const key = `${operation.type}|${operation.path}|${operation.newPath ?? "None"}`;
    if (!operations.has(key)) {
      operations.set(key, output);
    }
  }
  return declaredCount;
}

function mergeScanChanges(
  changes: AuditResult["changes"],
  operations: OperationMap,
  attribution: ((filePath: string) => boolean) | undefined,
): number {
  let scannedChanges = 0;
  for (const change of changes) {
    if (attribution && change.type === "edit" && !attribution(change.path)) {
      continue;
    }
    const key = `${change.type}|${change.path}|null`;
    if (operations.has(key)) {
      continue;
    }
    const output: Record<string, unknown> = {
      type: change.type,
      path: change.path,
      size: change.size ?? null,
      mtime: change.mtime ?? null,
    };
    if (change.sha256 !== undefined) {
      output["sha256"] = change.sha256;
    }
    output["source"] = "workspace_scan";
    operations.set(key, output);
    scannedChanges += 1;
  }
  return scannedChanges;
}

function appendAuditNode(
  result: Record<string, unknown>,
  audit: AuditResult,
  scannedChanges: number,
  declaredCount: number,
  extraReasons: readonly string[],
): void {
  result["workspace_audit"] = {
    enabled: true,
    complete: audit.complete && extraReasons.length === 0,
    degradation_reasons: [...audit.degradationReasons, ...extraReasons],
    scanned_entries: audit.scannedEntries,
    scan_changes: scannedChanges,
    declared_operations: declaredCount,
    note: AUDIT_NOTE,
  };
}

function addMetadata(filePath: string, output: Record<string, unknown>): void {
  let info;
  try {
    info = lstatSync(filePath);
  } catch {
    return;
  }
  if (info.isFile()) {
    output["size"] = info.size;
    output["mtime"] = Math.floor(info.mtimeMs);
  }
}

/** Regular files under a declared directory; symlinks and ignored directories are skipped. */
function listDirectoryFiles(directory: string): string[] | undefined {
  let root;
  try {
    root = lstatSync(directory);
  } catch {
    return undefined;
  }
  if (root.isSymbolicLink() || !root.isDirectory()) {
    return undefined;
  }
  const files: string[] = [];
  const walk = (current: string, depth: number): void => {
    try {
      for (const item of readdirSync(current, { withFileTypes: true })) {
        if (item.isSymbolicLink()) {
          continue;
        }
        if (item.isDirectory()) {
          if (!isIgnoredDirectory(item.name) && depth < DIRECTORY_LIST_DEPTH) {
            walk(path.join(current, item.name), depth + 1);
          }
        } else if (item.isFile()) {
          files.push(path.join(current, item.name));
        }
      }
    } catch {
      // Keep what was listed; an unreadable or vanished directory is not fatal.
    }
  };
  walk(directory, 0);
  files.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  return files;
}

function feedStdin(child: ChildProcess, text: string): void {
  const stdin = child.stdin;
  if (!stdin) {
    return;
  }
  stdin.on("error", () => undefined);
  try {
    stdin.end(text);
  } catch {
    // The process may have exited before stdin was written.
  }
}

async function waitForExit(
  child: ChildProcess,
  closed: Promise<void>,
  timeoutMs: number,
  cancellationRequested: (() => boolean) | undefined,
): Promise<"closed" | "timeout" | "cancelled"> {
  let timer: NodeJS.Timeout | undefined;
  let poll: NodeJS.Timeout | undefined;
  const cancelled = new Promise<"cancelled">((resolve) => {
    poll = setInterval(() => {
      if (cancellationRequested?.()) {
        resolve("cancelled");
      }
    }, CANCELLATION_POLL_MS);
    poll.unref?.();
  });
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([closed.then(() => "closed" as const), timeout, cancelled]);
  } finally {
    clearTimeout(timer);
    clearInterval(poll);
  }
}

export class ShellPlugin {
  readonly workingDirectory: string;
  readonly workspaceAudit: WorkspaceAudit;
  readonly allowedCommands: ReadonlySet<string>;
  readonly timeoutMs: number;
  readonly maxOutputChars: number;
  readonly processes: BackgroundProcessRegistry;
  private readonly logger: Logger;
  private readonly userInteractionHandler: UserInteractionHandler | undefined;
  private readonly backgroundAudits = new Map<string, BackgroundAudit>();

  constructor(
    workingDirectory: string,
    allowedCommands: readonly string[],
    init: ShellPluginInit = {},
  ) {
    this.timeoutMs = init.timeoutMs ?? 30_000;
    this.maxOutputChars = init.maxOutputChars ?? 1_000_000;
    if (this.timeoutMs <= 0 || this.maxOutputChars <= 0) {
      throw new RangeError("Shell timeout and output limit must be positive");
    }
    this.logger = init.logger ?? NOOP_LOGGER;
    this.userInteractionHandler = init.userInteractionHandler;
    const expanded = /^~(?:\/|$)/.test(workingDirectory)
      ? path.join(homedir(), workingDirectory.slice(1))
      : workingDirectory;
    this.workingDirectory = realpathSync(path.resolve(expanded));
    this.workspaceAudit = init.workspaceAudit ?? new WorkspaceAudit(this.workingDirectory);
    this.allowedCommands = new Set(allowedCommands);
    this.processes = init.processRegistry ?? new BackgroundProcessRegistry();
  }

  async execute(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult> {
    let child: ChildProcess | undefined;
    try {
      const args = toolCallArguments(call);
      const command = args["command"];
      if (typeof command !== "string" || !command.trim()) {
        return ToolResult.fail(call.id, "Missing 'command' argument");
      }
      let arguments_ = resolveArgv(command, args["args"]);
      const executable = arguments_[0];
      if (executable === undefined || !this.allowedCommands.has(executable)) {
        return ToolResult.fail(call.id, `Command not in whitelist: ${command}`);
      }
      arguments_ = withDefaultGrepExcludes(arguments_);
      const rawCwd = present(args["workingDirectory"])
        ? args["workingDirectory"]
        : present(args["working_directory"])
          ? args["working_directory"]
          : args["cwd"];
      const cwd = this.resolveCwd(rawCwd, context.workspace);
      const timeoutSeconds = callTimeout(args["timeout"], this.timeoutMs / 1000);
      const environment = mergeEnv(args["env"]);
      const stdin = await this.resolveStdin(context, call, args);
      if ("error" in stdin) {
        return stdin.error;
      }
      const stdinText = stdin.value;
      const background = args["background"] === true;
      const declared = this.parseDeclaredOperations(args);
      for (const operation of declared) {
        this.workspaceAudit.markSnapshot(context.sessionId, operation.path);
        this.workspaceAudit.markSnapshot(context.sessionId, operation.newPath);
      }
      const baseline = shouldScan(args, arguments_) ? this.captureBaseline(context) : undefined;
      child = this.start(arguments_, cwd, background, environment, stdinText !== null);
      const started = child;
      const closed = new Promise<void>((resolve) => started.once("close", () => resolve()));
      await new Promise<void>((resolve, reject) => {
        started.once("spawn", () => resolve());
        started.once("error", reject);
      });
      if (background) {
        if (stdinText !== null) {
          feedStdin(child, stdinText);
        }
        const entry = this.processes.add(child, {
          sessionId: context.sessionId,
          command: arguments_,
          cwd,
          runId: context.runId,
          taskId: context.taskId,
        });
        this.trackBackgroundAudit(entry, context, declared, baseline);
        const backgroundResult: Record<string, unknown> = { ...entry.describe(), started: true };
        const taskName = args["taskName"];
        if (typeof taskName === "string" && taskName.trim()) {
          backgroundResult["task_name"] = taskName.trim();
        }
        return ToolResult.ok(call.id, backgroundResult);
      }

      const output = new OutputBuffer(this.maxOutputChars, { dropOldest: false });
      const readers = Promise.all([
        readStream(child.stdout, output),
        readStream(child.stderr, output),
      ]);
      if (stdinText !== null) {
        feedStdin(child, stdinText);
      }
      const outcome = await waitForExit(
        child,
        closed,
        timeoutSeconds * 1000,
        context.cancellationRequested,
      );
      if (outcome === "cancelled") {
        terminateProcess(child, this.logger);
        await closed;
        throw new ShellCommandCancelledError();
      }
      if (outcome === "timeout") {
        terminateProcess(child, this.logger);
        await closed;
      }
      await readers;
      const result: Record<string, unknown> = {
        output: output.data,
        outputTruncated: output.truncated,
        exitCode: processReturnCode(child),
      };
      if (args["expectJson"] === true) {
        result["json"] = tryParseJson(output.data);
      }
      this.appendArtifacts(context, declared, baseline, result);
      if (outcome === "timeout") {
        result["timedOut"] = true;
        return {
          ...ToolResult.fail(call.id, `Command timed out after ${formatSeconds(timeoutSeconds)}s`),
          result,
        };
      }
      return ToolResult.ok(call.id, result);
    } catch (error) {
      if (child) {
        terminateProcess(child, this.logger);
      }
      if (error instanceof ShellCommandCancelledError) {
        throw error;
      }
      return ToolResult.fail(call.id, redact(error));
    }
  }

  private async resolveStdin(
    context: ToolExecutionContext,
    call: ToolCall,
    args: Readonly<Record<string, unknown>>,
  ): Promise<{ readonly value: string | null } | { readonly error: ToolResult }> {
    const stdinValue = args["stdin"];
    const prompt = args["stdinPrompt"];
    if (present(stdinValue) && present(prompt)) {
      return {
        error: ToolResult.fail(call.id, "Provide either 'stdin' or 'stdinPrompt', not both"),
      };
    }
    if (present(stdinValue)) {
      if (typeof stdinValue !== "string" || stdinValue.length > MAX_STDIN_CHARS) {
        return { error: ToolResult.fail(call.id, "Invalid 'stdin' argument") };
      }
      return { value: stdinValue };
    }
    if (!present(prompt)) {
      return { value: null };
    }
    if (typeof prompt !== "string" || !prompt.trim()) {
      return { error: ToolResult.fail(call.id, "Invalid 'stdinPrompt' argument") };
    }
    const handler = this.userInteractionHandler;
    if (!handler) {
      return {
        error: ToolResult.fail(
          call.id,
          "stdinPrompt requires a configured user interaction handler",
        ),
      };
    }
    let response: UserInteractionResponse;
    try {
      response = await handler.ask(
        {
          flowId: context.flowId,
          sessionId: context.sessionId,
          runId: context.runId,
          taskId: context.taskId,
          questions: [{ id: "stdin", prompt: prompt.trim() }],
          images: [],
          timeoutSeconds: STDIN_PROMPT_TIMEOUT_SECONDS,
        },
        context.signal ?? new AbortController().signal,
      );
    } catch (error) {
      return { error: ToolResult.fail(call.id, redact(error)) };
    }
    if (response.cancelled || context.cancellationRequested?.()) {
      return { error: ToolResult.fail(call.id, "stdin collection cancelled") };
    }
    const answer = response.answers["stdin"]?.[0] ?? "";
    if (answer.length > MAX_STDIN_CHARS) {
      return { error: ToolResult.fail(call.id, "Collected stdin exceeds the size limit") };
    }
    return { value: answer };
  }

  async processList(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult> {
    return ToolResult.ok(call.id, {
      processes: this.processes.list(context.sessionId).map((entry) => entry.describe()),
    });
  }

  async processOutput(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult> {
    const { entry, error } = this.find(context, call);
    if (error) {
      return error;
    }
    if (!entry) {
      return ToolResult.fail(call.id, "Unknown process");
    }
    const args = toolCallArguments(call);
    const result = entry.describe();
    result["stdout"] = entry.stdout.output(offsetOf(args["stdout_offset"]));
    result["stderr"] = entry.stderr.output(offsetOf(args["stderr_offset"]));
    this.appendBackgroundAudit(entry, result);
    return ToolResult.ok(call.id, result);
  }

  async processStop(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult> {
    const { entry, error } = this.find(context, call);
    if (error) {
      return error;
    }
    if (!entry) {
      return ToolResult.fail(call.id, "Unknown process");
    }
    entry.stop();
    const result = entry.describe();
    result["stop_requested"] = true;
    this.appendBackgroundAudit(entry, result);
    return ToolResult.ok(call.id, result);
  }

  async processCleanup(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult> {
    const args = toolCallArguments(call);
    const handle = handleOf(args);
    if (handle === undefined) {
      return ToolResult.ok(call.id, { removed: this.processes.cleanupFinished(context.sessionId) });
    }
    const { entry, error } = this.find(context, call);
    if (error) {
      return error;
    }
    if (!entry) {
      return ToolResult.fail(call.id, "Unknown process");
    }
    if (entry.returnCode === null) {
      return ToolResult.fail(call.id, `Process is still running: ${handle}`);
    }
    const removed = this.processes.remove(handle, context.sessionId);
    if (removed) {
      this.backgroundAudits.delete(handle);
    }
    return ToolResult.ok(call.id, { process_handle: handle, removed });
  }

  async taskDelete(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult> {
    const handle = handleOf(toolCallArguments(call));
    if (handle === undefined) {
      return ToolResult.fail(call.id, "task_delete requires 'process_handle' (or 'handle')");
    }
    return this.processCleanup(context, call);
  }

  async close(): Promise<void> {
    this.backgroundAudits.clear();
    await this.processes.close();
    this.workspaceAudit.clear();
  }

  closeSession(sessionId: string): void {
    // Runs may still read a process after DONE, so finishing a session keeps them.
    this.processes.stopSession(sessionId);
  }

  private captureBaseline(context: ToolExecutionContext): WorkspaceScan {
    try {
      return this.workspaceAudit.captureBaseline(context.sessionId, context.runId);
    } catch {
      return degradedScan("SCAN_IO_ERROR");
    }
  }

  private appendArtifacts(
    context: ToolExecutionContext,
    declared: readonly DeclaredOperation[],
    baseline: WorkspaceScan | undefined,
    result: Record<string, unknown>,
  ): void {
    const extraReasons: string[] = [];
    const exclusions = new Set<string>();
    const effective = this.expandDirectoryDeclarations(
      context.sessionId,
      declared,
      extraReasons,
      exclusions,
    );
    const operations: OperationMap = new Map();
    const declaredCount = mergeDeclaredOperations(effective, operations);
    if (baseline) {
      let audit: AuditResult;
      try {
        audit = this.workspaceAudit.diffAndRefresh(context.sessionId, context.runId, baseline, [
          ...exclusions,
          ...declaredPaths(declared),
        ]);
      } catch {
        audit = degradedAudit("SCAN_IO_ERROR");
      }
      const scannedChanges = mergeScanChanges(audit.changes, operations, undefined);
      appendAuditNode(result, audit, scannedChanges, declaredCount, extraReasons);
    }
    if (operations.size > 0) {
      result["file_operations"] = [...operations.values()];
    }
  }

  private trackBackgroundAudit(
    entry: ManagedProcess,
    context: ToolExecutionContext,
    declared: readonly DeclaredOperation[],
    baseline: WorkspaceScan | undefined,
  ): void {
    for (const [handle, record] of this.backgroundAudits) {
      if (!this.processes.find(handle, record.sessionId)) {
        this.backgroundAudits.delete(handle);
      }
    }
    const record: BackgroundAudit = {
      sessionId: context.sessionId,
      runId: context.runId,
      declared: [...declared],
      baseline,
      extraReasons: [],
      effective: [],
      audit: undefined,
      settled: false,
    };
    this.backgroundAudits.set(entry.handle, record);
    void entry.exited.then(() => {
      if (this.backgroundAudits.get(entry.handle) !== record) {
        return;
      }
      try {
        this.settleBackgroundAudit(record);
      } catch (error) {
        if (record.baseline) {
          record.audit = degradedAudit("SCAN_IO_ERROR");
        }
        this.logger.warn("Background workspace audit failed", { error: redact(error) });
      }
    });
  }

  /** Diffs once at process exit; later reads reuse the same expansion and diff. */
  private settleBackgroundAudit(record: BackgroundAudit): void {
    if (record.settled) {
      return;
    }
    const exclusions = new Set<string>();
    record.effective = this.expandDirectoryDeclarations(
      record.sessionId,
      record.declared,
      record.extraReasons,
      exclusions,
    );
    if (record.baseline) {
      record.audit = this.workspaceAudit.diffAndRefresh(
        record.sessionId,
        record.runId,
        record.baseline,
        [...exclusions, ...declaredPaths(record.declared)],
      );
    }
    record.settled = true;
  }

  private appendBackgroundAudit(entry: ManagedProcess, result: Record<string, unknown>): void {
    const record = this.backgroundAudits.get(entry.handle);
    if (!record) {
      return;
    }
    if (entry.returnCode !== null) {
      this.settleBackgroundAudit(record);
    }
    const operations: OperationMap = new Map();
    const declaredCount = mergeDeclaredOperations(record.effective, operations);
    if (record.audit) {
      const scannedChanges = mergeScanChanges(record.audit.changes, operations, (filePath) =>
        this.workspaceAudit.hasSnapshot(record.sessionId, filePath),
      );
      appendAuditNode(result, record.audit, scannedChanges, declaredCount, record.extraReasons);
    } else if (declaredCount > 0 || record.extraReasons.length > 0) {
      result["workspace_audit"] = {
        enabled: false,
        complete: record.extraReasons.length === 0,
        degradation_reasons: [...record.extraReasons],
        scanned_entries: 0,
        scan_changes: 0,
        declared_operations: declaredCount,
        note: AUDIT_NOTE,
      };
    }
    if (operations.size > 0) {
      result["file_operations"] = [...operations.values()];
    }
  }

  private expandDirectoryDeclarations(
    sessionId: string,
    declared: readonly DeclaredOperation[],
    extraReasons: string[],
    scanExclusions: Set<string>,
  ): DeclaredOperation[] {
    const expanded: DeclaredOperation[] = [];
    for (const operation of declared) {
      if (
        (operation.type !== "create" && operation.type !== "edit") ||
        operation.path === undefined ||
        !operation.directory
      ) {
        expanded.push(operation);
        continue;
      }
      let files = listDirectoryFiles(operation.path);
      if (files === undefined) {
        expanded.push(operation);
        continue;
      }
      // The whole directory leaves the scan channel, including files beyond the cap.
      for (const file of files) {
        scanExclusions.add(file);
      }
      if (files.length > DIRECTORY_OPS_MAX_FILES) {
        if (!extraReasons.includes("DIRECTORY_OPS_TRUNCATED")) {
          extraReasons.push("DIRECTORY_OPS_TRUNCATED");
        }
        files = files.slice(0, DIRECTORY_OPS_MAX_FILES);
      }
      for (const file of files) {
        const kind = this.workspaceAudit.hasSnapshot(sessionId, file) ? "edit" : "create";
        expanded.push({
          ...operation,
          type: kind,
          path: file,
          newPath: undefined,
          directory: false,
        });
        this.workspaceAudit.markSnapshot(sessionId, file);
      }
    }
    return expanded;
  }

  private parseDeclaredOperations(args: Readonly<Record<string, unknown>>): DeclaredOperation[] {
    const declarations = Object.hasOwn(args, "fileOperations")
      ? args["fileOperations"]
      : args["file_operations"];
    if (!Array.isArray(declarations)) {
      return [];
    }
    const result: DeclaredOperation[] = [];
    for (const declaration of declarations) {
      if (!isRecord(declaration)) {
        continue;
      }
      const kind = declaration["type"];
      const pathText = declaration["path"];
      if (
        typeof kind !== "string" ||
        !kind.trim() ||
        typeof pathText !== "string" ||
        !pathText.trim()
      ) {
        continue;
      }
      const rawNewPath = present(declaration["newPath"])
        ? declaration["newPath"]
        : declaration["new_path"];
      const resolved = this.safeDeclaredPath(pathText);
      let isDirectory = false;
      if (resolved !== undefined) {
        try {
          isDirectory = pathText.endsWith("/") || lstatSync(resolved).isDirectory();
        } catch {
          isDirectory = false;
        }
      }
      result.push({
        type: kind,
        path: resolved,
        newPath:
          typeof rawNewPath === "string" && rawNewPath.trim()
            ? this.safeDeclaredPath(rawNewPath)
            : undefined,
        artifact: asBoolean(declaration["is_artifact"], true),
        directory: isDirectory,
      });
    }
    return result;
  }

  /** Resolves a declaration without following a final symlink or leaving the sandbox. */
  private safeDeclaredPath(value: string): string | undefined {
    try {
      const root = this.workspaceAudit.root;
      const normalized = path.resolve(path.isAbsolute(value) ? value : path.join(root, value));
      if (
        !isRelativeTo(root, normalized) ||
        (lexists(normalized) && lstatSync(normalized).isSymbolicLink())
      ) {
        return undefined;
      }
      let ancestor = normalized;
      while (!lexists(ancestor)) {
        const parent = path.dirname(ancestor);
        if (parent === ancestor) {
          return undefined;
        }
        ancestor = parent;
      }
      const realAncestor = realpathSync(ancestor);
      if (!isRelativeTo(realpathSync(root), realAncestor)) {
        return undefined;
      }
      return path.resolve(realAncestor, path.relative(ancestor, normalized));
    } catch {
      return undefined;
    }
  }

  private find(
    context: ToolExecutionContext,
    call: ToolCall,
  ): { entry: ManagedProcess | undefined; error: ToolResult | undefined } {
    const handle = handleOf(toolCallArguments(call));
    const entry = this.processes.find(handle ?? "", context.sessionId);
    if (entry) {
      return { entry, error: undefined };
    }
    return {
      entry: undefined,
      error: {
        ...ToolResult.fail(call.id, `Unknown or lost process handle: ${handle ?? "<missing>"}`),
        result: { status: "lost", error: "unknown_or_lost", process_handle: handle ?? null },
      },
    };
  }

  private start(
    arguments_: readonly string[],
    cwd: string,
    background: boolean,
    env: Record<string, string> | undefined,
    withStdin: boolean,
  ): ChildProcess {
    const [executable, ...rest] = arguments_;
    if (executable === undefined) {
      throw new RangeError("Missing executable");
    }
    return spawn(executable, rest, {
      cwd,
      stdio: [withStdin ? "pipe" : "ignore", "pipe", "pipe"],
      env,
      detached: process.platform !== "win32",
    });
  }

  private resolveCwd(rawCwd: unknown, workspace: string | undefined): string {
    if (present(rawCwd) && typeof rawCwd !== "string") {
      throw new TypeError("cwd must be a string");
    }
    const root = realpathSync(workspace ?? this.workingDirectory);
    const candidate = realpathSync(path.resolve(root, (rawCwd as string | undefined) || "."));
    if (!isRelativeTo(root, candidate) || !lstatSync(candidate).isDirectory()) {
      throw new RangeError("Working directory escapes the shell sandbox");
    }
    return candidate;
  }

  static register(
    manager: PluginManager,
    root: string,
    allowedShellCommands: readonly string[] = [],
    init: ShellPluginInit = {},
  ): ShellPlugin {
    const plugin = new ShellPlugin(root, allowedShellCommands, init);
    const commandSchema = commandSchemaOf();
    for (const name of ["shell", "bash", "execute_command", "shell_exec"]) {
      manager.register(name, plugin.execute.bind(plugin), {
        definition: toolDefinition(name, COMMAND_DESCRIPTION, commandSchema, {
          required: ["command"],
        }),
      });
    }
    const outputSchema = {
      process_handle: { type: "string" },
      handle: { type: "string" },
      stdout_offset: { type: "integer" },
      stderr_offset: { type: "integer" },
    };
    const handleSchema = {
      process_handle: { type: "string" },
      handle: { type: "string" },
    };
    const entries: readonly (readonly [
      readonly string[],
      ToolHandler,
      string,
      Record<string, unknown>,
    ])[] = [
      [
        ["process_list", "task_list"],
        plugin.processList.bind(plugin),
        "List local background processes for this session",
        {},
      ],
      [
        ["process_output", "task_output"],
        plugin.processOutput.bind(plugin),
        "Read local background process output",
        outputSchema,
      ],
      [
        ["process_stop", "task_stop"],
        plugin.processStop.bind(plugin),
        "Stop a local background process",
        handleSchema,
      ],
      [
        ["process_cleanup", "task_cleanup"],
        plugin.processCleanup.bind(plugin),
        "Clean up finished local background process handles (batch when no handle)",
        handleSchema,
      ],
      [
        ["task_delete"],
        plugin.taskDelete.bind(plugin),
        "Delete one finished local background task handle; running tasks are rejected",
        handleSchema,
      ],
    ];
    for (const [names, handler, description, properties] of entries) {
      for (const name of names) {
        manager.register(name, handler, {
          definition: toolDefinition(name, description, properties),
        });
      }
    }
    manager.registerSessionFinish((sessionId) => plugin.workspaceAudit.clearSession(sessionId));
    manager.registerSessionCleanup((sessionId) => plugin.closeSession(sessionId));
    manager.registerSessionCleanup((sessionId) => plugin.workspaceAudit.clearSession(sessionId));
    manager.registerCloseable(plugin);
    return plugin;
  }
}

const COMMAND_DESCRIPTION =
  "执行白名单内的沙盒命令。命令按分词规则解析引号与转义（或用 args 逐项传入），" +
  "不经系统 shell，第一个词元必须精确命中白名单。当命令可能写出或修改文件时，" +
  "必须通过 fileOperations 声明目标文件（即使保存路径写在代码变量里也要声明），" +
  "并按需开启 scan_workspace 补报未声明的变更。" +
  '示例：{"command":"python3","scan_workspace":true,' +
  '"fileOperations":[{"type":"edit","path":"报告.xlsx"}]}；' +
  "构建或批量输出落在某个目录时声明目录路径（不存在的目录以 / 结尾）：" +
  '{"command":"npm run build","fileOperations":[{"type":"create",' +
  '"path":"dist/"}]}。' +
  "递归 grep（带 -r/-R）会自动追加 --exclude-dir，跳过与 search_files 相同的默认排除目录" +
  "（node_modules、.git、dist、build 等）；" +
  "需要搜索这些目录时显式传入 --exclude-dir 或 --no-exclude-dir。";

function commandSchemaOf(): Record<string, unknown> {
  return {
    command: { type: "string" },
    args: { type: "array", items: { type: "string" } },
    cwd: { type: "string" },
    workingDirectory: { type: "string" },
    working_directory: { type: "string" },
    background: { type: "boolean" },
    env: { type: "object", additionalProperties: { type: "string" } },
    stdin: { type: "string" },
    stdinPrompt: { type: "string" },
    timeout: { type: "number", exclusiveMinimum: 0 },
    taskName: { type: "string" },
    expectJson: { type: "boolean" },
    scan_workspace: {
      type: "boolean",
      description:
        "是否在命令执行前后对比工作区文件变更，补报未在 fileOperations 中声明的产物。" +
        "当命令可能产生未声明的文件或修改时设为 true，典型场景：执行脚本" +
        "（python/node/shell）、构建（npm run build/mvn）、代码生成器、批量数据处理。" +
        "纯查询类命令（ls/cat/grep/git status）无需开启。" +
        "已在 fileOperations 中声明的路径无需扫描即可追踪；" +
        "扫描不覆盖 dist、build、out、target、third_party、" +
        "node_modules 等目录，这些目录下的产物需通过 fileOperations 声明目录路径。" +
        "缺省时解释器与构建类命令自动开启。后台任务（background=true）下同样支持：" +
        "任务结束时自动补报",
    },
    fileOperations: {
      type: "array",
      description:
        "声明本次命令涉及的目标产物与文件操作列表（可选）。每个条目包含 " +
        "type(操作类型)、path(目标路径)、newPath(仅 rename 新路径)、" +
        "is_artifact(是否为项目产物，默认 true)。type 为 create/edit/rename 的条目" +
        "即本次命令的目标产物，无需开启 scan_workspace 即会被追踪并出现在结果的 " +
        "file_operations 中。type 为 create/edit 时可以填目录，表示追踪该目录下的产出" +
        "文件（每目录最多展开 1000 个文件）；目录尚不存在时以 / 结尾（如 dist/）。" +
        "非产物文件（如临时脚本、中间文件）应设 is_artifact 为 false，使其不出现在" +
        "变更列表中。后台任务（background=true）下同样生效，结果在任务结束后通过 " +
        "task_output 返回",
      items: {
        type: "object",
        properties: {
          type: { type: "string", enum: ["read", "create", "edit", "delete", "rename"] },
          path: { type: "string" },
          newPath: { type: "string" },
          is_artifact: { type: "boolean" },
        },
        required: ["type", "path"],
      },
    },
  };
}

function lexists(target: string): boolean {
  try {
    lstatSync(target);
    return true;
  } catch {
    return false;
  }
}
