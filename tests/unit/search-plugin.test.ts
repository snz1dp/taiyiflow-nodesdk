import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ToolCall } from "../../src/models/tool.js";
import { PluginManager } from "../../src/plugins/manager.js";
import { SearchPlugin } from "../../src/plugins/search.js";

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "taiyiflow-search-")));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Match {
  path: string;
  relative_path: string;
  line: number;
  text: string;
}

interface SearchData {
  root: string;
  engine: string;
  output_mode: string;
  total_matches: number;
  count: number;
  offset: number;
  has_more: boolean;
  matches: Match[];
  files: { relative_path: string; count: number }[];
}

function call(arguments_: Record<string, unknown>, name = "search_files"): ToolCall {
  return ToolCall.fromWire({ id: "call-1", name, arguments: arguments_ });
}

function write(relative: string, content: string | Buffer): void {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function makeTree(): void {
  write("src/app.py", "Alpha\nbeta\nALPHA again\n");
  write("src/util.js", "alpha js\n");
  write("readme.md", "alpha root\n");
  write("node_modules/dep.py", "alpha hidden\n");
  write(".git/config", "alpha git\n");
  write(".hidden.txt", "alpha dotfile\n");
  write(".snz1dp/shot.png", "alpha shot\n");
}

async function searchFiles(plugin: SearchPlugin, arguments_: Record<string, unknown>) {
  const result = await plugin.searchFiles(call(arguments_));
  expect(result.success, result.error).toBe(true);
  return result.result as SearchData;
}

const paths = (data: SearchData): string[] => data["matches"].map((item: Match) => item["path"]);

describe("SearchPlugin search_files", () => {
  it("(test_search_files: test_literal_search_defaults_and_content_shape) defaults to literal content output", async () => {
    makeTree();
    const data = await searchFiles(new SearchPlugin(root), { pattern: "Alpha" });
    expect(data).toMatchObject({
      root: ".",
      engine: "node",
      output_mode: "content",
      total_matches: 1,
      count: 1,
      offset: 0,
      has_more: false,
    });
    expect(data["matches"]).toEqual([
      { path: "src/app.py", relative_path: "src/app.py", line: 1, text: "Alpha" },
    ]);
  });

  it("(test_search_files: test_case_insensitive_and_regexp_modes) supports case and regexp modes", async () => {
    makeTree();
    const plugin = new SearchPlugin(root);
    expect(
      (await searchFiles(plugin, { pattern: "alpha", caseSensitive: false }))["total_matches"],
    ).toBe(4);
    expect(
      (await searchFiles(plugin, { pattern: "ALPHA|beta", isRegexp: true }))["total_matches"],
    ).toBe(2);
    expect((await searchFiles(plugin, { pattern: "a.b" }))["total_matches"]).toBe(0);
    write("dots.txt", "a.b\naxb\n");
    expect((await searchFiles(plugin, { pattern: "a.b" }))["total_matches"]).toBe(1);
    expect((await searchFiles(plugin, { pattern: "a.b", isRegexp: true }))["total_matches"]).toBe(
      2,
    );
  });

  it("(test_search_files: test_output_modes_and_subdirectory_root) supports output modes and a scoped root", async () => {
    makeTree();
    const plugin = new SearchPlugin(root);
    const files = await searchFiles(plugin, {
      pattern: "alpha",
      caseSensitive: false,
      outputMode: "files_with_matches",
    });
    expect(files["files"]).toEqual([
      { relative_path: "readme.md", count: 1 },
      { relative_path: "src/app.py", count: 2 },
      { relative_path: "src/util.js", count: 1 },
    ]);
    expect(files["count"]).toBe(3);
    expect(files["total_matches"]).toBe(4);
    const count = await searchFiles(plugin, {
      pattern: "alpha",
      caseSensitive: false,
      outputMode: "count",
    });
    expect(count["matches"]).toEqual([]);
    expect(count["count"]).toBe(4);
    expect(
      (await searchFiles(plugin, { pattern: "alpha", outputMode: "bogus" }))["output_mode"],
    ).toBe("content");

    const scoped = await searchFiles(plugin, {
      pattern: "alpha",
      caseSensitive: false,
      path: "src",
    });
    expect(scoped["root"]).toBe("src");
    expect(scoped["total_matches"]).toBe(3);
    expect(scoped["matches"][0]).toMatchObject({ path: "src/app.py", relative_path: "app.py" });

    const single = await searchFiles(plugin, { pattern: "Alpha", path: "src/app.py" });
    expect(single["total_matches"]).toBe(1);
    expect(single["matches"][0]?.["relative_path"]).toBe("app.py");
  });

  it("(test_search_files: test_offset_window_and_max_results_cap) pages with offset and caps results", async () => {
    write("many.txt", "hit\n".repeat(250));
    const plugin = new SearchPlugin(root);
    const window = await searchFiles(plugin, { pattern: "hit", maxResults: 10, offset: 5 });
    expect(window).toMatchObject({ count: 10, offset: 5, has_more: true, total_matches: 15 });
    expect(window["matches"].map((item: Match) => item["line"])).toEqual(
      Array.from({ length: 10 }, (_, i) => i + 6),
    );

    const capped = await searchFiles(plugin, { pattern: "hit", maxResults: 500 });
    expect(capped).toMatchObject({ count: 200, has_more: true, total_matches: 200 });
    expect((await searchFiles(plugin, { pattern: "hit", maxResults: 0 }))["count"]).toBe(200);
    expect((await searchFiles(plugin, { pattern: "hit", maxResults: 250 }))["count"]).toBe(200);

    write("few.txt", "hit\n".repeat(3));
    const small = await searchFiles(plugin, { pattern: "hit", path: "few.txt", maxResults: 3 });
    expect(small["has_more"]).toBe(true);
    expect(small["total_matches"]).toBe(3);
  });

  it("(test_search_files: test_files_mode_window_stops_at_max_results) stops the files window at the cap", async () => {
    for (let index = 0; index < 5; index += 1) {
      write(`f${index}.txt`, "hit\nhit\n");
    }
    const plugin = new SearchPlugin(root);
    const result = await searchFiles(plugin, {
      pattern: "hit",
      outputMode: "files_with_matches",
      maxResults: 2,
    });
    expect(result).toMatchObject({ count: 2, total_matches: 4 });
    expect(result["files"].map((item) => item["relative_path"])).toEqual(["f0.txt", "f1.txt"]);
    expect((await searchFiles(plugin, { pattern: "hit", outputMode: "count" }))["count"]).toBe(10);
  });

  it("(test_search_files: test_skip_dirs_hidden_binary_and_nul_probes) skips hidden, binary and NUL files", async () => {
    makeTree();
    write("image.png", "alpha png\n");
    write("nul.txt", Buffer.from("alpha\0binary\n"));
    write(
      "late-nul.txt",
      Buffer.concat([Buffer.from("alpha line\n"), Buffer.alloc(600, "x"), Buffer.from([0])]),
    );
    write("invalid.txt", Buffer.from([0xff, 0xfe, 0x61, 0x6c, 0x70, 0x68, 0x61, 0x0a]));
    const plugin = new SearchPlugin(root);
    const result = await searchFiles(plugin, { pattern: "alpha", caseSensitive: false });
    expect(new Set(paths(result))).toEqual(
      new Set(["readme.md", "src/app.py", "src/util.js", "late-nul.txt"]),
    );

    const hidden = await searchFiles(plugin, {
      pattern: "alpha",
      caseSensitive: false,
      includeHidden: true,
    });
    const found = new Set(paths(hidden));
    expect(found.has(".hidden.txt")).toBe(true);
    for (const skipped of [
      "node_modules/dep.py",
      ".git/config",
      ".snz1dp/shot.png",
      "image.png",
      "nul.txt",
    ]) {
      expect(found.has(skipped)).toBe(false);
    }
  });

  it("(test_search_files: test_symlinks_are_not_followed_and_sandbox_is_enforced) confines the search", async () => {
    const workspace = path.join(root, "ws");
    const outside = path.join(root, "outside");
    mkdirSync(workspace);
    mkdirSync(outside);
    write("outside/secret.txt", "alpha secret\n");
    write("ws/real.txt", "alpha real\n");
    symlinkSync(path.join(outside, "secret.txt"), path.join(workspace, "link.txt"));
    symlinkSync(outside, path.join(workspace, "linkdir"), "dir");
    const plugin = new SearchPlugin(workspace);
    expect(new Set(paths(await searchFiles(plugin, { pattern: "alpha" })))).toEqual(
      new Set(["real.txt"]),
    );
    const escape = await plugin.searchFiles(call({ pattern: "alpha", path: "../outside" }));
    expect(escape.success).toBe(false);
    expect(escape.error).toContain("Path escapes sandbox");
    const missing = await plugin.searchFiles(call({}));
    expect(missing.success).toBe(false);
    expect(missing.error).toContain("Missing 'pattern' argument");
    expect(missing.error?.startsWith("Search files failed:")).toBe(true);
  });

  it("(test_search_files: test_glob_include_exclude_filters) filters by glob, include and exclude", async () => {
    makeTree();
    const plugin = new SearchPlugin(root);
    const byGlob = async (glob: string) =>
      new Set(paths(await searchFiles(plugin, { pattern: "alpha", caseSensitive: false, glob })));
    expect(await byGlob("**/*.py")).toEqual(new Set(["src/app.py"]));
    expect(await byGlob("*.md")).toEqual(new Set(["readme.md"]));
    expect(await byGlob("**/*.{js,md}")).toEqual(new Set(["readme.md", "src/util.js"]));
    const included = await searchFiles(plugin, {
      pattern: "alpha",
      caseSensitive: false,
      includePatterns: ["src/**"],
      excludePatterns: ["**/*.js"],
    });
    expect(new Set(paths(included))).toEqual(new Set(["src/app.py"]));
  });

  it("(test_search_files: test_include_excluded_dirs_is_opt_in) includes skipped dirs only on request", async () => {
    makeTree();
    const plugin = new SearchPlugin(root);
    const skipped = await searchFiles(plugin, { pattern: "alpha", caseSensitive: false });
    expect(new Set(paths(skipped))).toEqual(new Set(["readme.md", "src/app.py", "src/util.js"]));
    const included = await searchFiles(plugin, {
      pattern: "alpha",
      caseSensitive: false,
      includeExcludedDirs: true,
    });
    expect(new Set(paths(included))).toEqual(
      new Set(["readme.md", "src/app.py", "src/util.js", "node_modules/dep.py"]),
    );
    write("image.png", "alpha png\n");
    const withBinary = await searchFiles(plugin, {
      pattern: "alpha",
      caseSensitive: false,
      includeExcludedDirs: true,
    });
    const found = new Set(paths(withBinary));
    expect(found.has("image.png")).toBe(false);
    expect(found.has(".git/config")).toBe(false);
  });

  it("(test_search_files: test_slashless_patterns_match_file_names_and_ancestor_dirs) matches names or ancestors", async () => {
    write("node_modules/dep/dep.js", "needle\n");
    write("src/deep.js", "needle\n");
    write("root.java", "needle\n");
    const plugin = new SearchPlugin(root);
    const byFileName = await searchFiles(plugin, { pattern: "needle", includePatterns: ["*.js"] });
    expect(new Set(paths(byFileName))).toEqual(new Set(["src/deep.js"]));
    const byAncestor = await searchFiles(plugin, {
      pattern: "needle",
      excludePatterns: ["src"],
      includeExcludedDirs: true,
    });
    expect(new Set(paths(byAncestor))).toEqual(new Set(["node_modules/dep/dep.js", "root.java"]));
    const withSlash = await searchFiles(plugin, {
      pattern: "needle",
      excludePatterns: ["node_modules/dep"],
      includeExcludedDirs: true,
    });
    expect(new Set(paths(withSlash))).toEqual(new Set(["src/deep.js", "root.java"]));
  });

  it("(test_plugins: test_search_files_schema_exposes_include_excluded_dirs) publishes the schema", () => {
    const manager = new PluginManager();
    SearchPlugin.register(manager, root);
    const properties = manager.getDefinition("search_files")?.inputSchema["properties"] as Record<
      string,
      unknown
    >;
    expect(properties["includeExcludedDirs"]).toEqual({ type: "boolean" });
  });
});

describe("SearchPlugin search and glob", () => {
  it("(test_plugins: test_search_finds_text_and_regex) finds literal and regexp text", async () => {
    write("a.txt", "hello world\nvalue=42\n");
    write("b.txt", "nothing\n");
    const plugin = new SearchPlugin(root);
    const text = await plugin.search(call({ pattern: "hello" }, "search"));
    expect(text.result).toMatchObject({
      matches: [{ file: "a.txt", line: 1, content: "hello world" }],
    });
    const regexp = await plugin.search(call({ pattern: "value=\\d+", regex: true }, "search"));
    expect((regexp.result as { matches: { line: number }[] })["matches"][0]?.["line"]).toBe(2);
  });

  it("(test_plugins: test_search_skips_excluded_dirs_unless_root_is_inside_one) skips excluded dirs", async () => {
    write("root.txt", "needle\n");
    write("node_modules/dep.txt", "needle\n");
    write(".hidden/note.txt", "needle\n");
    const plugin = new SearchPlugin(root);
    const scanned = await plugin.search(call({ pattern: "needle" }, "search"));
    expect(
      (scanned.result as { matches: { file: string }[] })["matches"].map((item) => item["file"]),
    ).toEqual(["root.txt", ".hidden/note.txt"]);
    const scoped = await plugin.search(call({ pattern: "needle", path: "node_modules" }, "search"));
    expect(
      (scoped.result as { matches: { file: string }[] })["matches"].map((item) => item["file"]),
    ).toEqual(["node_modules/dep.txt"]);
  });

  it("(test_plugins: test_file_and_search_reject_sandbox_escape) never returns content outside the sandbox", async () => {
    const workspace = path.join(root, "workspace");
    mkdirSync(workspace);
    write("outside.txt", "secret");
    symlinkSync(path.join(root, "outside.txt"), path.join(workspace, "link.txt"));
    const result = await new SearchPlugin(workspace).search(call({ pattern: "secret" }, "search"));
    expect(result.success).toBe(true);
    expect(result.result).toEqual({ matches: [], totalMatches: 0, truncated: false });
  });

  it("bounds search results and rejects unsafe patterns", async () => {
    write("many.txt", "hit\n".repeat(5));
    const plugin = new SearchPlugin(root, { maxResults: 2 });
    const bounded = await plugin.search(call({ pattern: "hit" }, "search"));
    expect(bounded.result).toMatchObject({ totalMatches: 2, truncated: true });
    for (const pattern of ["", "../**", "/etc/**", "a\\..\\b"]) {
      const unsafe = await plugin.glob(call({ pattern }, "glob_files"));
      expect(unsafe.success).toBe(false);
      expect(unsafe.error).toContain("Missing or unsafe 'pattern' argument");
    }
    expect(() => new SearchPlugin(root, { maxResults: 0 })).toThrow(
      "Search limits must be positive",
    );
  });

  it("lists files by glob without following symlinks", async () => {
    write("src/a.ts", "x");
    write("src/deep/b.ts", "x");
    write("readme.md", "x");
    symlinkSync(path.join(root, "readme.md"), path.join(root, "link.md"));
    const plugin = new SearchPlugin(root);
    const all = await plugin.glob(call({ pattern: "**/*.ts" }, "glob_files"));
    expect(all.result).toEqual({
      files: ["src/a.ts", "src/deep/b.ts"],
      count: 2,
      truncated: false,
    });
    const scoped = await plugin.glob(call({ pattern: "*.ts", path: "src/deep" }, "glob_files"));
    expect(scoped.result).toMatchObject({ files: ["src/deep/b.ts"] });
    const links = await plugin.glob(call({ pattern: "*.md" }, "glob_files"));
    expect(links.result).toMatchObject({ files: ["readme.md"] });
    const escaped = await plugin.glob(call({ pattern: "*.md", path: ".." }, "glob_files"));
    expect(escaped.success).toBe(false);
    expect(escaped.error).toContain("Path escapes sandbox or is not a directory");
  });
});
