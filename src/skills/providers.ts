import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { NOOP_LOGGER, type Logger } from "../logger.js";
import type { SkillClient } from "../transport/capabilities.js";
import { SkillDocumentParser } from "./parser.js";
import { SkillSource as Source } from "./constants.js";
import {
  DEFAULT_SKILL_LIMITS,
  SkillDefinition,
  type JsonObject,
  type SkillLimits,
  type SkillQuery,
  type SkillSource,
} from "./models.js";

export interface DiscoveredSkills {
  readonly skills: readonly SkillDefinition[];
  readonly diagnostics: readonly string[];
}

export interface SkillProvider {
  readonly source: SkillSource;
  discover(query: SkillQuery): Promise<DiscoveredSkills>;
  load(skill: SkillDefinition, query: SkillQuery): Promise<SkillDefinition>;
}

const NO_SKILLS: DiscoveredSkills = { skills: [], diagnostics: [] };

/** Reads `SKILL.md` documents below one directory; symlinks and hidden entries are skipped. */
export class FileSystemSkillProvider implements SkillProvider {
  private readonly root: string;
  private readonly kind: SkillSource;
  private readonly limits: SkillLimits;
  private readonly parser = new SkillDocumentParser();
  private readonly logger: Logger;

  constructor(
    root: string,
    source: SkillSource,
    init: { readonly limits?: SkillLimits; readonly logger?: Logger } = {},
  ) {
    if (source === Source.BUNDLED || source === Source.PLATFORM) {
      throw new RangeError("Filesystem skill source must be workspace, user, or compat");
    }
    this.root = path.resolve(root);
    this.kind = source;
    this.limits = init.limits ?? DEFAULT_SKILL_LIMITS;
    this.logger = init.logger ?? NOOP_LOGGER;
  }

  get source(): SkillSource {
    return this.kind;
  }

  async discover(): Promise<DiscoveredSkills> {
    let realRoot: string;
    try {
      const details = await lstat(this.root);
      if (!details.isDirectory() || details.isSymbolicLink()) {
        return NO_SKILLS;
      }
      realRoot = await realpath(this.root);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return NO_SKILLS;
      }
      throw error;
    }
    const state: WalkState = { realRoot, count: 0, totalBytes: 0, skills: [], diagnostics: [] };
    await this.walk(realRoot, 0, state);
    return {
      skills: [...state.skills].sort((left, right) => left.key.localeCompare(right.key)),
      diagnostics: state.diagnostics,
    };
  }

  async load(skill: SkillDefinition): Promise<SkillDefinition> {
    if (skill.skillFile === undefined) {
      return skill;
    }
    return this.read(skill.skillFile, skill.relativeDir || skill.key, skill.source);
  }

  private async walk(dir: string, depth: number, state: WalkState): Promise<boolean> {
    const names = (await readdir(dir)).sort();
    const directories: string[] = [];
    const files: string[] = [];
    for (const name of names) {
      const details = await lstat(path.join(dir, name));
      if (name.startsWith(".") || name === "node_modules" || details.isSymbolicLink()) {
        continue;
      }
      (details.isDirectory() ? directories : files).push(name);
    }
    if (depth >= this.limits.maxDepth) {
      directories.length = 0;
    }
    for (const filename of files) {
      state.count += 1;
      if (state.count > this.limits.maxEntries) {
        state.diagnostics.push(`${this.kind}: entry limit reached`);
        return true;
      }
      if (filename.toLowerCase() !== "skill.md") {
        continue;
      }
      const target = path.join(dir, filename);
      state.totalBytes += (await lstat(target)).size;
      if (state.totalBytes > this.limits.maxTotalBytes) {
        continue;
      }
      const relativeDir = toPosix(path.relative(state.realRoot, dir));
      try {
        state.skills.push(await this.read(target, relativeDir, this.kind));
      } catch (error) {
        if (!isIgnorable(error)) {
          throw error;
        }
        this.logger.warn(`Ignoring invalid skill document at ${relativeDir}`, {
          error: redactMessage(error),
        });
        state.diagnostics.push(`${this.kind}: invalid skill ${relativeDir}`);
        continue;
      }
      if (state.skills.length >= this.limits.maxSkills) {
        return true;
      }
    }
    for (const name of directories) {
      if (await this.walk(path.join(dir, name), depth + 1, state)) {
        return true;
      }
    }
    return false;
  }

  private async read(
    target: string,
    relativeDir: string,
    source: SkillSource,
  ): Promise<SkillDefinition> {
    const details = await lstat(target);
    if (!details.isFile() || details.isSymbolicLink() || details.size > this.limits.maxFileBytes) {
      throw new RangeError("Invalid skill document");
    }
    const realPath = await realpath(target);
    if (!isWithin(await realpath(this.root), realPath)) {
      throw new RangeError("Skill document escapes its source root");
    }
    const markdown = decodeUtf8(await readFile(realPath));
    return this.parser.parse(markdown, {
      skillFile: realPath,
      skillDir: path.dirname(realPath),
      source,
      relativeDir,
      limits: this.limits,
    });
  }
}

/** Reads packaged skill directories that ship with an application; nothing is discovered implicitly. */
export class BundledSkillProvider implements SkillProvider {
  private readonly roots: readonly string[];
  private readonly limits: SkillLimits;
  private readonly parser = new SkillDocumentParser();

  constructor(roots: readonly string[], init: { readonly limits?: SkillLimits } = {}) {
    this.roots = [...roots];
    this.limits = init.limits ?? DEFAULT_SKILL_LIMITS;
  }

  get source(): SkillSource {
    return Source.BUNDLED;
  }

  async discover(): Promise<DiscoveredSkills> {
    const skills: SkillDefinition[] = [];
    const diagnostics: string[] = [];
    for (const root of this.roots) {
      const candidates = (await this.hasSkillDocument(root))
        ? [root]
        : (await readdir(root)).map((name) => path.join(root, name));
      for (const directory of candidates.sort(byBaseName)) {
        const document = path.join(directory, "SKILL.md");
        try {
          if (!(await lstat(document)).isFile()) {
            continue;
          }
          const data = await readFile(document);
          if (data.length > this.limits.maxFileBytes) {
            throw new RangeError("Bundled skill is too large");
          }
          skills.push(
            this.parser.parse(decodeUtf8(data), {
              source: Source.BUNDLED,
              relativeDir: path.basename(directory),
              limits: this.limits,
            }),
          );
        } catch (error) {
          if (!isIgnorable(error)) {
            throw error;
          }
          diagnostics.push(`bundled: invalid skill ${path.basename(directory)}`);
        }
        if (skills.length >= this.limits.maxSkills) {
          return { skills, diagnostics };
        }
      }
    }
    return { skills, diagnostics };
  }

  async load(skill: SkillDefinition): Promise<SkillDefinition> {
    return skill;
  }

  private async hasSkillDocument(root: string): Promise<boolean> {
    try {
      return (await lstat(path.join(root, "SKILL.md"))).isFile();
    } catch {
      return false;
    }
  }
}

interface CacheEntry {
  readonly skill: SkillDefinition;
  readonly expiresAt: number;
}

const NO_CATALOG: DiscoveredSkills = { skills: [], diagnostics: [] };

/** Platform skill catalog with a bounded time-limited cache of loaded content. */
export class PlatformSkillProvider implements SkillProvider {
  private readonly client: SkillClient;
  private readonly limits: SkillLimits;
  private readonly ttlMs: number;
  private readonly cacheSize: number;
  private readonly parser = new SkillDocumentParser();
  private readonly cache = new Map<string, CacheEntry>();
  private readonly loading = new Map<string, Promise<SkillDefinition>>();

  constructor(
    client: SkillClient,
    init: {
      readonly limits?: SkillLimits;
      readonly ttlSeconds?: number;
      readonly cacheSize?: number;
    } = {},
  ) {
    this.client = client;
    this.limits = init.limits ?? DEFAULT_SKILL_LIMITS;
    this.ttlMs = (init.ttlSeconds ?? 300) * 1000;
    this.cacheSize = init.cacheSize ?? 64;
  }

  get source(): SkillSource {
    return Source.PLATFORM;
  }

  async discover(query: SkillQuery): Promise<DiscoveredSkills> {
    const response = await this.client.list({ context: this.context(query) });
    const values = Array.isArray(response)
      ? response
      : isRecord(response) && Array.isArray(response["data"])
        ? response["data"]
        : isRecord(response) && Array.isArray(response["skills"])
          ? response["skills"]
          : undefined;
    if (!values) {
      return NO_CATALOG;
    }
    const skills: SkillDefinition[] = [];
    for (const item of values.slice(0, this.limits.maxSkills)) {
      if (!isRecord(item)) {
        continue;
      }
      const skillId = text(item, "id");
      const slug = text(item, "name");
      if (skillId === undefined || slug === undefined) {
        continue;
      }
      const displayName = text(item, "display_name");
      skills.push(
        new SkillDefinition({
          id: skillId,
          name: displayName || slug,
          slug,
          description: text(item, "description"),
          category: text(item, "category"),
          metadata: (item["metadata"] as JsonObject | undefined) ?? null,
          summary: text(item, "summary"),
          body: "",
          source: Source.PLATFORM,
          relativeDir: slug,
          enabled: item["enabled"] !== false,
          version: text(item, "version"),
          elevatedRisk: (text(item, "risk_level") ?? "").toLowerCase() === "elevated",
        }),
      );
    }
    return { skills, diagnostics: [] };
  }

  load(skill: SkillDefinition, query: SkillQuery): Promise<SkillDefinition> {
    if (skill.source !== Source.PLATFORM || skill.id === undefined) {
      return Promise.resolve(skill);
    }
    const key = JSON.stringify([
      query.principal,
      query.flowId,
      query.sessionId,
      skill.id,
      skill.version ?? null,
    ]);
    const hit = this.cache.get(key);
    if (hit && hit.expiresAt > Date.now()) {
      this.cache.delete(key);
      this.cache.set(key, hit);
      return Promise.resolve(hit.skill);
    }
    this.cache.delete(key);
    let pending = this.loading.get(key);
    if (!pending) {
      pending = this.loadAndCache(key, skill, query).finally(() => {
        this.loading.delete(key);
      });
      this.loading.set(key, pending);
    }
    return pending;
  }

  private async loadAndCache(
    key: string,
    skill: SkillDefinition,
    query: SkillQuery,
  ): Promise<SkillDefinition> {
    const response = await this.client.getContent(skill.id ?? "", {
      context: { ...this.context(query), format: "content" },
    });
    let markdown = isRecord(response) ? text(response, "content") : undefined;
    if (markdown === undefined && isRecord(response) && isRecord(response["data"])) {
      markdown = text(response["data"], "content");
    }
    if (markdown === undefined || !markdown.trim()) {
      throw new RangeError("Platform skill content is empty");
    }
    const loaded = this.parser.parse(markdown, {
      source: Source.PLATFORM,
      relativeDir: skill.relativeDir,
      limits: this.limits,
    });
    const merged = loaded.with({
      id: skill.id,
      slug: skill.slug,
      summary: skill.summary,
      enabled: skill.enabled,
      version: skill.version,
      elevatedRisk: skill.elevatedRisk,
    });
    while (this.cache.size >= this.cacheSize) {
      this.cache.delete(this.cache.keys().next().value as string);
    }
    this.cache.set(key, { skill: merged, expiresAt: Date.now() + this.ttlMs });
    return merged;
  }

  private context(query: SkillQuery): Record<string, unknown> {
    const context: Record<string, unknown> = {
      flow_id: query.flowId,
      session_id: query.sessionId,
      request_type: query.requestMode,
      allow_elevated_risk: false,
    };
    if (query.availableTools !== undefined) {
      context["available_tools"] = [...query.availableTools].sort().join(",");
    }
    return context;
  }
}

interface WalkState {
  readonly realRoot: string;
  count: number;
  totalBytes: number;
  readonly skills: SkillDefinition[];
  readonly diagnostics: string[];
}

function text(record: Record<string, unknown>, field: string): string | undefined {
  const item = record[field];
  if (item === undefined || item === null || typeof item === "object") {
    return undefined;
  }
  const value = String(item);
  return value.trim() ? value : undefined;
}

function decodeUtf8(data: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    throw new RangeError("Skill document is not valid UTF-8");
  }
}

function isIgnorable(error: unknown): boolean {
  return (
    error instanceof RangeError || typeof (error as NodeJS.ErrnoException | null)?.code === "string"
  );
}

function redactMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function toPosix(value: string): string {
  return value.split(path.sep).join("/");
}

function byBaseName(left: string, right: string): number {
  return path.basename(left).localeCompare(path.basename(right));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
