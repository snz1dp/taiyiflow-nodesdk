import { createHash } from "node:crypto";
import {
  type PluginManager,
  type ToolExecutionContext,
  toolDefinition,
} from "../plugins/manager.js";
import { toolCallArguments, type ToolCall, ToolResult } from "../models/tool.js";
import { SkillSource } from "./constants.js";
import { readDeclaredSkillFile } from "./archives.js";
import type { SkillManager } from "./manager.js";
import { SkillQuery, SkillSelection } from "./models.js";
import type { SkillSupplier } from "./supplier.js";

const READ_ONLY: ReadonlySet<string> = new Set([
  SkillSource.COMPAT,
  SkillSource.BUNDLED,
  SkillSource.PLATFORM,
]);
const IDENTIFIER_SCHEMA = {
  name: { type: "string" },
  slug: { type: "string" },
  skill_dir: { type: "string" },
} as const;

/** Registers `skill_list`, `skill_fetch`, `skill_create`, `skill_upload` and `skill_delete`. */
export class SkillTools {
  constructor(
    private readonly supplier: SkillSupplier,
    private readonly manager: SkillManager,
    private readonly defaultNames: readonly string[] = [],
  ) {}

  register(plugins: PluginManager): void {
    plugins.register("skill_list", (context, call) => this.list(context, call), {
      definition: toolDefinition("skill_list", "List skills visible to the current session", {}),
    });
    plugins.register("skill_fetch", (context, call) => this.fetch(context, call), {
      definition: toolDefinition(
        "skill_fetch",
        "Fetch visible skill content or a declared attachment; " +
          "identify by skill_dir > slug > name",
        { ...IDENTIFIER_SCHEMA, file: { type: "string" } },
      ),
    });
    plugins.register("skill_create", (context, call) => this.create(context, call), {
      definition: toolDefinition(
        "skill_create",
        "Create a local skill in an allowed scope; name is the friendly " +
          "frontmatter name, skill_dir overrides the derived directory slug",
        {
          name: { type: "string" },
          slug: { type: "string" },
          skill_dir: { type: "string" },
          content: { type: "string" },
          scope: { type: "string", enum: ["workspace", "user"] },
          overwrite: { type: "boolean" },
        },
        { required: ["content"] },
      ),
    });
    plugins.register("skill_upload", (context, call) => this.upload(context, call), {
      definition: toolDefinition(
        "skill_upload",
        "Upload a validated local skill archive to the platform; " +
          "identify by skill_dir > slug > name",
        {
          ...IDENTIFIER_SCHEMA,
          display_name: { type: "string" },
          summary: { type: "string" },
          version: { type: "string" },
        },
      ),
    });
    plugins.register("skill_delete", (context, call) => this.delete(context, call), {
      definition: toolDefinition(
        "skill_delete",
        "Delete an allowed local or platform skill; identify by skill_dir > slug > name",
        { ...IDENTIFIER_SCHEMA },
      ),
    });
  }

  async list(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult> {
    try {
      const skills = await this.supplier.visibleSkills(
        this.query(context),
        this.selection(context),
      );
      return ToolResult.ok(call.id, {
        skills: skills.map((skill) => ({
          name: skill.name,
          slug: skill.slug,
          description: skill.description,
          summary: skill.summary,
          source: skill.source,
          version: skill.version,
          read_only: READ_ONLY.has(skill.source),
          missing_env: skill.missingEnvironment(),
        })),
      });
    } catch (error) {
      return ToolResult.fail(call.id, safeMessage(error));
    }
  }

  async fetch(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult> {
    try {
      const args = toolCallArguments(call);
      const skill = await this.supplier.fetch(
        this.query(context),
        this.selection(context),
        identifier(args),
      );
      if (skill === undefined) {
        return ToolResult.fail(call.id, "Unknown or unavailable skill");
      }
      const result: Record<string, unknown> = {
        name: skill.name,
        slug: skill.slug,
        source: skill.source,
      };
      const requestedFile = args["file"] ?? "";
      if (typeof requestedFile !== "string") {
        throw new RangeError("Invalid skill file");
      }
      if (!requestedFile.trim()) {
        result["content"] = skill.body;
        result["is_summary"] = false;
      } else {
        result["file"] = requestedFile;
        result["content"] = await readDeclaredSkillFile(skill, requestedFile);
      }
      return ToolResult.ok(call.id, result);
    } catch (error) {
      return ToolResult.fail(call.id, safeMessage(error));
    }
  }

  async create(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult> {
    try {
      const args = toolCallArguments(call);
      const scopeName = args["scope"] ?? "workspace";
      if (scopeName !== "workspace" && scopeName !== "user") {
        throw new RangeError("Invalid skill scope");
      }
      const scope = scopeName === "user" ? SkillSource.USER : SkillSource.WORKSPACE;
      const content = required(args, "content");
      const slug = createSlug(args, content);
      const overwrite = args["overwrite"] === true;
      const created = await this.manager.create(scope, slug, content, { overwrite });
      return ToolResult.ok(call.id, {
        created: true,
        name: created.slug,
        display_name: created.name,
        scope,
        overwritten: overwrite,
      });
    } catch (error) {
      return ToolResult.fail(call.id, safeMessage(error));
    }
  }

  async upload(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult> {
    try {
      const args = toolCallArguments(call);
      const skill = await this.supplier.fetch(
        this.query(context),
        this.selection(context),
        identifier(args),
      );
      if (skill === undefined || READ_ONLY.has(skill.source) || skill.skillDir === undefined) {
        throw new RangeError("Only mutable local skills can be uploaded");
      }
      const displayName = optional(args, "display_name");
      const summary = optional(args, "summary");
      const version = optional(args, "version");
      const response = await this.manager.upload(skill, {
        displayName: displayName?.trim(),
        summary: summary?.trim(),
        version: version?.trim(),
      });
      const result: Record<string, unknown> = { uploaded: true, name: skill.slug };
      if (isRecord(response) && typeof response["id"] === "string") {
        result["id"] = response["id"];
      }
      return ToolResult.ok(call.id, result);
    } catch (error) {
      return ToolResult.fail(call.id, safeMessage(error));
    }
  }

  async delete(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult> {
    try {
      const skill = await this.supplier.find(
        this.query(context),
        this.selection(context),
        identifier(toolCallArguments(call)),
      );
      if (skill === undefined) {
        return ToolResult.fail(call.id, "Unknown or unavailable skill");
      }
      await this.manager.delete(skill);
      return ToolResult.ok(call.id, {
        deleted: true,
        name: skill.slug,
        source: skill.source,
      });
    } catch (error) {
      return ToolResult.fail(call.id, safeMessage(error));
    }
  }

  private query(context: ToolExecutionContext): SkillQuery {
    if (!context.flowId) {
      throw new RangeError("Skill flow context is unavailable");
    }
    return new SkillQuery({
      flowId: context.flowId,
      sessionId: context.sessionId,
      requestMode: context.requestMode,
      principal: `${context.flowId}\0${context.sessionId}`,
      availableTools: context.allowedTools,
    });
  }

  private selection(context: ToolExecutionContext): SkillSelection {
    let requested: readonly string[] = [];
    const capabilities = context.capabilities;
    if (capabilities) {
      const values = capabilities["requestedSkillNames"];
      if (Array.isArray(values)) {
        requested = values.filter((item): item is string => typeof item === "string");
      }
    }
    return new SkillSelection({ requestedNames: requested, defaultNames: this.defaultNames });
  }
}

function required(args: Readonly<Record<string, unknown>>, field: string): string {
  const value = args[field];
  if (typeof value !== "string" || !value.trim()) {
    throw new RangeError(`Missing '${field}'`);
  }
  return value.trim();
}

function optional(args: Readonly<Record<string, unknown>>, field: string): string {
  const value = args[field];
  if (value === undefined || value === null) {
    return "";
  }
  if (typeof value !== "string" || !value.trim()) {
    throw new RangeError(`Invalid ${field}`);
  }
  return value;
}

/** Resolves a skill reference with skill_dir > slug > name priority. */
function identifier(args: Readonly<Record<string, unknown>>): string {
  for (const field of ["skill_dir", "slug", "name"]) {
    const value = args[field];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  throw new RangeError("Missing skill identifier (skill_dir, slug or name)");
}

/** Derives the storage directory slug: skill_dir > slug > slugified frontmatter name. */
function createSlug(args: Readonly<Record<string, unknown>>, content: string): string {
  for (const field of ["skill_dir", "slug"]) {
    const value = args[field];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  const name = args["name"];
  if (typeof name === "string" && name.trim()) {
    return slugify(name.trim());
  }
  const match = /^name:\s*(.+)$/m.exec(content);
  if (!match) {
    throw new RangeError("Missing 'slug' or frontmatter name");
  }
  return slugify((match[1] ?? "").trim().replace(/^['"]+|['"]+$/g, ""));
}

function slugify(name: string): string {
  const slug = name
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/^-+|-+$/g, "");
  if (slug) {
    return slug;
  }
  // Pure non-ASCII names (e.g. Chinese) have no ASCII slug; a stable digest
  // keeps the directory name valid instead of rejecting the skill.
  return `skill-${createHash("sha256").update(name).digest("hex").slice(0, 12)}`;
}

function safeMessage(error: unknown): string {
  if (!(error instanceof RangeError)) {
    return "Skill operation failed";
  }
  return error.message || "Invalid skill operation";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
