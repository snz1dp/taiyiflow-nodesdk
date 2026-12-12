import { lstat, readFile } from "node:fs/promises";
import { ProtocolError } from "../errors.js";
import { FlowMetadata } from "../models/flow-metadata.js";
import { ServiceConfig } from "../models/service-config.js";
import { isRecord } from "../models/wire.js";
import { type JsonMapping, jsonObject } from "./json.js";
import { pathSegment, type RestClient, type RequestOptions } from "./rest.js";

export interface SessionListInit extends RequestOptions {
  readonly offset?: number;
  readonly limit?: number;
  /** Extra query filters; unset values are dropped. */
  readonly filters?: Readonly<Record<string, unknown>>;
}

/** Session-level REST operations: identity, listing, messages and removal. */
export class SessionClient {
  constructor(private readonly rest: RestClient) {}

  async createSessionId(): Promise<string> {
    const response = jsonObject(await this.rest.get("/api/v1/session_id"), "Create session ID");
    const sessionId = response["session_id"];
    if (typeof sessionId !== "string" || !sessionId.trim()) {
      throw new ProtocolError("Create session ID response is missing session_id");
    }
    return sessionId;
  }

  list(flowId: string, init: SessionListInit = {}): Promise<unknown> {
    const { offset = 0, limit = 100, filters = {}, ...options } = init;
    return this.rest.get(flowSessionsPath(flowId), {
      ...options,
      params: { ...filters, offset, limit },
    });
  }

  /** Raw session status; recovery reads `run_status`, `executing` and `executing_run_id` from it. */
  get(flowId: string, sessionId: string, options: RequestOptions = {}): Promise<unknown> {
    return this.rest.get(sessionPath(flowId, sessionId), options);
  }

  rename(
    flowId: string,
    sessionId: string,
    sessionName: string,
    options: RequestOptions = {},
  ): Promise<unknown> {
    return this.rest.post(sessionPath(flowId, sessionId), { session_name: sessionName }, options);
  }

  async delete(flowId: string, sessionId: string, options: RequestOptions = {}): Promise<void> {
    await this.rest.delete(sessionPath(flowId, sessionId), options);
  }

  async deleteAll(
    flowId: string,
    sessionIds: readonly string[],
    options: RequestOptions = {},
  ): Promise<void> {
    for (const sessionId of sessionIds) {
      await this.delete(flowId, sessionId, options);
    }
  }

  messages(
    flowId: string,
    sessionId: string,
    init: { filters?: Readonly<Record<string, unknown>> } & RequestOptions = {},
  ): Promise<unknown> {
    const { filters, ...options } = init;
    return this.rest.get(`${sessionPath(flowId, sessionId)}/messages`, {
      ...options,
      params: filters,
    });
  }

  async deleteMessages(
    flowId: string,
    sessionId: string,
    messageIds: readonly string[],
    options: RequestOptions = {},
  ): Promise<void> {
    await this.rest.request("DELETE", `${sessionPath(flowId, sessionId)}/messages`, {
      ...options,
      params: { message_ids: messageIds.join(",") },
    });
  }
}

function flowSessionsPath(flowId: string): string {
  return `/api/v1/agents/flows/${pathSegment(flowId)}/sessions`;
}

function sessionPath(flowId: string, sessionId: string): string {
  return `${flowSessionsPath(flowId)}/${pathSegment(sessionId)}`;
}

/** Models the platform exposes for a flow. */
export class ModelsClient {
  constructor(private readonly rest: RestClient) {}

  list(flowId: string, init: { clientType?: string } & RequestOptions = {}): Promise<unknown> {
    const { clientType, ...options } = init;
    return this.rest.get(`/api/v1/agents/flows/${pathSegment(flowId)}/models`, {
      ...options,
      params: { client_type: clientType },
    });
  }
}

export interface SessionGroupListInit extends RequestOptions {
  readonly clientId?: string;
  readonly keyword?: string;
  readonly orderBy?: string;
  readonly offset?: number;
  readonly limit?: number;
}

export class SessionGroupClient {
  private static readonly BASE = "/api/v1/agents/session-groups";

  constructor(private readonly rest: RestClient) {}

  list(flowId: string, init: SessionGroupListInit = {}): Promise<unknown> {
    const { clientId, keyword, orderBy, offset = 0, limit = 100, ...options } = init;
    return this.rest.get(SessionGroupClient.BASE, {
      ...options,
      params: { flow_id: flowId, client_id: clientId, keyword, order_by: orderBy, offset, limit },
    });
  }

  create(group: JsonMapping, options: RequestOptions = {}): Promise<unknown> {
    return this.rest.post(SessionGroupClient.BASE, group, options);
  }

  get(groupId: string, options: RequestOptions = {}): Promise<unknown> {
    return this.rest.get(this.path(groupId), options);
  }

  update(groupId: string, group: JsonMapping, options: RequestOptions = {}): Promise<unknown> {
    return this.rest.post(`${this.path(groupId)}/update`, group, options);
  }

  async delete(groupId: string, options: RequestOptions = {}): Promise<void> {
    await this.rest.delete(this.path(groupId), options);
  }

  moveSessions(
    sessionIds: readonly string[],
    groupId: string | undefined,
    options: RequestOptions = {},
  ): Promise<unknown> {
    return this.rest.post(
      `${SessionGroupClient.BASE}/sessions`,
      { session_ids: sessionIds, group_id: groupId },
      options,
    );
  }

  private path(groupId: string): string {
    return `${SessionGroupClient.BASE}/${pathSegment(groupId)}`;
  }
}

export class SkillClient {
  private static readonly BASE = "/api/v1/agents/skills";

  constructor(private readonly rest: RestClient) {}

  list(
    init: { context?: Readonly<Record<string, unknown>> } & RequestOptions = {},
  ): Promise<unknown> {
    const { context, ...options } = init;
    return this.rest.get(SkillClient.BASE, { ...options, params: context });
  }

  getContent(
    skillId: string,
    init: { context?: Readonly<Record<string, unknown>> } & RequestOptions = {},
  ): Promise<unknown> {
    const { context, ...options } = init;
    return this.rest.get(`${SkillClient.BASE}/${pathSegment(skillId)}`, {
      ...options,
      params: context,
    });
  }

  upload(skill: JsonMapping, options: RequestOptions = {}): Promise<unknown> {
    return this.rest.post(`${SkillClient.BASE}/upload`, skill, options);
  }

  /** Uploads a skill package as a zip archive. */
  uploadArchive(
    init: {
      readonly name: string;
      readonly displayName: string;
      readonly filename: string;
      readonly zipContent: Uint8Array;
      readonly summary?: string;
      readonly version?: string;
    } & RequestOptions,
  ): Promise<unknown> {
    const { name, displayName, filename, zipContent, summary, version, ...options } = init;
    const fields: Record<string, string> = { name, display_name: displayName };
    if (summary) {
      fields["summary"] = summary;
    }
    if (version) {
      fields["version"] = version;
    }
    return this.rest.postMultipart(
      `${SkillClient.BASE}/upload`,
      {
        fields,
        fieldName: "package_file",
        filename,
        content: zipContent,
        contentType: "application/zip",
      },
      options,
    );
  }

  async delete(skillId: string, options: RequestOptions = {}): Promise<void> {
    await this.rest.delete(`${SkillClient.BASE}/${pathSegment(skillId)}`, options);
  }

  reportInstallation(installation: JsonMapping, options: RequestOptions = {}): Promise<unknown> {
    return this.rest.post(`${SkillClient.BASE}/installations`, installation, options);
  }

  installations(
    init: { filters?: Readonly<Record<string, unknown>> } & RequestOptions = {},
  ): Promise<unknown> {
    const { filters, ...options } = init;
    return this.rest.get(`${SkillClient.BASE}/installations`, { ...options, params: filters });
  }

  uninstall(recordId: string, options: RequestOptions = {}): Promise<unknown> {
    return this.rest.post(
      `${SkillClient.BASE}/installations/${pathSegment(recordId)}/uninstall`,
      undefined,
      options,
    );
  }
}

export class MemoryClient {
  private static readonly BASE = "/api/v1/agents/memories";

  constructor(private readonly rest: RestClient) {}

  list(
    init: { filters?: Readonly<Record<string, unknown>> } & RequestOptions = {},
  ): Promise<unknown> {
    const { filters, ...options } = init;
    return this.rest.get(MemoryClient.BASE, { ...options, params: filters });
  }

  create(memory: JsonMapping, options: RequestOptions = {}): Promise<unknown> {
    return this.rest.post(MemoryClient.BASE, memory, options);
  }

  get(memoryId: string, options: RequestOptions = {}): Promise<unknown> {
    return this.rest.get(`${MemoryClient.BASE}/${pathSegment(memoryId)}`, options);
  }

  forget(memoryId: string, options: RequestOptions = {}): Promise<unknown> {
    return this.rest.post(
      `${MemoryClient.BASE}/${pathSegment(memoryId)}/forget`,
      undefined,
      options,
    );
  }

  restore(memoryId: string, options: RequestOptions = {}): Promise<unknown> {
    return this.rest.post(
      `${MemoryClient.BASE}/${pathSegment(memoryId)}/restore`,
      undefined,
      options,
    );
  }
}

export class ConfigClient {
  constructor(private readonly rest: RestClient) {}

  async get(options: RequestOptions = {}): Promise<Record<string, unknown>> {
    return jsonObject(await this.rest.get("/api/v1/config", options), "Get config");
  }

  async getServiceConfig(options: RequestOptions = {}): Promise<ServiceConfig> {
    return new ServiceConfig(await this.get(options));
  }
}

export class FlowMetadataClient {
  constructor(private readonly rest: RestClient) {}

  async get(flowIdOrName: string, options: RequestOptions = {}): Promise<FlowMetadata> {
    const response = await this.rest.get(
      `/api/v1/run/${pathSegment(flowIdOrName)}/metadata`,
      options,
    );
    if (!isRecord(response)) {
      throw new ProtocolError("Get flow metadata response must be an object");
    }
    return FlowMetadata.fromWire(response);
  }
}

export interface UploadedFile {
  readonly flowId: string;
  readonly filePath: string;
}

export interface FileUploadInit extends RequestOptions {
  readonly remotePath?: string;
  readonly limits?: UploadLimits;
  readonly allowedExtensions?: readonly string[];
}

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  avi: "video/x-msvideo",
  csv: "text/csv",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  gif: "image/gif",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  json: "application/json",
  m4a: "audio/mp4",
  md: "text/markdown",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  mp4: "video/mp4",
  ogg: "audio/ogg",
  pdf: "application/pdf",
  png: "image/png",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  svg: "image/svg+xml",
  tif: "image/tiff",
  tiff: "image/tiff",
  txt: "text/plain",
  wav: "audio/wav",
  webm: "video/webm",
  webp: "image/webp",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xml: "application/xml",
  yaml: "application/yaml",
  yml: "application/yaml",
  zip: "application/zip",
};

function guessContentType(filename: string): string {
  const extension = filename.split(".").pop()?.toLowerCase() ?? "";
  return CONTENT_TYPES[extension] ?? "application/octet-stream";
}

/** Uploads and downloads conversation files; every file is validated before it is sent. */
export class FileClient {
  constructor(private readonly rest: RestClient) {}

  async upload(
    flowId: string,
    sessionId: string,
    file: string,
    init: FileUploadInit = {},
  ): Promise<UploadedFile> {
    const { remotePath, limits, allowedExtensions, ...options } = init;
    await validateUpload(file, limits, allowedExtensions);
    // Backend declares session_id as a query parameter, not a form field.
    const fields: Record<string, string> = {};
    if (remotePath?.trim()) {
      fields["file_path"] = remotePath;
    }
    const filename = basename(file);
    const response = jsonObject(
      await this.rest.postMultipart(
        `/api/v1/agents/upload/${pathSegment(flowId)}?session_id=${pathSegment(sessionId)}`,
        {
          fields,
          fieldName: "file",
          filename,
          content: new Uint8Array(await readFile(file)),
          contentType: guessContentType(filename),
        },
        options,
      ),
      "Upload file",
    );
    // The backend serializes camelCase flowId; snake_case is accepted for forward compatibility.
    const uploadedFlowId = response["flow_id"] ?? response["flowId"];
    const filePath = response["file_path"];
    if (typeof uploadedFlowId !== "string" || typeof filePath !== "string") {
      throw new ProtocolError("Upload file response is missing flow_id or file_path");
    }
    return { flowId: uploadedFlowId, filePath };
  }

  /** Validates the whole batch first: one invalid file fails it before any upload starts. */
  async uploadMany(
    flowId: string,
    sessionId: string,
    files: readonly string[],
    init: {
      readonly limits?: UploadLimits;
      readonly allowedExtensions?: readonly string[];
    } & RequestOptions = {},
  ): Promise<UploadedFile[]> {
    await validateFiles(files, init.limits, init.allowedExtensions);
    const uploaded: UploadedFile[] = [];
    for (const file of files) {
      uploaded.push(
        await this.upload(flowId, sessionId, file, {
          limits: init.limits,
          allowedExtensions: init.allowedExtensions,
          signal: init.signal,
          timeoutMs: init.timeoutMs,
          headers: init.headers,
        }),
      );
    }
    return uploaded;
  }

  download(
    flowId: string,
    sessionId: string,
    filePath: string,
    options: RequestOptions = {},
  ): Promise<Uint8Array> {
    const encodedPath = filePath.split("/").map(pathSegment).join("/");
    return this.rest.getBytes(
      `/api/v1/agents/download/${pathSegment(flowId)}/${pathSegment(sessionId)}/${encodedPath}`,
      options,
    );
  }
}

/** The upload limits of a `ServiceConfig`, in MiB-free form. */
export type UploadLimits = Pick<ServiceConfig, "maxFileSizeBytes" | "onceMaxFileCount">;

export async function validateFiles(
  files: readonly string[],
  limits?: UploadLimits,
  allowedExtensions?: readonly string[],
): Promise<void> {
  if (files.length === 0) {
    throw new RangeError("At least one upload file is required");
  }
  if (limits?.onceMaxFileCount !== undefined && files.length > limits.onceMaxFileCount) {
    throw new RangeError("Upload file count exceeds once_max_file_count");
  }
  for (const file of files) {
    await validateUpload(file, limits, allowedExtensions);
  }
}

async function validateUpload(
  file: string,
  limits?: UploadLimits,
  allowedExtensions?: readonly string[],
): Promise<void> {
  let details: Awaited<ReturnType<typeof lstat>>;
  const name = basename(file);
  try {
    details = await lstat(file);
  } catch {
    throw new RangeError(`Upload must be a regular, non-symbolic-link file: ${name}`);
  }
  // lstat does not follow the link, so a symbolic link is never a regular file here.
  if (!details.isFile()) {
    throw new RangeError(`Upload must be a regular, non-symbolic-link file: ${name}`);
  }
  if (details.size === 0) {
    throw new RangeError(`Upload file must not be empty: ${name}`);
  }
  if (limits?.maxFileSizeBytes !== undefined && details.size > limits.maxFileSizeBytes) {
    throw new RangeError(`Upload file exceeds max_file_size_upload: ${name}`);
  }
  if (allowedExtensions !== undefined) {
    const normalized = new Set(
      allowedExtensions.map((item) => item.trim().toLowerCase().replace(/^\./, "")),
    );
    const lastDot = name.lastIndexOf(".");
    const extension = lastDot > 0 ? name.slice(lastDot + 1).toLowerCase() : "";
    if (!normalized.has(extension)) {
      throw new RangeError(`Upload file extension is not allowed: ${name}`);
    }
  }
}

function basename(file: string): string {
  const parts = file.split(/[\\/]/);
  return parts[parts.length - 1] || file;
}
