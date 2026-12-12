import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_SKILL_LIMITS,
  BundledSkillProvider,
  FileSystemSkillProvider,
  PlatformSkillProvider,
  SkillDefinition,
  SkillDocumentParser,
  SkillManager,
  SkillQuery,
  SkillRegistry,
  SkillSource,
  SkillSupplier,
  SkillSupplyPolicy,
  SkillTools,
  ToolCall,
  createSkillArchive,
  inspectSkillArchive,
  readDeclaredSkillFile,
  safeArchivePath,
  validateSkillSlug,
} from "../../src/index.js";
import type { ToolExecutionContext } from "../../src/plugins/manager.js";
import type { SkillClient } from "../../src/transport/capabilities.js";
import { rawZip } from "../support/zip.js";

function markdown(name: string, body = "body", extra = ""): string {
  return `---\nname: ${name}\ndescription: ${name} description\n${extra}---\n${body}\n`;
}

const temporary: string[] = [];

function temporaryDir(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "taiyiflow-skill-lifecycle-"));
  temporary.push(directory);
  return directory;
}

function localSkill(root: string, name: string, extra = ""): SkillDefinition {
  const skillDir = path.join(root, name);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(path.join(skillDir, "SKILL.md"), markdown(name, "body", extra));
  return new SkillDocumentParser().parse(markdown(name, "body", extra), {
    skillFile: path.join(skillDir, "SKILL.md"),
    skillDir,
    source: SkillSource.WORKSPACE,
    relativeDir: name,
  });
}

class RecordingClient {
  uploads: Record<string, unknown>[] = [];
  deleted: string[] = [];
  installations: Record<string, unknown>[] = [];

  async uploadArchive(init: Record<string, unknown>): Promise<unknown> {
    this.uploads.push(init);
    return { id: "platform-id" };
  }

  async delete(skillId: string): Promise<void> {
    this.deleted.push(skillId);
  }

  async reportInstallation(installation: Record<string, unknown>): Promise<unknown> {
    this.installations.push(installation);
    return {};
  }
}

function localToolsSupplier(root: string): SkillSupplier {
  return new SkillSupplier(
    new SkillRegistry([new FileSystemSkillProvider(root, SkillSource.WORKSPACE)]),
    SkillSupplyPolicy.localOnly(),
  );
}

afterEach(() => {
  temporary.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true }));
});

describe("skill archive validation", () => {
  it("accepts plain lowercase slugs and rejects anything else", () => {
    for (const slug of ["demo", "a1-b2", "x".repeat(64)]) {
      validateSkillSlug(slug);
    }
    for (const slug of ["", "Demo", "a_b", "-lead", "trail-", "a--b", "x".repeat(65), "a b"]) {
      expect(() => validateSkillSlug(slug)).toThrow(RangeError);
    }
  });

  it("rejects unsafe archive paths and keeps the case of safe ones", () => {
    for (const unsafe of [
      "",
      "   ",
      "a\0b.md",
      "/abs.md",
      "\\abs.md",
      "a\\b.md",
      "C:/x.md",
      "../up.md",
      "a/../b.md",
      ".hidden.md",
      "a/.hidden/b.md",
      "a/b/c/d/e/f/g/h/i.md",
      "noext",
      "binary.exe",
    ]) {
      expect(() => safeArchivePath(unsafe)).toThrow(RangeError);
    }
    expect(safeArchivePath("assets/notes.TXT")).toBe("assets/notes.TXT");
  });

  it("packs a validated local skill with its declared files", async () => {
    const root = temporaryDir();
    const skill = localSkill(root, "demo", "files: [notes.txt]\n");
    writeFileSync(path.join(root, "demo", "notes.txt"), "attachment");
    const entries = await inspectSkillArchive(await createSkillArchive(skill));
    expect(new TextDecoder().decode(entries.get("demo/SKILL.md"))).toMatch(/^---/);
    expect(new TextDecoder().decode(entries.get("demo/notes.txt"))).toBe("attachment");
  });

  it("refuses to pack skills that are not validated local directories", async () => {
    const root = temporaryDir();
    await expect(
      createSkillArchive(
        new SkillDefinition({ name: "demo", body: "b", source: SkillSource.PLATFORM }),
      ),
    ).rejects.toThrow(RangeError);
    const missing = localSkill(root, "demo", "files: [missing.txt]\n");
    await expect(createSkillArchive(missing)).rejects.toThrow(RangeError);
    const linked = localSkill(root, "linked", "files: [link.txt]\n");
    const target = path.join(root, "outside.txt");
    writeFileSync(target, "outside");
    symlinkSync(target, path.join(root, "linked", "link.txt"));
    await expect(createSkillArchive(linked)).rejects.toThrow(RangeError);
    const many = localSkill(root, "many").with({
      files: Array.from({ length: 70 }, (_, index) => ({ path: `f${index}.txt` })),
    });
    await expect(createSkillArchive(many)).rejects.toThrow("entries");
  });

  it("reads only declared, regular, UTF-8 files inside the skill directory", async () => {
    const root = temporaryDir();
    const skill = localSkill(root, "demo", "files: [notes.txt]\n");
    await expect(readDeclaredSkillFile(skill, "other.txt")).rejects.toThrow("not declared");
    await expect(readDeclaredSkillFile(skill, "notes.txt")).rejects.toThrow("unavailable");
    const notes = path.join(root, "demo", "notes.txt");
    writeFileSync(notes, "ok");
    expect(await readDeclaredSkillFile(skill, "notes.txt")).toBe("ok");
    writeFileSync(notes, Buffer.from([0xff, 0xfe, 0x20, 0x69, 0x6e, 0x76, 0x61, 0x6c, 0x69, 0x64]));
    await expect(readDeclaredSkillFile(skill, "notes.txt")).rejects.toThrow("unavailable");
  });

  it("requires exactly one skill document and unique entries", async () => {
    const encoder = new TextEncoder();
    await expect(
      inspectSkillArchive(rawZip([{ name: "demo/notes.txt", content: encoder.encode("notes") }])),
    ).rejects.toThrow("one SKILL.md");
    await expect(
      inspectSkillArchive(
        rawZip([
          { name: "demo/SKILL.md", content: encoder.encode(markdown("demo")) },
          { name: "other/SKILL.md", content: encoder.encode(markdown("other")) },
        ]),
      ),
    ).rejects.toThrow("one SKILL.md");
    await expect(
      inspectSkillArchive(
        rawZip([
          { name: "demo/SKILL.md", content: encoder.encode(markdown("demo")) },
          { name: "demo/SKILL.md", content: encoder.encode(markdown("demo")) },
        ]),
      ),
    ).rejects.toThrow("Duplicate skill archive entry");
    await expect(inspectSkillArchive(new Uint8Array())).rejects.toThrow(
      "Invalid skill archive size",
    );
    await expect(inspectSkillArchive(encoder.encode("not-a-zip"))).rejects.toThrow(
      "Invalid skill archive",
    );
    await expect(
      inspectSkillArchive(
        rawZip(
          Array.from({ length: 65 }, (_, index) => ({
            name: index === 0 ? "demo/SKILL.md" : `demo/f${index}.txt`,
            content: encoder.encode("x"),
          })),
        ),
      ),
    ).rejects.toThrow("Too many skill archive entries");
  });
});

describe("SkillManager", () => {
  it("validates scope, slug and name when creating", async () => {
    const root = temporaryDir();
    const workspace = path.join(root, "workspace");
    const manager = new SkillManager(workspace, undefined);
    await expect(manager.create(SkillSource.PLATFORM, "demo", markdown("demo"))).rejects.toThrow(
      "scope",
    );
    await expect(manager.create(SkillSource.WORKSPACE, "Bad_Slug", markdown("x"))).rejects.toThrow(
      RangeError,
    );
    await expect(manager.create(SkillSource.USER, "demo", markdown("x"))).rejects.toThrow(
      "not configured",
    );
    const friendly = await manager.create(SkillSource.WORKSPACE, "demo", markdown("Other Name"));
    expect(friendly.name).toBe("Other Name");
    expect(friendly.relativeDir).toBe("demo");
    await expect(manager.create(SkillSource.WORKSPACE, "demo", markdown("x"))).rejects.toThrow(
      "already exists",
    );
    const replaced = await manager.create(SkillSource.WORKSPACE, "demo", markdown("x"), {
      overwrite: true,
    });
    expect(replaced.skillDir).toBe(path.join(workspace, "demo"));
    expect(replaced.source).toBe(SkillSource.WORKSPACE);
  });

  it("uploads a local skill and deletes platform skills through the client", async () => {
    const root = temporaryDir();
    const manager = new SkillManager(path.join(root, "workspace"), undefined);
    const skill = await manager.create(SkillSource.WORKSPACE, "demo", markdown("demo"));
    await expect(manager.upload(skill)).rejects.toThrow("not configured");
    const client = new RecordingClient();
    const configured = new SkillManager(
      path.join(root, "workspace"),
      undefined,
      client as unknown as SkillClient,
    );
    expect(await configured.upload(skill)).toEqual({ id: "platform-id" });
    expect(client.uploads[0]?.["filename"]).toBe("demo.zip");
    expect(client.uploads[0]?.["name"]).toBe("demo");

    const platform = new SkillDefinition({
      name: "remote",
      body: "b",
      source: SkillSource.PLATFORM,
      id: "platform-id",
    });
    await configured.delete(platform);
    expect(client.deleted).toEqual(["platform-id"]);
    await expect(
      configured.delete(
        new SkillDefinition({ name: "x", body: "b", source: SkillSource.PLATFORM }),
      ),
    ).rejects.toThrow("unavailable");
  });

  it("deletes only local skills inside a configured scope", async () => {
    const root = temporaryDir();
    const workspace = path.join(root, "workspace");
    const manager = new SkillManager(workspace, undefined);
    const skill = await manager.create(SkillSource.WORKSPACE, "demo", markdown("demo"));
    await expect(
      manager.delete(
        new SkillDefinition({ name: "bundled", body: "b", source: SkillSource.BUNDLED }),
      ),
    ).rejects.toThrow("read-only");
    mkdirSync(path.join(root, "elsewhere"));
    await expect(
      manager.delete(
        new SkillDefinition({
          name: "demo",
          body: "b",
          source: SkillSource.WORKSPACE,
          slug: "demo",
          skillDir: path.join(root, "elsewhere"),
        }),
      ),
    ).rejects.toThrow("outside");
    const symlink = path.join(workspace, "linked");
    symlinkSync(path.join(root, "elsewhere"), symlink);
    await expect(
      manager.delete(
        new SkillDefinition({
          name: "linked",
          body: "b",
          source: SkillSource.WORKSPACE,
          slug: "linked",
          skillDir: symlink,
        }),
      ),
    ).rejects.toThrow("outside");
    await manager.delete(skill);
    expect(() => mkdirSync(path.join(workspace, "demo"))).not.toThrow();
    await expect(
      new SkillManager(undefined, undefined).delete(
        new SkillDefinition({
          name: "demo",
          body: "b",
          source: SkillSource.WORKSPACE,
          slug: "demo",
          skillDir: path.join(workspace, "demo"),
        }),
      ),
    ).rejects.toThrow("not configured");
  });

  it("installs one package per skill directory", async () => {
    const root = temporaryDir();
    const encoder = new TextEncoder();
    const manager = new SkillManager(undefined, path.join(root, "user"));
    const archive = rawZip([{ name: "demo/SKILL.md", content: encoder.encode(markdown("demo")) }]);
    await expect(manager.installArchive(undefined, "demo", archive)).rejects.toThrow(
      "not configured",
    );
    await expect(
      manager.installArchive(
        path.join(root, "user"),
        "demo",
        rawZip([{ name: "other/SKILL.md", content: encoder.encode(markdown("other")) }]),
      ),
    ).rejects.toThrow("another skill root");
    await manager.installArchive(path.join(root, "user"), "demo", archive);
    expect(() => readFileSync(path.join(root, "user", "demo", "SKILL.md"))).not.toThrow();
    await expect(manager.installArchive(path.join(root, "user"), "demo", archive)).rejects.toThrow(
      "already installed",
    );
  });
});

describe("SkillTools error branches", () => {
  const context = { sessionId: "session-1", flowId: "flow-1" } satisfies ToolExecutionContext;
  const call = (id: string, name: string, args: Record<string, unknown> = {}) =>
    ToolCall.fromWire({ id, name, arguments: args });

  it("reports unknown skills, missing clients and unknown deletions", async () => {
    const root = temporaryDir();
    const workspace = path.join(root, "workspace");
    const tools = new SkillTools(
      localToolsSupplier(workspace),
      new SkillManager(workspace, undefined),
    );
    expect((await tools.fetch(context, call("1", "skill_fetch"))).success).toBe(false);
    expect(
      (await tools.upload(context, call("2", "skill_upload", { name: "ghost" }))).success,
    ).toBe(false);
    expect((await tools.delete(context, call("3", "skill_delete", { name: "ghost" }))).error).toBe(
      "Unknown or unavailable skill",
    );
    expect(
      (
        await tools.create(
          context,
          call("4", "skill_create", { slug: "demo", content: markdown("demo") }),
        )
      ).success,
    ).toBe(true);
    expect((await tools.upload(context, call("5", "skill_upload", { name: "demo" }))).error).toBe(
      "Platform skill client is not configured",
    );
    const platformTools = new SkillTools(
      new SkillSupplier(
        new SkillRegistry([
          {
            source: SkillSource.PLATFORM,
            discover: () =>
              Promise.resolve({
                skills: [
                  new SkillDefinition({
                    name: "remote",
                    body: "b",
                    source: SkillSource.PLATFORM,
                    id: "remote-id",
                    slug: "remote",
                  }),
                ],
                diagnostics: [],
              }),
            load: (skill: SkillDefinition) => Promise.resolve(skill),
          },
        ]),
        new SkillSupplyPolicy(),
      ),
      new SkillManager(workspace, undefined, new RecordingClient() as unknown as SkillClient),
    );
    expect(
      (await platformTools.upload(context, call("6", "skill_upload", { name: "remote" }))).error,
    ).toBe("Only mutable local skills can be uploaded");
    expect(
      (await platformTools.delete(context, call("7", "skill_delete", { name: "remote" }))).success,
    ).toBe(true);
  });

  it("ignores non-string requested skill names", async () => {
    const root = temporaryDir();
    const workspace = path.join(root, "workspace");
    const tools = new SkillTools(
      localToolsSupplier(workspace),
      new SkillManager(workspace, undefined),
    );
    const result = await tools.list(
      { ...context, capabilities: { requestedSkillNames: ["demo", 42] } },
      call("1", "skill_list"),
    );
    expect(result.success).toBe(true);
    expect((result.result as { skills: unknown[] }).skills).toEqual([]);
  });
});

describe("skill providers", () => {
  it("applies filesystem limits, reports diagnostics and refuses symlinked roots", async () => {
    const root = temporaryDir();
    const skills = path.join(root, "skills");
    for (let index = 0; index < 3; index += 1) {
      localSkill(skills, `skill-${index}`);
    }
    mkdirSync(path.join(skills, "broken"));
    writeFileSync(path.join(skills, "broken", "SKILL.md"), "no frontmatter");
    const limited = new FileSystemSkillProvider(skills, SkillSource.WORKSPACE, {
      limits: { ...DEFAULT_SKILL_LIMITS, maxSkills: 2 },
    });
    const discovered = await limited.discover();
    expect(discovered.skills).toHaveLength(2);
    expect(discovered.diagnostics.join("\n")).toContain("invalid skill broken");
    const tiny = new FileSystemSkillProvider(skills, SkillSource.WORKSPACE, {
      limits: { ...DEFAULT_SKILL_LIMITS, maxEntries: 2 },
    });
    expect((await tiny.discover()).diagnostics.join("\n")).toContain("entry limit");
    const linked = path.join(root, "linked");
    symlinkSync(skills, linked);
    expect(
      (await new FileSystemSkillProvider(linked, SkillSource.WORKSPACE).discover()).skills,
    ).toEqual([]);
    expect(() => new FileSystemSkillProvider(skills, SkillSource.PLATFORM)).toThrow(RangeError);
  });

  it("reads bundled skill directories that are named explicitly", async () => {
    const root = temporaryDir();
    const skills = path.join(root, "skills");
    for (const name of ["alpha", "beta"]) {
      localSkill(skills, name);
    }
    mkdirSync(path.join(skills, "broken"));
    writeFileSync(path.join(skills, "broken", "SKILL.md"), "no frontmatter");
    mkdirSync(path.join(skills, "empty"));
    const provider = new BundledSkillProvider([skills]);
    const discovered = await provider.discover();
    expect(discovered.skills.map((skill) => skill.name)).toEqual(["alpha", "beta"]);
    expect(discovered.diagnostics.join("\n")).toContain("invalid skill broken");
    for (const skill of discovered.skills) {
      expect(await provider.load(skill)).toBe(skill);
    }
  });

  it("skips malformed platform listings, evicts expired cache entries and passes local skills through", async () => {
    const client = {
      calls: 0,
      async list(): Promise<unknown> {
        return {
          data: [
            { id: "p1", name: "demo", display_name: "Demo", risk_level: "elevated" },
            { id: "p2", name: "plain" },
            { name: "no-id" },
            "not-an-object",
          ],
        };
      },
      async getContent(): Promise<unknown> {
        client.calls += 1;
        return { data: { content: markdown("Demo", "platform body") } };
      },
    };
    const provider = new PlatformSkillProvider(client as unknown as SkillClient, {
      ttlSeconds: 0,
      cacheSize: 1,
    });
    const discovered = (await provider.discover(new SkillQuery({ flowId: "f", sessionId: "s" })))
      .skills;
    expect(discovered.map((skill) => skill.slug)).toEqual(["demo", "plain"]);
    expect(discovered[0]?.elevatedRisk).toBe(true);
    const query = new SkillQuery({ flowId: "f", sessionId: "s", availableTools: ["b", "a"] });
    expect((await provider.load(discovered[1]!, query)).body).toBe("platform body\n");
    expect(client.calls).toBe(1);
    expect((await provider.load(discovered[1]!, query)).body).toBe("platform body\n");
    expect(client.calls).toBe(2);
    const local = new SkillDefinition({ name: "local", body: "b", source: SkillSource.WORKSPACE });
    expect(await provider.load(local, query)).toBe(local);
    const empty = new PlatformSkillProvider({
      getContent: () => Promise.resolve({ content: "  " }),
    } as unknown as SkillClient);
    await expect(
      empty.load(
        new SkillDefinition({ name: "demo", body: "", source: SkillSource.PLATFORM, id: "p1" }),
        query,
      ),
    ).rejects.toThrow("empty");
  });
});
