import { SkillSource } from "./constants.js";
import type { JsonObject, JsonValue } from "../transport/json.js";

export type { JsonObject, JsonValue };
export type { SkillSource };

export function skillKey(value: string | null | undefined): string {
  return value === null || value === undefined ? "" : value.trim().toLowerCase();
}

export interface SkillLimits {
  readonly maxSkills: number;
  readonly maxDepth: number;
  readonly maxEntries: number;
  readonly maxFileBytes: number;
  readonly maxTotalBytes: number;
  readonly maxBodyChars: number;
  readonly maxFilesPerSkill: number;
}

export const DEFAULT_SKILL_LIMITS: SkillLimits = {
  maxSkills: 100,
  maxDepth: 8,
  maxEntries: 2000,
  maxFileBytes: 1_000_000,
  maxTotalBytes: 4_000_000,
  maxBodyChars: 200_000,
  maxFilesPerSkill: 32,
};

export interface ClientSkillFile {
  readonly path: string;
  readonly source?: string;
  readonly description?: string;
}

export function clientSkillFileAsWire(file: ClientSkillFile): JsonObject {
  return withoutNone({ path: file.path, source: file.source, description: file.description });
}

export interface SkillDefinitionInit {
  readonly name: string;
  readonly body: string;
  readonly source: SkillSource;
  readonly id?: string;
  readonly slug?: string;
  readonly description?: string;
  readonly homepage?: string;
  readonly category?: string;
  readonly prerequisites?: readonly string[];
  readonly files?: readonly ClientSkillFile[];
  readonly metadata?: JsonValue;
  readonly summary?: string;
  readonly skillFile?: string;
  readonly skillDir?: string;
  readonly relativeDir?: string;
  readonly enabled?: boolean;
  readonly version?: string;
  readonly elevatedRisk?: boolean;
}

export class SkillDefinition {
  readonly name: string;
  readonly body: string;
  readonly source: SkillSource;
  readonly id: string | undefined;
  readonly slug: string | undefined;
  readonly description: string | undefined;
  readonly homepage: string | undefined;
  readonly category: string | undefined;
  readonly prerequisites: readonly string[];
  readonly files: readonly ClientSkillFile[];
  readonly metadata: JsonValue;
  readonly summary: string | undefined;
  readonly skillFile: string | undefined;
  readonly skillDir: string | undefined;
  readonly relativeDir: string | undefined;
  readonly enabled: boolean;
  readonly version: string | undefined;
  readonly elevatedRisk: boolean;

  constructor(init: SkillDefinitionInit) {
    this.name = init.name;
    this.body = init.body;
    this.source = init.source;
    this.id = init.id;
    // Local filesystem skills are identified by their directory name; the
    // frontmatter name may be a friendly display name.
    this.slug = init.slug || init.relativeDir || init.name;
    this.description = init.description;
    this.homepage = init.homepage;
    this.category = init.category;
    this.prerequisites = [...(init.prerequisites ?? [])];
    this.files = (init.files ?? []).map((file) => ({ ...file }));
    this.metadata = structuredClone(init.metadata ?? null);
    this.summary = init.summary || summarizeSkill(init.body);
    this.skillFile = init.skillFile;
    this.skillDir = init.skillDir;
    this.relativeDir = init.relativeDir;
    this.enabled = init.enabled ?? true;
    this.version = init.version;
    this.elevatedRisk = init.elevatedRisk ?? false;
  }

  get key(): string {
    return skillKey(this.slug);
  }

  matches(candidate: string): boolean {
    const key = skillKey(candidate);
    return [this.key, skillKey(this.name), skillKey(this.relativeDir)].includes(key);
  }

  with(changes: Partial<SkillDefinitionInit>): SkillDefinition {
    return new SkillDefinition({ ...this, ...changes });
  }

  asClient(init: { readonly summaryOnly: boolean }): ClientSkillDefinition {
    return {
      name: this.name,
      slug: this.slug,
      description: this.description,
      homepage: this.homepage,
      category: this.category,
      prerequisites: [...this.prerequisites],
      files: this.files.map((file) => ({ ...file })),
      metadata: structuredClone(this.metadata),
      summary: this.summary,
      content: init.summaryOnly ? this.summary : this.body,
      summaryOnly: init.summaryOnly,
      skillDir: this.relativeDir,
      rootDir: undefined,
      source: this.source,
      relativeDir: this.relativeDir,
      enabled: this.enabled,
      version: this.version,
    };
  }

  missingEnvironment(
    environ: Readonly<Record<string, string | undefined>> = process.env,
  ): string[] {
    if (!isRecord(this.metadata)) {
      return [];
    }
    const required = this.metadata["requires_env"];
    if (!Array.isArray(required)) {
      return [];
    }
    return required.filter(
      (item): item is string =>
        typeof item === "string" &&
        /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(item) &&
        !(item in environ),
    );
  }
}

export interface ClientSkillDefinition {
  readonly name: string;
  readonly slug?: string;
  readonly description?: string;
  readonly homepage?: string;
  readonly category?: string;
  readonly prerequisites?: readonly string[];
  readonly files?: readonly ClientSkillFile[];
  readonly metadata?: JsonValue;
  readonly summary?: string;
  readonly content?: string;
  readonly summaryOnly?: boolean;
  readonly skillDir?: string;
  readonly rootDir?: string;
  readonly source?: string;
  readonly relativeDir?: string;
  readonly enabled?: boolean;
  readonly version?: string;
}

export function clientSkillAsWire(skill: ClientSkillDefinition): JsonObject {
  return withoutNone({
    name: skill.name,
    slug: skill.slug,
    description: skill.description,
    homepage: skill.homepage,
    category: skill.category,
    prerequisites: [...(skill.prerequisites ?? [])],
    files: (skill.files ?? []).map((file) => clientSkillFileAsWire(file)),
    metadata: structuredClone(skill.metadata ?? null),
    summary: skill.summary,
    content: skill.content,
    is_summary: skill.summaryOnly ?? false,
    skill_dir: skill.skillDir,
    root_dir: skill.rootDir,
    source: skill.source,
    relative_dir: skill.relativeDir,
    enabled: skill.enabled ?? true,
    version: skill.version,
  });
}

export interface ClientSkillPackage {
  readonly packageName: string;
  readonly skills: readonly ClientSkillDefinition[];
  readonly rootDir?: string;
  readonly bundled?: boolean;
}

export function clientSkillPackageAsWire(pkg: ClientSkillPackage): JsonObject {
  return withoutNone({
    package_name: pkg.packageName,
    root_dir: pkg.rootDir,
    is_bundled: pkg.bundled ?? false,
    skills: pkg.skills.map((skill) => clientSkillAsWire(skill)),
  });
}

export class SkillQuery {
  readonly flowId: string;
  readonly sessionId: string;
  readonly requestMode: string;
  readonly principal: string;
  readonly availableTools: ReadonlySet<string> | undefined;

  constructor(init: {
    readonly flowId: string;
    readonly sessionId: string;
    readonly requestMode?: string;
    readonly principal?: string;
    readonly availableTools?: Iterable<string>;
  }) {
    this.flowId = init.flowId;
    this.sessionId = init.sessionId;
    this.requestMode =
      init.requestMode === "ask" || init.requestMode === "plan" ? init.requestMode : "agent";
    this.principal = init.principal ?? `${init.flowId}\0${init.sessionId}`;
    this.availableTools =
      init.availableTools === undefined ? undefined : new Set(init.availableTools);
  }
}

export class SkillSelection {
  readonly requestedNames: readonly string[];
  readonly defaultNames: readonly string[];
  readonly localSupplyEnabled: boolean;
  readonly allowedSkills: ReadonlySet<string> | undefined;

  constructor(
    init: {
      readonly requestedNames?: readonly string[];
      readonly defaultNames?: readonly string[];
      readonly localSupplyEnabled?: boolean;
      readonly allowedSkills?: Iterable<string>;
    } = {},
  ) {
    this.requestedNames = uniqueNonBlank(init.requestedNames ?? []);
    this.defaultNames = uniqueNonBlank(init.defaultNames ?? []);
    this.localSupplyEnabled = init.localSupplyEnabled ?? true;
    this.allowedSkills =
      init.allowedSkills === undefined ? undefined : new Set([...init.allowedSkills].map(skillKey));
  }
}

export class SkillSupplyPolicy {
  readonly localEnabled: boolean;
  readonly platformEnabled: boolean;
  readonly toleratePlatformFailure: boolean;

  constructor(init: Partial<SkillSupplyPolicy> = {}) {
    this.localEnabled = init.localEnabled ?? true;
    this.platformEnabled = init.platformEnabled ?? true;
    this.toleratePlatformFailure = init.toleratePlatformFailure ?? true;
  }

  static localOnly(): SkillSupplyPolicy {
    return new SkillSupplyPolicy({ platformEnabled: false });
  }
}

export class SkillSupplySnapshot {
  readonly packages: readonly ClientSkillPackage[];
  readonly requestedSkillNames: readonly string[];
  readonly diagnostics: readonly string[];

  constructor(
    packages: readonly ClientSkillPackage[] = [],
    requestedSkillNames: readonly string[] = [],
    diagnostics: readonly string[] = [],
  ) {
    this.packages = packages;
    this.requestedSkillNames = requestedSkillNames;
    this.diagnostics = diagnostics;
  }

  asWire(): JsonObject[] {
    return this.packages.map((pkg) => clientSkillPackageAsWire(pkg));
  }

  subset(allowedNames: Iterable<string>): SkillSupplySnapshot {
    const allowed = new Set([...allowedNames].map(skillKey));
    const packages = this.packages
      .map((pkg) => ({
        ...pkg,
        skills: pkg.skills.filter(
          (skill) => allowed.has(skillKey(skill.slug)) || allowed.has(skillKey(skill.name)),
        ),
      }))
      .filter((pkg) => pkg.skills.length > 0);
    return new SkillSupplySnapshot(
      packages,
      this.requestedSkillNames.filter((name) => allowed.has(skillKey(name))),
      this.diagnostics,
    );
  }
}

export const EMPTY_SKILL_SUPPLY: SkillSupplySnapshot = new SkillSupplySnapshot();

export function summarizeSkill(body: string): string {
  for (const rawLine of body.split(/\r\n|\n|\r/)) {
    const line = rawLine.trim().replace(/^#/, "").trim();
    if (line) {
      return line.slice(0, 500);
    }
  }
  return "";
}

export function validateSkillPackages(packages: readonly ClientSkillPackage[]): void {
  if (packages.length > 50) {
    throw new RangeError("Too many client skill packages");
  }
  let skillCount = 0;
  let characters = 0;
  for (const pkg of packages) {
    if (!pkg.packageName.trim() || pkg.rootDir !== undefined || pkg.skills.length === 0) {
      throw new RangeError("Invalid client skill package");
    }
    for (const skill of pkg.skills) {
      skillCount += 1;
      if (skillCount > 100 || !skill.name.trim() || skill.rootDir !== undefined) {
        throw new RangeError("Invalid or excessive client skill content");
      }
      validateRelative(skill.skillDir);
      validateRelative(skill.relativeDir);
      characters += [skill.content, skill.summary, skill.description].reduce(
        (sum, value) => sum + (value?.length ?? 0),
        0,
      );
      if (characters > 4_000_000 || (skill.files?.length ?? 0) > 32) {
        throw new RangeError("Client skill content exceeds limits");
      }
      for (const file of skill.files ?? []) {
        validateRelative(file.path);
      }
    }
  }
}

/** Validates caller-supplied `client_skill_packages` wire payloads before they are sent. */
export function validateSkillPackagePayloads(packages: readonly unknown[]): void {
  if (packages.length > 50) {
    throw new RangeError("Too many client skill packages");
  }
  let skillCount = 0;
  let characters = 0;
  for (const pkg of packages) {
    const packageName = isRecord(pkg) ? pkg["package_name"] : undefined;
    if (
      typeof packageName !== "string" ||
      !packageName.trim() ||
      (isRecord(pkg) && pkg["root_dir"] !== undefined && pkg["root_dir"] !== null)
    ) {
      throw new RangeError("Invalid client skill package");
    }
    const skills = isRecord(pkg) ? pkg["skills"] : undefined;
    if (!Array.isArray(skills) || skills.length === 0) {
      throw new RangeError("Invalid client skill package");
    }
    for (const value of skills) {
      if (!isRecord(value)) {
        throw new RangeError("Invalid or excessive client skill content");
      }
      skillCount += 1;
      const name = value["name"];
      if (
        skillCount > 100 ||
        typeof name !== "string" ||
        !name.trim() ||
        value["path"] !== undefined ||
        value["root_dir"] !== undefined
      ) {
        throw new RangeError("Invalid or excessive client skill content");
      }
      for (const field of ["skill_dir", "relative_dir"]) {
        const fieldValue = value[field];
        if (fieldValue !== undefined && fieldValue !== null && typeof fieldValue !== "string") {
          throw new RangeError("Invalid skill path");
        }
        validateRelative(fieldValue);
      }
      characters += ["content", "summary", "description"].reduce(
        (sum, field) =>
          sum + (typeof value[field] === "string" ? (value[field] as string).length : 0),
        0,
      );
      const files = value["files"] ?? [];
      if (!Array.isArray(files) || characters > 4_000_000 || files.length > 32) {
        throw new RangeError("Client skill content exceeds limits");
      }
      for (const file of files) {
        if (!isRecord(file) || typeof file["path"] !== "string") {
          throw new RangeError("Invalid skill path");
        }
        validateRelative(file["path"]);
      }
    }
  }
}

function validateRelative(value: unknown): void {
  if (typeof value !== "string" || !value) {
    return;
  }
  if (
    value.includes("\0") ||
    value.startsWith("/") ||
    value.startsWith("\\") ||
    /^[A-Za-z]:/.test(value)
  ) {
    throw new RangeError("Absolute skill paths are forbidden");
  }
  const parts = value.split(/[\\/]+/).filter((part) => part && part !== ".");
  if (parts.includes("..") || parts.length > 8) {
    throw new RangeError("Invalid skill path");
  }
}

function uniqueNonBlank(values: readonly string[]): string[] {
  return [...new Set(values.filter((item) => item && item.trim()))];
}

function withoutNone(value: Readonly<Record<string, unknown>>): JsonObject {
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => item !== undefined && item !== null)
      .map(([key, item]) => [key, structuredClone(item) as JsonValue]),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
