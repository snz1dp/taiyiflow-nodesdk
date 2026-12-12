import { ProtocolError } from "../errors.js";
import { isRecord } from "./wire.js";

export interface LicenseSummary {
  readonly startTime: Date | undefined;
  readonly endTime: Date | undefined;
  readonly userLimit: number;
  readonly userCount: number;
  readonly terminalLimit: number;
  readonly expired: boolean;
  readonly licensed: boolean;
}

function licenseTime(value: unknown): Date | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : new Date(time);
}

function licenseInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) ? value : fallback;
}

export class ServiceConfig {
  private readonly config: Readonly<Record<string, unknown>>;

  constructor(raw: unknown) {
    if (!isRecord(raw)) {
      throw new ProtocolError("/api/v1/config must return a JSON object");
    }
    this.config = { ...raw };
  }

  get raw(): Record<string, unknown> {
    return structuredClone(this.config) as Record<string, unknown>;
  }

  get streamProtocol(): string | undefined {
    return this.text("stream_protocol");
  }

  defaultFlowId(): string {
    return this.requiredText("default_flow_id");
  }

  documentFlowId(): string {
    return this.requiredText("doc_unstructured_flow_id");
  }

  imageFlowId(): string {
    return this.requiredText("image_flow_id");
  }

  audioFlowId(): string {
    return this.requiredText("audio_flow_id");
  }

  videoFlowId(): string {
    return this.requiredText("video_flow_id");
  }

  get documentExtensions(): readonly string[] {
    const values = this.config["doc_exts"];
    if (!Array.isArray(values)) {
      return [];
    }
    const extensions = new Set<string>();
    for (const value of values) {
      if (typeof value !== "string") {
        continue;
      }
      const extension = value.trim().toLowerCase().replace(/^\./, "");
      if (extension) {
        extensions.add(extension);
      }
    }
    return [...extensions];
  }

  get maxFileSizeUpload(): number | undefined {
    return this.positiveInt("max_file_size_upload");
  }

  get maxFileSizeBytes(): number | undefined {
    const megabytes = this.maxFileSizeUpload;
    return megabytes === undefined ? undefined : megabytes * 1024 * 1024;
  }

  get onceMaxFileCount(): number | undefined {
    return this.positiveInt("once_max_file_count");
  }

  /** Server subtask parallelism quota; undefined when absent, 0 disables run_subtask. */
  get maxParallelismSubtask(): number | undefined {
    const value = this.nonNegativeInt("max_parallelism_subtask");
    return value === undefined ? undefined : Math.min(value, 32);
  }

  /** 0 blocks new chats; negative values pass through (the guard treats them as unlimited). */
  get clientMaxSessionConcurrency(): number {
    const value = this.config["client_max_session_concurrency"];
    return typeof value === "number" && Number.isInteger(value) ? value : 3;
  }

  get agentAutoLoopMaxRounds(): number | undefined {
    return this.nonNegativeInt("agent_auto_loop_max_rounds");
  }

  /** Server-authoritative input budget; accessor only, never sent back to the platform. */
  get maxInputTokens(): number | undefined {
    const value = this.nonNegativeInt("max_input_tokens");
    return value !== undefined && value > 0 ? value : undefined;
  }

  get ontology(): boolean {
    return this.config["ontology"] === true;
  }

  /** `feature_flags.support_suspend`; anything but an explicit true reads as false. */
  get supportSuspend(): boolean {
    const flags = this.config["feature_flags"];
    return isRecord(flags) && flags["support_suspend"] === true;
  }

  get ssoLoginUrl(): string | undefined {
    const value = this.text("xeai_sso_login_url")?.trim();
    return value || undefined;
  }

  get license(): LicenseSummary | undefined {
    const value = this.config["license"];
    if (!isRecord(value)) {
      return undefined;
    }
    return {
      startTime: licenseTime(value["start_time"]),
      endTime: licenseTime(value["end_time"]),
      userLimit: licenseInt(value["user_limit"], -1),
      userCount: licenseInt(value["user_count"], 0),
      terminalLimit: licenseInt(value["terminal_limit"], -1),
      expired: value["expired"] === true,
      licensed: value["licensed"] !== false,
    };
  }

  private nonNegativeInt(name: string): number | undefined {
    const value = this.config[name];
    return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
  }

  private positiveInt(name: string): number | undefined {
    const value = this.config[name];
    if (value === undefined || value === null) {
      return undefined;
    }
    if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
      throw new ProtocolError(`Server configuration field must be positive: ${name}`);
    }
    return value;
  }

  private requiredText(name: string): string {
    const value = this.text(name)?.trim();
    if (!value) {
      throw new ProtocolError(`Server configuration is missing required field: ${name}`);
    }
    return value;
  }

  private text(name: string): string | undefined {
    const value = this.config[name];
    return typeof value === "string" ? value : undefined;
  }
}
