import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";

import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { rawZip } from "../support/zip.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgentSession,
  ChatRequest,
  FileSystemSkillProvider,
  PlatformSkillProvider,
  SkillDefinition,
  SkillDocumentParser,
  SkillError,
  SkillManager,
  SkillQuery,
  SkillRegistry,
  SkillSelection,
  SkillSource,
  SkillSupplier,
  SkillSupplyPolicy,
  type SkillSupplySnapshot,
  SkillSynchronizer,
  SkillSyncMode,
  SkillSyncStatus,
  SkillTools,
  TaiyiAgent,
  ToolCall,
  type ClientSkillPackage,
  inspectSkillArchive,
  validateSkillPackagePayloads,
} from "../../src/index.js";
import type { SkillClient } from "../../src/transport/capabilities.js";
import type { ToolExecutionContext } from "../../src/plugins/manager.js";

function markdown(name: string, body = "body", extra = ""): string {
  return `---\nname: ${name}\ndescription: ${name} description\n${extra}---\n${body}\n`;
}

function writeSkill(root: string, name: string, body: string, extra = ""): string {
  const directory = path.join(root, name);
  mkdirSync(directory, { recursive: true });
  const document = path.join(directory, "SKILL.md");
  writeFileSync(document, markdown(name, body, extra));
  return document;
}

function query(tools?: Iterable<string>): SkillQuery {
  return new SkillQuery({ flowId: "flow-1", sessionId: "session-1", availableTools: tools });
}

function packagesBySource(snapshot: SkillSupplySnapshot, source: string): ClientSkillPackage {
  const pkg = snapshot.packages.find((item) => item.packageName === `taiyiflow-${source}`);
  if (!pkg) {
    throw new Error(`missing package ${source}`);
  }
  return pkg;
}

const temporary: string[] = [];
const agents: TaiyiAgent[] = [];

function temporaryDir(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "taiyiflow-skills-"));
  temporary.push(directory);
  return directory;
}

function localSupplier(root: string): SkillSupplier {
  return new SkillSupplier(
    new SkillRegistry([new FileSystemSkillProvider(root, SkillSource.WORKSPACE)]),
    SkillSupplyPolicy.localOnly(),
  );
}

afterEach(async () => {
  await Promise.all(agents.splice(0).map((agent) => agent.close()));
  temporary.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true }));
});

describe("SkillDocumentParser", () => {
  it("reads the frontmatter and checks only environment names", () => {
    const previous = process.env["SKILL_TEST_SECRET"];
    process.env["SKILL_TEST_SECRET"] = "do-not-export-this-value";
    try {
      const parsed = new SkillDocumentParser().parse(
        markdown(
          "demo",
          "# Heading\n\nUseful instructions",
          "prerequisites: [python]\nfiles:\n  - path: assets/example.txt\n    description: example\nmetadata:\n  requires_env: [SKILL_TEST_SECRET, SKILL_TEST_MISSING]\n",
        ),
        { source: SkillSource.WORKSPACE },
      );
      expect(parsed.summary).toBe("Heading");
      expect(parsed.files[0]?.path).toBe("assets/example.txt");
      expect(parsed.missingEnvironment()).toEqual(["SKILL_TEST_MISSING"]);
      expect(JSON.stringify(parsed.missingEnvironment())).not.toContain("do-not-export-this-value");
    } finally {
      if (previous === undefined) {
        delete process.env["SKILL_TEST_SECRET"];
      } else {
        process.env["SKILL_TEST_SECRET"] = previous;
      }
    }
  });

  it("rejects invalid documents", () => {
    const parser = new SkillDocumentParser();
    const invalid = [
      "no frontmatter",
      "---\nname: demo\n---\n",
      markdown("demo", "body", "files: [../secret.txt]\n"),
      markdown("demo", "body", "files: [.hidden/secret.txt]\n"),
      markdown("demo", "body", "files: [C:/secret.txt]\n"),
    ];
    for (const document of invalid) {
      expect(() => parser.parse(document, { source: SkillSource.WORKSPACE })).toThrow(RangeError);
    }
    expect(() =>
      parser.parse(markdown("demo", "body", "description: " + "x".repeat(4001) + "\n"), {
        source: SkillSource.WORKSPACE,
      }),
    ).toThrow("Skill text is too long");
    // yaml recovers a truncated flow collection, but a dangling anchor is a parse error.
    expect(() =>
      parser.parse("---\nname: [\n---\nbody", { source: SkillSource.WORKSPACE }),
    ).toThrow(RangeError);
    expect(() =>
      parser.parse("---\nx: *missing\n---\nbody", { source: SkillSource.WORKSPACE }),
    ).toThrow("Unable to parse SKILL.md frontmatter");
    expect(() =>
      parser.parse("---\nmetadata: " + "[".repeat(20) + "]".repeat(20) + "\n---\nbody", {
        source: SkillSource.WORKSPACE,
      }),
    ).toThrow("YAML structure is too complex");
  });
});

describe("SkillSupplier", () => {
  it("prefers workspace over user and supplies full text only when requested", async () => {
    const root = temporaryDir();
    const workspace = path.join(root, "workspace");
    const user = path.join(root, "user");
    writeSkill(workspace, "shared", "workspace full body");
    writeSkill(user, "shared", "user shadowed body");
    writeSkill(user, "other", "other full body");
    const supplier = new SkillSupplier(
      new SkillRegistry([
        new FileSystemSkillProvider(user, SkillSource.USER),
        new FileSystemSkillProvider(workspace, SkillSource.WORKSPACE),
      ]),
      SkillSupplyPolicy.localOnly(),
    );
    const snapshot = await supplier.supply(
      query(),
      new SkillSelection({ requestedNames: ["shared"], defaultNames: ["missing-default"] }),
    );
    const shared = packagesBySource(snapshot, "workspace").skills[0]!;
    const other = packagesBySource(snapshot, "user").skills[0]!;
    expect(shared.content).toBe("workspace full body\n");
    expect(shared.summaryOnly).toBe(false);
    expect(other.slug).toBe("other");
    expect(other.content).toBe("other full body");
    expect(other.summaryOnly).toBe(true);
    expect(snapshot.requestedSkillNames.slice(0, 2)).toEqual(["shared", "other"]);
    expect(snapshot.requestedSkillNames).toContain("missing-default");
    const subset = snapshot.subset(["shared"]);
    expect(subset.packages).toHaveLength(1);
    expect(subset.requestedSkillNames).toEqual(["shared"]);
  });

  it("filters by request type, browser tools and the allowed-skill list", async () => {
    const root = temporaryDir();
    const skills = path.join(root, "skills");
    writeSkill(skills, "ask-only", "ask body", "metadata:\n  request_type: ask\n");
    writeSkill(skills, "browser", "browser body", "category: browser\n");
    writeSkill(skills, "ordinary", "ordinary body");
    const supplier = localSupplier(skills);
    const names = async (tools?: Iterable<string>, selection = new SkillSelection()) =>
      (await supplier.visibleSkills(query(tools), selection)).map((item) => item.slug);
    expect(await names([])).toEqual(["ordinary"]);
    const browser = ["taiyiflow-in-chrome__read_text"];
    expect(await names(browser)).toEqual(["browser", "ordinary"]);
    expect(await names(browser, new SkillSelection({ allowedSkills: ["ordinary"] }))).toEqual([
      "ordinary",
    ]);
  });

  it("hides whiteboard skills unless an active whiteboard tool is available", async () => {
    const root = temporaryDir();
    writeSkill(root, "board", "body", "metadata:\n  tool_category: whiteboard\n");
    writeSkill(root, "plain", "body");
    writeSkill(root, "fallback", "body", "category: Whiteboard\n");
    writeSkill(
      root,
      "override",
      "body",
      "category: browser\nmetadata:\n  tool_category: whiteboard\n",
    );
    const supplier = localSupplier(root);
    const names = async (tools?: Iterable<string>) =>
      (await supplier.visibleSkills(query(tools), new SkillSelection())).map((item) => item.name);
    expect(await names()).toEqual(["board", "fallback", "override", "plain"]);
    expect(await names(["whiteboard_open"])).toEqual(["plain"]);
    expect(await names(["whiteboard_draw"])).toEqual(["board", "fallback", "override", "plain"]);
    expect(await names(["taiyiflow-in-chrome__navigate"])).toEqual(["plain"]);
  });

  it("reports content that cannot be loaded as a SkillError", async () => {
    const unloadable = {
      source: SkillSource.WORKSPACE,
      discover: () =>
        Promise.resolve({
          skills: [new SkillDefinition({ name: "demo", body: "", source: SkillSource.WORKSPACE })],
          diagnostics: [],
        }),
      load: () => Promise.reject(new Error("disk")),
    };
    const supplier = new SkillSupplier(
      new SkillRegistry([unloadable]),
      SkillSupplyPolicy.localOnly(),
    );
    const selection = new SkillSelection();
    expect((await supplier.find(query(), selection, "demo"))?.key).toBe("demo");
    await expect(supplier.fetch(query(), selection, "demo")).rejects.toBeInstanceOf(SkillError);
    await expect(supplier.fetch(query(), selection, "demo")).rejects.toThrow(
      "Unable to load skill content",
    );
    const empty = new SkillSupplier(
      new SkillRegistry([
        { ...unloadable, load: (skill: SkillDefinition) => Promise.resolve(skill) },
      ]),
      SkillSupplyPolicy.localOnly(),
    );
    await expect(empty.fetch(query(), selection, "demo")).rejects.toThrow(
      "Skill content is unavailable",
    );
  });

  it("finds and fetches skills, and respects a disabled local supply", async () => {
    const root = temporaryDir();
    writeSkill(path.join(root, "skills"), "demo", "body");
    const supplier = localSupplier(path.join(root, "skills"));
    const selection = new SkillSelection();
    const disabled = new SkillSelection({ localSupplyEnabled: false });
    expect(await supplier.find(query(), selection, "ghost")).toBeUndefined();
    expect(await supplier.fetch(query(), selection, "ghost")).toBeUndefined();
    expect((await supplier.find(query(), selection, "demo"))?.slug).toBe("demo");
    expect((await supplier.fetch(query(), selection, "demo"))?.body).toBe("body\n");
    expect(await supplier.find(query(), disabled, "demo")).toBeUndefined();
    expect(await supplier.fetch(query(), disabled, "demo")).toBeUndefined();
    expect(await supplier.visibleSkills(query(), disabled)).toEqual([]);
    expect((await supplier.supply(query(), disabled)).packages).toEqual([]);
  });
});

describe("PlatformSkillProvider", () => {
  class PlatformClient {
    contentCalls = 0;
    contexts: Record<string, unknown>[] = [];
    started: (() => void) | undefined;
    gate: Promise<void> = Promise.resolve();

    async list(init: { context?: Record<string, unknown> }): Promise<unknown> {
      this.contexts.push({ ...(init.context ?? {}) });
      return [
        {
          id: "platform-id",
          name: "platform-skill",
          display_name: "Platform Skill",
          summary: "platform summary",
          version: "v1",
        },
      ];
    }

    async getContent(
      _skillId: string,
      init: { context?: Record<string, unknown> },
    ): Promise<unknown> {
      this.contentCalls += 1;
      this.contexts.push({ ...(init.context ?? {}) });
      this.started?.();
      await this.gate;
      return { content: markdown("Platform Skill", "platform full body") };
    }
  }

  it("caches content per session and loads a skill once at a time", async () => {
    const client = new PlatformClient();
    let started!: () => void;
    let finish!: () => void;
    const wasStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    client.started = started;
    client.gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const provider = new PlatformSkillProvider(client as unknown as SkillClient);
    const first = (await provider.discover(query())).skills[0]!;
    const pending = provider.load(first, query());
    await wasStarted;
    const same = provider.load(first, query());
    finish();
    const loaded = await pending;
    expect(loaded.body).toBe("platform full body\n");
    expect((await same).body).toBe(loaded.body);
    expect(client.contentCalls).toBe(1);
    await provider.load(first, query());
    expect(client.contentCalls).toBe(1);
    await provider.load(
      first,
      new SkillQuery({ flowId: "flow-1", sessionId: "session-2", availableTools: ["b", "a"] }),
    );
    expect(client.contentCalls).toBe(2);
    expect(client.contexts[0]?.["allow_elevated_risk"]).toBe(false);
    expect(client.contexts[1]?.["format"]).toBe("content");
    expect(client.contexts[2]?.["available_tools"]).toBe("a,b");
  });

  it("tolerates a platform failure or raises it, as configured", async () => {
    const broken = {
      source: SkillSource.PLATFORM,
      discover: () => Promise.reject(new Error("down")),
      load: (skill: SkillDefinition) => Promise.resolve(skill),
    };
    const registry = new SkillRegistry([broken]);
    const tolerant = await registry.discover(query(), {
      includePlatform: true,
      toleratePlatformFailure: true,
    });
    expect(tolerant.diagnostics).toEqual(["platform: discovery unavailable"]);
    await expect(
      registry.discover(query(), { includePlatform: true, toleratePlatformFailure: false }),
    ).rejects.toThrow("Unable to discover platform skills");
    const skipped = await registry.discover(query(), {
      includePlatform: false,
      toleratePlatformFailure: false,
    });
    expect(skipped.skills).toEqual([]);
  });
});

describe("TaiyiAgent skill supply", () => {
  it("snapshots the skill packages on a new start and replays them on recovery", async () => {
    const root = temporaryDir();
    const document = writeSkill(path.join(root, "skills"), "demo", "original body");
    const agent = new TaiyiAgent({
      baseUrl: "https://example.invalid",
      flowId: "flow-1",
      apiKey: "test-key",
      enableBuiltinTools: false,
      skillSupplier: localSupplier(path.join(root, "skills")),
    });
    agents.push(agent);
    expect(agent.plugins.getDefinition("skill_list")).toBeUndefined();
    const session = agent.createSession({ sessionId: "session-1" }) as AgentSession;
    const request = ChatRequest.fromWire({
      input_value: "hello",
      session_id: "session-1",
      execution_mode: "start",
      requested_skill_names: ["demo"],
    });
    session.runContext.begin(request);
    await agent.prepareToolSupply(session, request);
    const packages = request.clientSkillPackages as Record<string, unknown>[];
    expect(packages[0]?.["skills"]).toMatchObject([{ name: "demo", content: "original body\n" }]);
    writeFileSync(document, markdown("demo", "changed body"));
    const recovery = ChatRequest.fromWire({ session_id: "session-1", execution_mode: "attach" });
    await agent.prepareToolSupply(session, recovery);
    expect(recovery.clientSkillPackages).toEqual(packages);
    expect(recovery.requestedSkillNames).toEqual(["demo"]);
  });

  it("registers the skill tools only when a supplier and a manager are configured", () => {
    const options = {
      baseUrl: "https://example.invalid",
      flowId: "flow-1",
      apiKey: "test-key",
      enableBuiltinTools: false,
    } as const;
    const root = temporaryDir();
    const configured = new TaiyiAgent({
      ...options,
      skillSupplier: localSupplier(root),
      skillManager: new SkillManager(path.join(root, "workspace"), undefined),
      defaultSkillNames: ["demo"],
    });
    agents.push(configured);
    for (const name of [
      "skill_list",
      "skill_fetch",
      "skill_create",
      "skill_upload",
      "skill_delete",
    ]) {
      expect(configured.plugins.getDefinition(name)?.name).toBe(name);
    }
    const partial = new TaiyiAgent({ ...options, skillSupplier: localSupplier(root) });
    agents.push(partial);
    expect(partial.plugins.getDefinition("skill_list")).toBeUndefined();
  });

  it("validates caller-supplied skill packages before they are sent", async () => {
    const agent = new TaiyiAgent({
      baseUrl: "https://example.invalid",
      flowId: "flow-1",
      apiKey: "test-key",
      enableBuiltinTools: false,
    });
    agents.push(agent);
    const session = agent.createSession({ sessionId: "session-1" }) as AgentSession;
    const request = ChatRequest.fromWire({
      input_value: "hello",
      client_skill_packages: [
        {
          package_name: "taiyiflow-workspace",
          root_dir: "/private/host",
          skills: [{ name: "demo" }],
        },
      ],
    });
    session.runContext.begin(request);
    await expect(agent.prepareToolSupply(session, request)).rejects.toThrow(
      "Invalid client skill package",
    );
    expect(() =>
      validateSkillPackagePayloads([
        { package_name: "x", skills: [{ name: "d", skill_dir: "../up" }] },
      ]),
    ).toThrow("Invalid skill path");
    validateSkillPackagePayloads([
      {
        package_name: "taiyiflow-workspace",
        skills: [{ name: "demo", slug: "demo", content: "body" }],
      },
    ]);
  });
});

function zipBytes(entries: readonly [string, Uint8Array, number?][]): Uint8Array {
  const zip = new AdmZip();
  for (const [name, content, mode] of entries) {
    const entry = zip.addFile(name, Buffer.from(content));
    entry.header.method = 8;
    if (mode !== undefined) {
      entry.header.attr = (mode << 16) >>> 0;
    }
  }
  return zip.toBuffer();
}

const encoder = new TextEncoder();

describe("SkillTools", () => {
  const context = { sessionId: "session-1", flowId: "flow-1" } satisfies ToolExecutionContext;
  const call = (id: string, name: string, args: Record<string, unknown> = {}) =>
    ToolCall.fromWire({ id, name, arguments: args });

  it("manages local skills without exposing environment values", async () => {
    const root = temporaryDir();
    const previous = process.env["SKILL_TOOL_SECRET"];
    process.env["SKILL_TOOL_SECRET"] = "secret-value-that-must-not-leak";
    try {
      const workspace = path.join(root, "workspace");
      const manager = new SkillManager(workspace, path.join(root, "user"));
      const tools = new SkillTools(localSupplier(workspace), manager);
      const created = await tools.create(
        context,
        call("create", "skill_create", {
          slug: "demo",
          content: markdown(
            "demo",
            "tool body",
            "files: [notes.txt]\nmetadata:\n  requires_env: [SKILL_TOOL_SECRET, MISSING_SKILL_TOKEN]\n",
          ),
        }),
      );
      expect(created.success).toBe(true);
      writeFileSync(path.join(workspace, "demo", "notes.txt"), "declared notes");
      const listed = await tools.list(context, call("list", "skill_list"));
      expect((listed.result as { skills: { missing_env: string[] }[] }).skills[0]).toMatchObject({
        missing_env: ["MISSING_SKILL_TOKEN"],
        read_only: false,
        source: "workspace",
      });
      expect(JSON.stringify(listed.result)).not.toContain("secret-value-that-must-not-leak");
      const fetched = await tools.fetch(
        context,
        call("fetch", "skill_fetch", { name: "demo", file: "notes.txt" }),
      );
      expect(fetched.result).toMatchObject({ content: "declared notes", file: "notes.txt" });
      const deleted = await tools.delete(context, call("delete", "skill_delete", { name: "demo" }));
      expect(deleted.success).toBe(true);
      expect(deleted.result).toEqual({ deleted: true, name: "demo", source: "workspace" });
    } finally {
      if (previous === undefined) {
        delete process.env["SKILL_TOOL_SECRET"];
      } else {
        process.env["SKILL_TOOL_SECRET"] = previous;
      }
    }
  });

  it("resolves identifiers by skill_dir, then slug, then name", async () => {
    const root = temporaryDir();
    const workspace = path.join(root, "workspace");
    const tools = new SkillTools(
      localSupplier(workspace),
      new SkillManager(workspace, path.join(root, "user")),
    );
    writeSkill(workspace, "alpha-dir", "alpha body", 'name: "Alpha Skill"\n');
    writeSkill(workspace, "beta-dir", "beta body", 'name: "Beta Skill"\n');
    const byDir = await tools.fetch(
      context,
      call("1", "skill_fetch", { skill_dir: "alpha-dir", slug: "beta-dir", name: "Beta Skill" }),
    );
    expect(byDir.result).toMatchObject({ content: "alpha body\n", is_summary: false });
    const bySlug = await tools.fetch(
      context,
      call("2", "skill_fetch", { slug: "BETA-DIR", name: "Alpha Skill" }),
    );
    expect(bySlug.result).toMatchObject({ content: "beta body\n" });
    expect(
      (await tools.fetch(context, call("3", "skill_fetch", { name: "Alpha Skill" }))).success,
    ).toBe(true);
    expect((await tools.fetch(context, call("4", "skill_fetch"))).success).toBe(false);
    expect((await tools.fetch(context, call("5", "skill_fetch", { name: "ghost" }))).error).toBe(
      "Unknown or unavailable skill",
    );
  });

  it("derives the directory slug from a friendly name and controls overwriting", async () => {
    const root = temporaryDir();
    const workspace = path.join(root, "workspace");
    const tools = new SkillTools(
      localSupplier(workspace),
      new SkillManager(workspace, path.join(root, "user")),
    );
    const created = await tools.create(
      context,
      call("1", "skill_create", {
        name: "AI Deploy Helper",
        content: markdown("AI Deploy Helper"),
      }),
    );
    expect(created.result).toMatchObject({
      created: true,
      name: "ai-deploy-helper",
      display_name: "AI Deploy Helper",
      overwritten: false,
      scope: "workspace",
    });
    const chinese = await tools.create(
      context,
      call("2", "skill_create", { name: "代码审查助手", content: markdown("代码审查助手") }),
    );
    const digest = (chinese.result as { name: string }).name;
    expect(digest).toMatch(/^skill-[0-9a-f]{12}$/);
    const again = await tools.create(
      context,
      call("3", "skill_create", { name: "代码审查助手", content: markdown("代码审查助手") }),
    );
    expect(again.error).toContain("already exists");

    const arguments_ = { slug: "demo", content: markdown("demo", "original") };
    expect((await tools.create(context, call("4", "skill_create", arguments_))).success).toBe(true);
    expect(
      (
        await tools.create(
          context,
          call("5", "skill_create", { slug: "demo", content: markdown("demo", "updated") }),
        )
      ).success,
    ).toBe(false);
    const replaced = await tools.create(
      context,
      call("6", "skill_create", {
        slug: "demo",
        content: markdown("demo", "updated"),
        overwrite: true,
      }),
    );
    expect(replaced.result).toMatchObject({ overwritten: true });
    expect(
      (await tools.fetch(context, call("7", "skill_fetch", { name: "demo" }))).result,
    ).toMatchObject({ content: "updated" });
  });

  it("reports invalid input and platform client problems as failed results", async () => {
    const root = temporaryDir();
    const workspace = path.join(root, "workspace");
    const tools = new SkillTools(
      localSupplier(workspace),
      new SkillManager(workspace, path.join(root, "user")),
    );
    const withoutFlow = await tools.list({ sessionId: "session-1" }, call("1", "skill_list"));
    expect(withoutFlow.error).toContain("flow context");
    expect(
      (
        await tools.create(
          context,
          call("2", "skill_create", { slug: "demo", content: "x", scope: "platform" }),
        )
      ).error,
    ).toBe("Invalid skill scope");
    expect(
      (await tools.create(context, call("3", "skill_create", { content: "no name" }))).error,
    ).toBe("Missing 'slug' or frontmatter name");
    await tools.create(
      context,
      call("4", "skill_create", { slug: "demo", content: markdown("demo") }),
    );
    expect(
      (await tools.fetch(context, call("5", "skill_fetch", { name: "demo", file: 42 }))).error,
    ).toBe("Invalid skill file");
    expect(
      (await tools.upload(context, call("6", "skill_upload", { name: "demo", display_name: "  " })))
        .error,
    ).toBe("Invalid display_name");
    expect((await tools.upload(context, call("7", "skill_upload", { name: "demo" }))).error).toBe(
      "Platform skill client is not configured",
    );
    const listed = await tools.list(
      { ...context, capabilities: { requestedSkillNames: ["demo", 42] } },
      call("8", "skill_list"),
    );
    expect(listed.success).toBe(true);
  });

  it("uploads display metadata and refuses read-only sources", async () => {
    const root = temporaryDir();
    const workspace = path.join(root, "workspace");
    const uploads: Record<string, unknown>[] = [];
    const client = {
      uploadArchive: (init: Record<string, unknown>) => {
        uploads.push(init);
        return Promise.resolve({ id: "platform-id" });
      },
    } as unknown as SkillClient;
    const tools = new SkillTools(
      localSupplier(workspace),
      new SkillManager(workspace, undefined, client),
    );
    writeSkill(workspace, "upload-demo", "Upload Demo");
    const uploaded = await tools.upload(
      context,
      call("1", "skill_upload", {
        skill_dir: "upload-demo",
        display_name: "展示名称",
        summary: "上传摘要",
        version: "2.1.0",
      }),
    );
    expect(uploaded.result).toMatchObject({
      uploaded: true,
      id: "platform-id",
      name: "upload-demo",
    });
    expect(uploads[0]).toMatchObject({
      name: "upload-demo",
      displayName: "展示名称",
      summary: "上传摘要",
      version: "2.1.0",
      filename: "upload-demo.zip",
    });
    const entries = await inspectSkillArchive(uploads[0]?.["zipContent"] as Uint8Array);
    expect([...entries.keys()]).toEqual(["upload-demo/SKILL.md"]);
  });
});

describe("skill archive install", () => {
  it("installs a validated package and reports the installation to the platform", async () => {
    const root = temporaryDir();
    const archive = zipBytes([
      ["demo/SKILL.md", encoder.encode(markdown("demo", "archived body"))],
      ["demo/notes.txt", encoder.encode("notes")],
    ]);
    expect((await inspectSkillArchive(archive)).get("demo/notes.txt")).toEqual(
      encoder.encode("notes"),
    );
    const installations: Record<string, unknown>[] = [];
    const client = {
      reportInstallation: (report: Record<string, unknown>) => {
        installations.push(report);
        return Promise.resolve({});
      },
    } as unknown as SkillClient;
    const synchronizer = new SkillSynchronizer(
      client,
      path.join(root, "user"),
      SkillSyncMode.CONFIRM,
    );
    const skill = new SkillDefinition({
      name: "demo",
      body: "b",
      source: SkillSource.PLATFORM,
      id: "pid",
      slug: "demo",
    });
    expect(await synchronizer.install(skill, archive)).toBe(SkillSyncStatus.CONFIRMATION_REQUIRED);
    const approving = new SkillSynchronizer(
      client,
      path.join(root, "user"),
      SkillSyncMode.CONFIRM,
      () => true,
    );
    expect(await approving.install(skill, archive)).toBe(SkillSyncStatus.INSTALLED);
    expect(installations[0]).toEqual({
      skill_package_id: "pid",
      install_source: "node-sdk",
      client_platform: "node",
    });
  });

  it("rejects unsafe entries, links and expanding archives", async () => {
    const hostile = (entry: string, mode?: number) =>
      rawZip([
        { name: "demo/SKILL.md", content: encoder.encode(markdown("demo", "body")) },
        { name: entry, content: encoder.encode("bad"), mode },
      ]);
    for (const [entry, message] of [
      ["../SKILL.md", "Unsafe skill archive path"],
      ["demo/../escape.txt", "Unsafe skill archive path"],
      ["demo\\escape.txt", "Unsafe skill archive path"],
      ["demo/.hidden.txt", "Hidden skill archive entries are forbidden"],
      ["demo/executable.exe", "Unsupported skill archive file type"],
    ] as const) {
      await expect(inspectSkillArchive(hostile(entry))).rejects.toThrow(message);
    }
    const symlink = hostile("demo/link.txt", 0o120777);
    await expect(inspectSkillArchive(symlink)).rejects.toThrow("Archive links are forbidden");
    const incompressible = randomBytes(1_000_000);
    await expect(
      inspectSkillArchive(
        rawZip([
          { name: "demo/SKILL.md", content: encoder.encode(markdown("demo", "body")) },
          ...Array.from({ length: 5 }, (_, index) => ({
            name: `demo/blob-${index}.txt`,
            content: incompressible,
          })),
        ]),
      ),
    ).rejects.toThrow("Skill archive exceeds expansion limits");
    await expect(
      inspectSkillArchive(rawZip([{ name: "demo/blob.txt", content: randomBytes(1_000_001) }])),
    ).rejects.toThrow("Skill archive entry is too large");
    await expect(
      inspectSkillArchive(zipBytes([["demo/notes.txt", encoder.encode("notes")]])),
    ).rejects.toThrow("one SKILL.md");
    await expect(inspectSkillArchive(new Uint8Array())).rejects.toThrow(
      "Invalid skill archive size",
    );
    await expect(inspectSkillArchive(encoder.encode("not-a-zip"))).rejects.toThrow(
      "Invalid skill archive",
    );
  });

  it("is disabled by default and rejects elevated-risk skills", async () => {
    const root = temporaryDir();
    const synchronizer = new SkillSynchronizer(undefined, path.join(root, "user"));
    const skill = new SkillDefinition({ name: "demo", body: "body", source: SkillSource.PLATFORM });
    expect(await synchronizer.install(skill, new Uint8Array())).toBe(SkillSyncStatus.DISABLED);
    const automatic = new SkillSynchronizer(undefined, path.join(root, "user"), SkillSyncMode.AUTO);
    expect(await automatic.install(skill.with({ elevatedRisk: true }), new Uint8Array())).toBe(
      SkillSyncStatus.REJECTED,
    );
  });
});
