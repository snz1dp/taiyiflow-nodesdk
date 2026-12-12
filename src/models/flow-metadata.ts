import { ProtocolError } from "../errors.js";
import { isRecord } from "./wire.js";

const KNOWN_FIELDS: ReadonlySet<string> = new Set([
  "id",
  "owner_appid",
  "name",
  "description",
  "enabled",
  "is_chat",
  "max_input_tokens",
  "welcome_message",
  "favicon",
  "logo",
  "avatar",
  "ai_name",
  "features",
  "questions",
  "knowledges",
  "sub_head",
  "custom_fields",
  "shadow_flows",
]);

export class FlowMetadata {
  readonly id: string | undefined;
  readonly ownerAppId: string | undefined;
  readonly name: string | undefined;
  readonly description: string | undefined;
  readonly enabled: boolean | undefined;
  readonly isChat: boolean | undefined;
  readonly maxInputTokens: number | undefined;
  readonly welcomeMessage: string | undefined;
  readonly favicon: string | undefined;
  readonly logo: string | undefined;
  readonly avatar: string | undefined;
  readonly aiName: string | undefined;
  readonly features: readonly string[];
  readonly questions: readonly string[];
  readonly knowledges: Readonly<Record<string, unknown>>[];
  readonly subHead: string | undefined;
  readonly customFields: unknown;
  readonly shadowFlows: readonly unknown[];
  /** Response fields outside the known set, kept for forward compatibility. */
  readonly additionalProperties: Readonly<Record<string, unknown>>;

  private constructor(private readonly source: Readonly<Record<string, unknown>>) {
    const raw = source;
    const text = (name: string): string | undefined => {
      const value = raw[name];
      return value === undefined || value === null ? undefined : String(value);
    };
    const bool = (name: string): boolean | undefined =>
      typeof raw[name] === "boolean" ? (raw[name] as boolean) : undefined;
    const strings = (name: string): string[] => {
      const value = raw[name];
      return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
    };
    const knowledges = raw["knowledges"];
    const shadowFlows = raw["shadow_flows"];
    this.id = text("id");
    this.ownerAppId = text("owner_appid");
    this.name = text("name");
    this.description = text("description");
    this.enabled = bool("enabled");
    this.isChat = bool("is_chat");
    const maxInputTokens = raw["max_input_tokens"];
    this.maxInputTokens =
      typeof maxInputTokens === "number" && Number.isInteger(maxInputTokens)
        ? maxInputTokens
        : undefined;
    this.welcomeMessage = text("welcome_message");
    this.favicon = text("favicon");
    this.logo = text("logo");
    this.avatar = text("avatar");
    this.aiName = text("ai_name");
    this.features = strings("features");
    this.questions = strings("questions");
    this.knowledges = Array.isArray(knowledges)
      ? knowledges.filter((item): item is Record<string, unknown> => isRecord(item))
      : [];
    this.subHead = text("sub_head");
    this.customFields = structuredClone(raw["custom_fields"]);
    this.shadowFlows = Array.isArray(shadowFlows) ? structuredClone(shadowFlows) : [];
    this.additionalProperties = Object.fromEntries(
      Object.entries(raw)
        .filter(([key]) => !KNOWN_FIELDS.has(key))
        .map(([key, value]) => [key, structuredClone(value)]),
    );
  }

  static fromWire(value: unknown): FlowMetadata {
    if (!isRecord(value)) {
      throw new ProtocolError("Flow metadata must be a JSON object");
    }
    return new FlowMetadata(structuredClone(value));
  }

  get raw(): Record<string, unknown> {
    return structuredClone(this.source) as Record<string, unknown>;
  }

  supports(feature: string): boolean {
    return feature !== "" && this.features.includes(feature);
  }
}
