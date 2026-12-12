import { parse as parseYaml } from "yaml";
import {
  DEFAULT_SKILL_LIMITS,
  type ClientSkillFile,
  SkillDefinition,
  type JsonValue,
  type SkillLimits,
  type SkillSource,
} from "./models.js";

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const WINDOWS_ABSOLUTE = /^[A-Za-z]:/;

export class SkillDocumentParser {
  parse(
    markdown: string,
    init: {
      readonly skillFile?: string;
      readonly skillDir?: string;
      readonly source: SkillSource;
      readonly relativeDir?: string;
      readonly limits?: SkillLimits;
    },
  ): SkillDefinition {
    const limits = init.limits ?? DEFAULT_SKILL_LIMITS;
    const match = FRONTMATTER.exec(markdown);
    if (!match) {
      throw new RangeError("SKILL.md requires valid YAML frontmatter");
    }
    let frontmatter: unknown;
    try {
      frontmatter = parseYaml(match[1] ?? "", { logLevel: "silent" });
    } catch (error) {
      throw new RangeError("Unable to parse SKILL.md frontmatter", { cause: error });
    }
    validateYaml(frontmatter);
    if (!isRecord(frontmatter)) {
      throw new RangeError("SKILL.md frontmatter must be an object");
    }
    const name = text(frontmatter, "name");
    if (!name || !name.trim() || name.length > 200) {
      throw new RangeError("SKILL.md frontmatter requires name");
    }
    const body = markdown.slice(match[0].length);
    if (!body.trim()) {
      throw new RangeError("Skill body is empty");
    }
    if (body.length > limits.maxBodyChars) {
      throw new RangeError("Skill body is too large");
    }
    return new SkillDefinition({
      name,
      slug: text(frontmatter, "slug"),
      description: limited(text(frontmatter, "description"), 4000),
      homepage: text(frontmatter, "homepage"),
      category: text(frontmatter, "category"),
      prerequisites: strings(frontmatter["prerequisites"], "prerequisites"),
      files: files(frontmatter["files"], limits.maxFilesPerSkill),
      metadata: jsonValue(frontmatter["metadata"]) ?? null,
      body,
      skillFile: init.skillFile,
      skillDir: init.skillDir,
      source: init.source,
      relativeDir: init.relativeDir,
      enabled: frontmatter["enabled"] === undefined ? true : boolean(frontmatter["enabled"]),
      version: text(frontmatter, "version"),
    });
  }
}

export function safeSkillRelativePath(value: string): string {
  if (
    !value ||
    !value.trim() ||
    value.includes("\0") ||
    value.startsWith("/") ||
    value.startsWith("\\") ||
    WINDOWS_ABSOLUTE.test(value) ||
    value.length > 500
  ) {
    throw new RangeError("Invalid skill file path");
  }
  const parts = value
    .replace(/\\/g, "/")
    .split("/")
    .filter((part) => part && part !== ".");
  if (parts.length > 8 || parts.includes("..")) {
    throw new RangeError("Invalid skill file path");
  }
  if (parts.some((part) => part.startsWith("."))) {
    throw new RangeError("Invalid skill file path");
  }
  return parts.join("/");
}

function files(value: unknown, maximum: number): ClientSkillFile[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value) || value.length > maximum) {
    throw new RangeError("Invalid skill files");
  }
  const result: ClientSkillFile[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      result.push({ path: safeSkillRelativePath(item) });
    } else if (isRecord(item)) {
      const path = "path" in item ? item["path"] : (item["source"] ?? "");
      const source = item["source"];
      const description = item["description"];
      if (
        typeof path !== "string" ||
        (source !== undefined && source !== null && typeof source !== "string")
      ) {
        throw new RangeError("Invalid skill file declaration");
      }
      if (description !== undefined && description !== null && typeof description !== "string") {
        throw new RangeError("Invalid skill file declaration");
      }
      result.push({
        path: safeSkillRelativePath(path),
        source: typeof source === "string" ? source : undefined,
        description: limited(typeof description === "string" ? description : undefined, 1000),
      });
    } else {
      throw new RangeError("Invalid skill file declaration");
    }
  }
  return result;
}

function strings(value: unknown, field: string): string[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value) || value.length > 32) {
    throw new RangeError(`Invalid ${field}`);
  }
  if (value.some((item) => typeof item !== "string" || item.length > 1000)) {
    throw new RangeError(`Invalid ${field}`);
  }
  return value as string[];
}

function validateYaml(value: unknown, depth = 0, count: { value: number } = { value: 0 }): void {
  count.value += 1;
  if (count.value > 1000 || depth > 16) {
    throw new RangeError("YAML structure is too complex");
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value) && !isRecord(value)) {
    throw new RangeError("YAML contains unsupported values");
  }
  if (isRecord(value)) {
    for (const item of Object.values(value)) {
      validateYaml(item, depth + 1, count);
    }
  } else if (Array.isArray(value)) {
    for (const item of value) {
      validateYaml(item, depth + 1, count);
    }
  } else if (
    value !== null &&
    value !== undefined &&
    typeof value !== "string" &&
    typeof value !== "number" &&
    typeof value !== "boolean"
  ) {
    throw new RangeError("YAML contains unsupported values");
  }
}

function jsonValue(value: unknown): JsonValue | undefined {
  validateYaml(value);
  return value as JsonValue | undefined;
}

function text(value: Record<string, unknown>, field: string): string | undefined {
  const item = value[field];
  if (item === undefined || item === null || typeof item === "object") {
    return undefined;
  }
  return String(item);
}

function boolean(value: unknown): boolean {
  return typeof value === "boolean" ? value : true;
}

function limited(value: string | undefined, maximum: number): string | undefined {
  if (value !== undefined && value.length > maximum) {
    throw new RangeError("Skill text is too long");
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  );
}
