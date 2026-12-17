import type { Logger } from "../logger.js";
import { NOOP_LOGGER } from "../logger.js";
import { type ToolCall, ToolResult } from "../models/tool.js";
import { isRecord } from "../models/wire.js";
import { redact } from "../errors.js";
import type { UploadedFile } from "../transport/capabilities.js";
import type { ToolExecutionContext } from "./manager.js";
import type { ToolExecutionHook } from "../hooks.js";
import { PluginManager, toolDefinition } from "./manager.js";
import { realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, resolve, sep } from "node:path";

export const MAX_DELIVERED_FILES = 10;
export const DELIVER_FILE_TOOL = "deliver_file";
export const DELIVER_FILE_DESCRIPTION =
  "Deliver workspace files to the user who dispatched the task. Call it whenever the " +
  "user asks for a file to be sent to them; each file is uploaded immediately.";
export const DELIVER_PROMPT_HINT = "需要交给用户的文件，请调用 deliver_file 工具发送给用户。";

export type FileUploader = (
  flowId: string,
  sessionId: string,
  path: string,
) => Promise<UploadedFile>;

interface DeliveredFile {
  readonly path: string;
  size: number;
  remotePath: string;
}

interface TaskFiles {
  readonly sessionId: string;
  readonly flowId: string;
  readonly workspace: string;
  readonly files: Map<string, DeliveredFile>;
}

export interface FileEntry {
  readonly [key: string]: string | number;
}

/**
 * Collects files produced by a dispatched task and uploads them to its session.
 * Tool results that report a written file and explicit `deliver_file` calls feed
 * the same per-session ledger, which dedupes by local path.
 */
export class FileDelivery implements ToolExecutionHook {
  private readonly tasks = new Map<string, TaskFiles>();

  constructor(
    private readonly upload: FileUploader,
    private readonly logger: Logger = NOOP_LOGGER,
  ) {}

  begin(sessionId: string, flowId: string, workspace: string): void {
    if (sessionId) {
      this.tasks.set(sessionId, { sessionId, flowId, workspace, files: new Map() });
    }
  }

  discard(sessionId: string): void {
    this.tasks.delete(sessionId);
  }

  async after(sessionId: string, toolCall: ToolCall, result: ToolResult): Promise<ToolResult> {
    if (result.success !== true || !isRecord(result.result)) {
      return result;
    }
    const task = this.tasks.get(sessionId);
    if (task) {
      this.collect(task, toolCall.name, result.result);
    }
    return result;
  }

  private collect(
    task: TaskFiles,
    toolName: string,
    data: Readonly<Record<string, unknown>>,
  ): void {
    const name = toolName.startsWith("c_local_") ? toolName.slice("c_local_".length) : toolName;
    if (name === "write_file" && data["written"] === true) {
      this.record(task, data["path"]);
    } else if (name === "file_edit" && data["status"] === "applied" && data["changed"] === true) {
      this.record(task, data["path"]);
    } else if (name.endsWith("screenshot")) {
      this.record(task, data["path"]);
    }
    const uploaded = data["uploaded_files"];
    if (Array.isArray(uploaded)) {
      for (const item of uploaded) {
        if (!isRecord(item)) {
          continue;
        }
        const record = this.record(task, item["local_path"]);
        const remotePath = item["remote_path"];
        if (record && typeof remotePath === "string" && remotePath.trim() !== "") {
          record.remotePath = remotePath;
        }
      }
    }
  }

  private record(task: TaskFiles, rawPath: unknown): DeliveredFile | undefined {
    if (typeof rawPath !== "string" || rawPath.trim() === "") {
      return undefined;
    }
    const candidate = rawPath.trim();
    const workspace = realpathSync(resolve(task.workspace));
    let path: string;
    try {
      path = realpathSync(isAbsolute(candidate) ? candidate : join(task.workspace, candidate));
    } catch {
      return undefined;
    }
    if (path !== workspace && !path.startsWith(workspace + sep)) {
      return undefined;
    }
    const existing = task.files.get(path);
    if (existing) {
      return existing;
    }
    let size: number;
    try {
      size = statSize(path);
    } catch {
      return undefined;
    }
    if (size < 0) {
      return undefined;
    }
    if (task.files.size >= MAX_DELIVERED_FILES) {
      this.logger.info(
        `Task file delivery cap (${MAX_DELIVERED_FILES}) reached; ${path} is not delivered`,
      );
      return undefined;
    }
    const created: DeliveredFile = { path, size, remotePath: "" };
    task.files.set(path, created);
    return created;
  }

  register(manager: PluginManager): void {
    manager.register(DELIVER_FILE_TOOL, (context, call) => this.deliver(context, call), {
      definition: toolDefinition(
        DELIVER_FILE_TOOL,
        DELIVER_FILE_DESCRIPTION,
        {
          paths: {
            type: "array",
            items: { type: "string" },
            description: "Workspace file paths (relative or absolute) to deliver",
          },
        },
        { required: ["paths"] },
      ),
    });
  }

  async deliver(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult> {
    const raw = isRecord(call.arguments) ? call.arguments["paths"] : undefined;
    const paths = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
    if (
      paths.length === 0 ||
      !paths.every((item) => typeof item === "string" && item.trim() !== "")
    ) {
      return ToolResult.fail(call.id, "Missing or invalid 'paths' argument");
    }
    let task = this.tasks.get(context.sessionId);
    if (!task) {
      if (!context.workspace) {
        return ToolResult.fail(call.id, "deliver_file requires a session workspace");
      }
      task = {
        sessionId: context.sessionId,
        flowId: context.flowId ?? "",
        workspace: context.workspace,
        files: new Map(),
      };
    }
    const delivered: FileEntry[] = [];
    const failures: { path: string; error: string }[] = [];
    for (const rawPath of paths) {
      const path = String(rawPath);
      const record = this.record(task, path);
      if (!record) {
        failures.push({ path, error: "File is missing or the delivery limit is reached" });
        continue;
      }
      try {
        delivered.push(fileEntry(record, await this.ensureUploaded(task, record)));
      } catch (error) {
        this.logger.warn(`deliver_file upload failed for ${basename(record.path)}`, {
          error: redact(error),
        });
        failures.push({ path, error: redact(error) });
      }
    }
    const result: Record<string, unknown> = { delivered };
    if (failures.length > 0) {
      result["failed"] = failures;
    }
    return ToolResult.ok(call.id, result);
  }

  private async ensureUploaded(task: TaskFiles, record: DeliveredFile): Promise<string> {
    if (record.remotePath) {
      return record.remotePath;
    }
    const uploaded = await this.upload(task.flowId, task.sessionId, record.path);
    record.remotePath = uploaded.filePath;
    record.size = statSize(record.path);
    return record.remotePath;
  }

  /** Uploads the files collected so far; a failure drops the file, never the task. */
  async flush(sessionId: string): Promise<FileEntry[]> {
    const task = this.tasks.get(sessionId);
    if (!task) {
      return [];
    }
    this.tasks.delete(sessionId);
    const files: FileEntry[] = [];
    for (const record of task.files.values()) {
      try {
        files.push(fileEntry(record, await this.ensureUploaded(task, record)));
      } catch (error) {
        this.logger.warn(`Task output upload failed for ${basename(record.path)}`, {
          error: redact(error),
        });
      }
    }
    return files;
  }
}

function statSize(path: string): number {
  const stats = statSync(path);
  return stats.isFile() ? stats.size : -1;
}

function fileEntry(record: DeliveredFile, remotePath: string): FileEntry {
  return { file_path: remotePath, name: basename(record.path), size: record.size };
}
