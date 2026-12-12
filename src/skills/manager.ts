import { randomUUID } from "node:crypto";
import { lstat, mkdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { SkillClient } from "../transport/capabilities.js";
import { createSkillArchive, inspectSkillArchive, validateSkillSlug } from "./archives.js";
import {
  SkillSyncMode,
  SkillSyncStatus,
  type SkillSource,
  type SkillSyncMode as SkillSyncModeValue,
  type SkillSyncStatus as SkillSyncStatusValue,
} from "./constants.js";
import { SkillSource as Source } from "./constants.js";
import { DEFAULT_SKILL_LIMITS, SkillDefinition } from "./models.js";
import { SkillDocumentParser } from "./parser.js";

const READ_ONLY: ReadonlySet<SkillSource> = new Set([Source.COMPAT, Source.BUNDLED]);
const CLIENT_PLATFORM = "node";
const INSTALL_SOURCE = "node-sdk";

/** Creates, uploads and deletes skills in the configured workspace and user directories. */
export class SkillManager {
  readonly workspaceSkills: string | undefined;
  readonly userSkills: string | undefined;
  readonly client: SkillClient | undefined;
  private readonly parser = new SkillDocumentParser();

  constructor(
    workspaceSkills: string | undefined,
    userSkills: string | undefined,
    client?: SkillClient,
  ) {
    this.workspaceSkills =
      workspaceSkills === undefined ? undefined : path.resolve(workspaceSkills);
    this.userSkills = userSkills === undefined ? undefined : path.resolve(userSkills);
    this.client = client;
  }

  /**
   * Writes `markdown` as `<root>/<slug>/SKILL.md`. The frontmatter name is the display
   * name; only document validity is enforced, not name == slug.
   */
  async create(
    scope: SkillSource,
    slug: string,
    markdown: string,
    init: { readonly overwrite?: boolean } = {},
  ): Promise<SkillDefinition> {
    if (scope !== Source.WORKSPACE && scope !== Source.USER) {
      throw new RangeError("Skills can only be created in workspace or user scope");
    }
    validateSkillSlug(slug);
    const root = this.rootFor(scope);
    if (root === undefined) {
      throw new RangeError("Requested skill scope is not configured");
    }
    this.parser.parse(markdown, { source: scope, relativeDir: slug });
    const overwrite = init.overwrite ?? false;
    const skillDir = path.join(root, slug);
    const existing = await pathKind(skillDir);
    if (existing === "symlink" || (existing === "directory" && !overwrite)) {
      throw new RangeError("Skill directory already exists or is invalid");
    }
    if (existing !== undefined && existing !== "directory") {
      throw new RangeError("Skill directory already exists or is invalid");
    }
    await mkdir(root, { recursive: true });
    const temporary = path.join(root, `.install-${randomUUID().replace(/-/g, "")}`);
    const staging = path.join(temporary, slug);
    await mkdir(staging, { recursive: true });
    try {
      await writeFile(path.join(staging, "SKILL.md"), markdown, "utf8");
      if ((await pathKind(skillDir)) !== undefined) {
        if (!overwrite) {
          throw new RangeError("Skill directory already exists or is invalid");
        }
        // Keep nothing from the replaced skill: declared attachment files of
        // the old document would no longer be declared by the new one.
        const previous = path.join(root, `.previous-${randomUUID().replace(/-/g, "")}`);
        await rename(skillDir, previous);
        try {
          await rename(staging, skillDir);
        } catch (error) {
          await rename(previous, skillDir);
          throw error;
        }
        await rm(previous, { recursive: true, force: true });
      } else {
        await rename(staging, skillDir);
      }
      return this.parser.parse(markdown, {
        skillFile: path.join(skillDir, "SKILL.md"),
        skillDir,
        source: scope,
        relativeDir: slug,
        limits: DEFAULT_SKILL_LIMITS,
      });
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }

  async upload(
    skill: SkillDefinition,
    init: {
      readonly displayName?: string;
      readonly summary?: string;
      readonly version?: string;
    } = {},
  ): Promise<unknown> {
    if (this.client === undefined) {
      throw new RangeError("Platform skill client is not configured");
    }
    const zipContent = await createSkillArchive(skill);
    return this.client.uploadArchive({
      name: skill.slug || skill.name,
      displayName: init.displayName || skill.name,
      filename: `${skill.slug}.zip`,
      zipContent,
      summary: init.summary ?? skill.summary,
      version: init.version ?? skill.version,
    });
  }

  async delete(skill: SkillDefinition): Promise<void> {
    if (skill.source === Source.PLATFORM) {
      if (this.client === undefined || skill.id === undefined) {
        throw new RangeError("Platform delete is unavailable");
      }
      await this.client.delete(skill.id);
      return;
    }
    if (READ_ONLY.has(skill.source) || skill.skillDir === undefined) {
      throw new RangeError("This skill source is read-only");
    }
    const root = this.rootFor(skill.source);
    if (root === undefined) {
      throw new RangeError("Skill scope is not configured");
    }
    if ((await pathKind(skill.skillDir)) === "symlink") {
      throw new RangeError("Skill directory is outside its configured scope");
    }
    const realRoot = await realpath(root);
    const realSkill = await realpath(skill.skillDir);
    if (!isWithin(realRoot, realSkill) || path.basename(realSkill) !== skill.slug) {
      throw new RangeError("Skill directory is outside its configured scope");
    }
    await rm(realSkill, { recursive: true, force: true });
  }

  async installArchive(
    userSkills: string | undefined,
    slug: string,
    archive: Uint8Array,
  ): Promise<void> {
    validateSkillSlug(slug);
    if (userSkills === undefined) {
      throw new RangeError("User skill scope is not configured");
    }
    const entries = await inspectSkillArchive(archive);
    const root = path.resolve(userSkills);
    await mkdir(root, { recursive: true });
    const destination = path.join(root, slug);
    if ((await pathKind(destination)) !== undefined) {
      throw new RangeError("Skill is already installed");
    }
    const temporary = path.join(root, `.install-${randomUUID().replace(/-/g, "")}`);
    await mkdir(temporary);
    try {
      for (const [relative, content] of entries) {
        const prefix = `${slug}/`;
        if (!relative.startsWith(prefix)) {
          throw new RangeError("Archive contains another skill root");
        }
        const output = path.join(temporary, ...relative.slice(prefix.length).split("/"));
        if (!isWithin(temporary, output)) {
          throw new RangeError("Archive path escapes staging");
        }
        await mkdir(path.dirname(output), { recursive: true });
        await writeFile(output, content);
      }
      if ((await pathKind(path.join(temporary, "SKILL.md"))) !== "file") {
        throw new RangeError("Archive misses SKILL.md");
      }
      if ((await pathKind(destination)) !== undefined) {
        throw new RangeError("Skill is already installed");
      }
      await rename(temporary, destination);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }

  private rootFor(scope: SkillSource): string | undefined {
    return scope === Source.WORKSPACE ? this.workspaceSkills : this.userSkills;
  }
}

/**
 * Installs platform skill packages into the user directory, gated by the sync mode:
 * DISABLED never installs, CONFIRM asks `confirmation(slug)` first, AUTO installs.
 */
export class SkillSynchronizer {
  readonly client: SkillClient | undefined;
  readonly userSkills: string | undefined;
  readonly mode: SkillSyncModeValue;
  readonly confirmation: ((slug: string) => boolean | Promise<boolean>) | undefined;
  readonly manager: SkillManager;

  constructor(
    client: SkillClient | undefined,
    userSkills: string | undefined,
    mode: SkillSyncModeValue = SkillSyncMode.DISABLED,
    confirmation?: (slug: string) => boolean | Promise<boolean>,
  ) {
    this.client = client;
    this.userSkills = userSkills;
    this.mode = mode;
    this.confirmation = confirmation;
    this.manager = new SkillManager(undefined, userSkills, client);
  }

  async install(skill: SkillDefinition, archive: Uint8Array): Promise<SkillSyncStatusValue> {
    if (this.mode === SkillSyncMode.DISABLED) {
      return SkillSyncStatus.DISABLED;
    }
    if (skill.elevatedRisk) {
      return SkillSyncStatus.REJECTED;
    }
    if (this.mode === SkillSyncMode.CONFIRM) {
      const approved = this.confirmation
        ? await this.confirmation(skill.slug || skill.name)
        : false;
      if (!approved) {
        return SkillSyncStatus.CONFIRMATION_REQUIRED;
      }
    }
    await this.manager.installArchive(this.userSkills, skill.slug || skill.name, archive);
    if (this.client !== undefined && skill.id !== undefined) {
      await this.client.reportInstallation({
        skill_package_id: skill.id,
        install_source: INSTALL_SOURCE,
        client_platform: CLIENT_PLATFORM,
      });
    }
    return SkillSyncStatus.INSTALLED;
  }
}

type PathKind = "symlink" | "directory" | "file";

async function pathKind(target: string): Promise<PathKind | undefined> {
  try {
    const link = await lstat(target);
    if (link.isSymbolicLink()) {
      return "symlink";
    }
    return (await stat(target)).isDirectory() ? "directory" : "file";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}
