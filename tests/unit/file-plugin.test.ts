import {
  chmodSync,
  mkdirSync,
  realpathSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ToolCall, ToolResult } from "../../src/models/tool.js";
import { FilePlugin } from "../../src/plugins/files.js";
import { PluginManager } from "../../src/plugins/manager.js";
import { WorkspaceAudit } from "../../src/plugins/workspace.js";

type Data = Record<string, unknown>;

const data = (result: ToolResult): Data => result.result as Data;

function call(id: string, name: string, args: Record<string, unknown>): ToolCall {
  return ToolCall.fromWire({ id, name, arguments: args });
}

let root: string;
let outside: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "taiyiflow-files-"));
  outside = mkdtempSync(path.join(tmpdir(), "taiyiflow-outside-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe("FilePlugin read", () => {
  it("(test_read_line_window_and_metadata) returns the requested line window with metadata", async () => {
    writeFileSync(path.join(root, "a.txt"), "one\ntwo\nthree\nfour\n");
    const plugin = new FilePlugin(root);
    const result = await plugin.readFile(
      call("1", "read_file", { path: "a.txt", start_line: 2, end_line: 3 }),
    );
    expect(result.success).toBe(true);
    expect(data(result)["content"]).toBe("two\nthree");
    expect(data(result)["total_lines"]).toBe(4);
    expect(data(result)["total_bytes"]).toBe(Buffer.byteLength("one\ntwo\nthree\nfour\n"));
    expect(data(result)["encoding"]).toBe("utf-8");
    expect(data(result)["binary"]).toBe(false);
    expect(data(result)["start_line"]).toBe(2);
    expect(data(result)["end_line"]).toBe(3);
  });

  it("(test_read_line_window_boundaries) clips windows past the end and rejects invalid ranges", async () => {
    writeFileSync(path.join(root, "a.txt"), "one\ntwo\n");
    const plugin = new FilePlugin(root);
    const beyond = await plugin.readFile(call("1", "read_file", { path: "a.txt", start_line: 10 }));
    expect(beyond.success).toBe(true);
    expect(data(beyond)["content"]).toBe("");
    const clipped = await plugin.readFile(
      call("2", "read_file", { path: "a.txt", start_line: 2, end_line: 99 }),
    );
    expect(data(clipped)["content"]).toBe("two");
    expect(data(clipped)["end_line"]).toBe(2);
    const invalid = await plugin.readFile(
      call("3", "read_file", { path: "a.txt", start_line: 3, end_line: 1 }),
    );
    expect(invalid.success).toBe(false);
    expect(invalid.error).toBe("Read failed: end_line must not be smaller than start_line");
    const zero = await plugin.readFile(call("4", "read_file", { path: "a.txt", start_line: 0 }));
    expect(zero.success).toBe(false);
    expect(zero.error).toBe("Read failed: start_line must be a positive integer");
    const boolean = await plugin.readFile(
      call("5", "read_file", { path: "a.txt", start_line: true }),
    );
    expect(boolean.success).toBe(false);
  });

  // Bytes of "中文内容\n第二行\n" in each Python codec.
  it.each([
    ["gbk", "d6d0cec4c4dac8dd0ab5dab6fed0d00a"],
    ["gb18030", "d6d0cec4c4dac8dd0ab5dab6fed0d00a"],
    ["utf-16", "fffe2d4e87658551b95b0a002c7b8c4e4c880a00"],
    ["utf-8-sig", "efbbbfe4b8ade69687e58685e5aeb90ae7acace4ba8ce8a18c0a"],
  ])("(test_read_encoding_matrix) decodes %s text", async (_encoding, hex) => {
    writeFileSync(path.join(root, "cn.txt"), Buffer.from(hex, "hex"));
    const plugin = new FilePlugin(root);
    const result = await plugin.readFile(call("1", "read_file", { path: "cn.txt" }));
    expect(result.success).toBe(true);
    expect(data(result)["content"]).toBe("中文内容\n第二行");
    expect(data(result)["binary"]).toBe(false);
    const line = await plugin.readFile(
      call("2", "read_file", { path: "cn.txt", start_line: 2, end_line: 2 }),
    );
    expect(data(line)["content"]).toBe("第二行");
  });

  it("(test_read_big5_encoding) decodes Big5 text before falling back to gb18030", async () => {
    writeFileSync(
      path.join(root, "tw.txt"),
      Buffer.from("b4fab8d5a4baae650ab2c4a447a6e60a", "hex"),
    );
    const result = await new FilePlugin(root).readFile(call("1", "read_file", { path: "tw.txt" }));
    expect(result.success).toBe(true);
    expect(data(result)["content"]).toBe("測試內容\n第二行");
    expect(data(result)["encoding"]).toBe("big5");
  });

  it("(test_read_utf16_with_nul_bytes_is_not_binary) decodes UTF-16 with a BOM", async () => {
    writeFileSync(path.join(root, "u16.txt"), Buffer.from("fffe680069000a00", "hex"));
    const result = await new FilePlugin(root).readFile(call("1", "read_file", { path: "u16.txt" }));
    expect(result.success).toBe(true);
    expect(data(result)["binary"]).toBe(false);
    expect(data(result)["content"]).toBe("hi");
    expect(data(result)["encoding"]).toBe("utf-16");
  });

  it("(test_read_binary_file_returns_marker) reports binary files without content", async () => {
    writeFileSync(path.join(root, "blob.bin"), Buffer.from("89504e4700010203", "hex"));
    const result = await new FilePlugin(root).readFile(
      call("1", "read_file", { path: "blob.bin" }),
    );
    expect(result.success).toBe(true);
    expect(data(result)["binary"]).toBe(true);
    expect(data(result)["content"]).toBe("");
    expect(data(result)["total_bytes"]).toBe(8);
  });

  it("(test_read_max_bytes_truncates_without_splitting_characters) truncates on a character boundary", async () => {
    writeFileSync(path.join(root, "cn.txt"), "中文中文中文");
    const plugin = new FilePlugin(root);
    const result = await plugin.readFile(call("1", "read_file", { path: "cn.txt", max_bytes: 4 }));
    expect(result.success).toBe(true);
    expect(data(result)["content"]).toBe("中");
    expect(data(result)["truncated"]).toBe(true);
    expect(data(result)["total_bytes"]).toBe(18);
    const full = await plugin.readFile(call("2", "read_file", { path: "cn.txt" }));
    expect(data(full)["content"]).toBe("中文中文中文");
    expect("truncated" in data(full)).toBe(false);
  });

  it("(test_read_max_bytes_cannot_raise_configured_limit) caps max_bytes at the configured limit", async () => {
    writeFileSync(path.join(root, "big.txt"), "x".repeat(2000));
    const denied = await new FilePlugin(root, { maxFileBytes: 1000 }).readFile(
      call("1", "read_file", { path: "big.txt", max_bytes: 100_000 }),
    );
    expect(denied.success).toBe(false);
    expect(denied.error).toBe("Read failed: File exceeds the configured size limit");
  });

  it("(test_read_gbk_sandbox_and_symlink_regression) rejects traversal and symlinked reads", async () => {
    const workspace = path.join(root, "workspace");
    mkdirSync(workspace);
    const secret = path.join(root, "outside.txt");
    writeFileSync(secret, Buffer.from("b1d8c3d8", "hex"));
    const plugin = new FilePlugin(workspace);
    const escaped = await plugin.readFile(call("1", "read_file", { path: "../outside.txt" }));
    expect(escaped.success).toBe(false);
    expect(escaped.error).toBe("Read failed: Path escapes sandbox: ../outside.txt");
    symlinkSync(secret, path.join(workspace, "link.txt"));
    const linked = await plugin.readFile(call("2", "read_file", { path: "link.txt" }));
    expect(linked.success).toBe(false);
    expect(linked.result).toBeUndefined();
    expect(JSON.stringify(linked)).not.toContain("秘密");
  });
});

describe("FilePlugin write, edit and list", () => {
  it("(test_file_read_write_edit_and_list) round-trips write, read, edit and list", async () => {
    const plugin = new FilePlugin(root);
    const written = await plugin.writeFile(
      call("1", "write_file", { path: "docs/a.txt", content: "one" }),
    );
    expect(written.success).toBe(true);
    const read = await plugin.readFile(call("2", "read_file", { path: "docs/a.txt" }));
    expect(read.success).toBe(true);
    expect(data(read)["content"]).toBe("one");
    const edited = await plugin.editFile(
      call("3", "file_edit", {
        path: "docs/a.txt",
        old_string: "one",
        new_string: "two",
        expected_sha256_before: data(read)["sha256"],
      }),
    );
    expect(edited.success).toBe(true);
    expect(data(edited)["replacements"]).toBe(1);
    const listed = await plugin.listFiles(call("4", "list_files", { path: "docs" }));
    const files = data(listed)["files"] as Data[];
    expect(files[0]?.["name"]).toBe("a.txt");
    expect(readFileSync(path.join(root, "docs", "a.txt"), "utf8")).toBe("two");
  });

  it("(test_file_edit_conflicts_and_empty_write) reports ambiguous and stale edits", async () => {
    const plugin = new FilePlugin(root);
    expect(
      (await plugin.writeFile(call("1", "write_file", { path: "a.txt", content: "" }))).success,
    ).toBe(true);
    await plugin.writeFile(call("2", "write_file", { path: "a.txt", content: "same same" }));
    const ambiguous = await plugin.editFile(
      call("3", "file_edit", { path: "a.txt", old_string: "same", new_string: "new" }),
    );
    expect(ambiguous.success).toBe(false);
    expect(data(ambiguous)["reason"]).toBe("AMBIGUOUS_MATCH");
    const stale = await plugin.editFile(
      call("4", "file_edit", {
        path: "a.txt",
        old_string: "same",
        new_string: "new",
        expected_sha256_before: "0".repeat(64),
      }),
    );
    expect(stale.success).toBe(false);
    expect(data(stale)["reason"]).toBe("STALE_CONTENT");
  });

  it("(test_list_files_reports_symlink_without_target_metadata) reports symlinks with lstat metadata", async () => {
    const workspace = path.join(root, "ws");
    mkdirSync(workspace);
    writeFileSync(path.join(workspace, "regular.txt"), "12345");
    mkdirSync(path.join(workspace, "subdir"));
    const target = path.join(outside, "outside.txt");
    writeFileSync(target, "x".repeat(4096));
    symlinkSync(target, path.join(workspace, "link.txt"));
    symlinkSync(outside, path.join(workspace, "dirlink"), "dir");
    symlinkSync(path.join(outside, "missing"), path.join(workspace, "broken"));
    const result = await new FilePlugin(workspace).listFiles(call("1", "list_files", {}));
    expect(result.success).toBe(true);
    const entries = Object.fromEntries(
      (data(result)["files"] as Data[]).map((item) => [item["name"], item]),
    );
    expect(entries["regular.txt"]).toEqual({ name: "regular.txt", directory: false, size: 5 });
    expect(entries["link.txt"]).toEqual({ name: "link.txt", directory: false, size: 0 });
    expect(entries["dirlink"]).toEqual({ name: "dirlink", directory: false, size: 0 });
    expect(entries["broken"]).toEqual({ name: "broken", directory: false, size: 0 });
    expect(entries["subdir"]).toEqual({ name: "subdir", directory: true, size: 0 });
    expect(Object.keys(entries)).toEqual([
      "broken",
      "dirlink",
      "link.txt",
      "regular.txt",
      "subdir",
    ]);
  });

  it("(test_list_files_reports_symlink_without_target_metadata) rejects listing outside the workspace", async () => {
    const workspace = path.join(root, "ws");
    mkdirSync(workspace);
    const plugin = new FilePlugin(workspace);
    const escaped = await plugin.listFiles(call("1", "list_files", { path: ".." }));
    expect(escaped.success).toBe(false);
    expect(escaped.error).toBe("List failed: Path escapes sandbox: ..");
    symlinkSync(outside, path.join(workspace, "dirlink"), "dir");
    const linked = await plugin.listFiles(call("2", "list_files", { path: "dirlink" }));
    expect(linked.success).toBe(false);
    const notDirectory = await plugin.listFiles(call("3", "list_files", { path: "." }));
    expect(notDirectory.success).toBe(true);
    const invalid = await plugin.listFiles(call("4", "list_files", { path: 1 }));
    expect(invalid.error).toBe("List failed: path must be a string");
  });

  it("(test_write_mode_create_rejects_existing) create fails when the file exists", async () => {
    const plugin = new FilePlugin(root);
    const created = await plugin.writeFile(
      call("1", "write_file", { path: "a.txt", content: "first", mode: "create" }),
    );
    expect(created.success).toBe(true);
    expect(data(created)["mode"]).toBe("create");
    const denied = await plugin.writeFile(
      call("2", "write_file", { path: "a.txt", content: "second", mode: "create" }),
    );
    expect(denied.success).toBe(false);
    expect(denied.error).toBe(
      "Write failed: File already exists; use mode=overwrite or mode=append",
    );
    expect(readFileSync(path.join(root, "a.txt"), "utf8")).toBe("first");
  });

  it("(test_write_mode_append_and_default_overwrite) append adds, default overwrites", async () => {
    const plugin = new FilePlugin(root);
    await plugin.writeFile(call("1", "write_file", { path: "a.txt", content: "one\n" }));
    const appended = await plugin.writeFile(
      call("2", "write_file", { path: "a.txt", content: "two\n", mode: "append" }),
    );
    expect(appended.success).toBe(true);
    expect(readFileSync(path.join(root, "a.txt"), "utf8")).toBe("one\ntwo\n");
    const fresh = await plugin.writeFile(
      call("3", "write_file", { path: "b.txt", content: "new", mode: "append" }),
    );
    expect(fresh.success).toBe(true);
    expect(readFileSync(path.join(root, "b.txt"), "utf8")).toBe("new");
    const replaced = await plugin.writeFile(
      call("4", "write_file", { path: "a.txt", content: "only" }),
    );
    expect(replaced.success).toBe(true);
    expect(readFileSync(path.join(root, "a.txt"), "utf8")).toBe("only");
    const invalid = await plugin.writeFile(
      call("5", "write_file", { path: "a.txt", content: "x", mode: "upsert" }),
    );
    expect(invalid.success).toBe(false);
  });

  it("(test_write_append_respects_size_limit) append enforces the size limit", async () => {
    const plugin = new FilePlugin(root, { maxFileBytes: 10 });
    await plugin.writeFile(call("1", "write_file", { path: "a.txt", content: "12345" }));
    const over = await plugin.writeFile(
      call("2", "write_file", { path: "a.txt", content: "67890x", mode: "append" }),
    );
    expect(over.success).toBe(false);
    expect(readFileSync(path.join(root, "a.txt"), "utf8")).toBe("12345");
  });

  it("(test_edit_conflict_stale_content_carries_prefetch_and_retry) stale edits prefetch content and retry args", async () => {
    const plugin = new FilePlugin(root);
    await plugin.writeFile(
      call("1", "write_file", { path: "a.txt", content: "alpha\nbeta\ngamma\n" }),
    );
    const conflict = await plugin.editFile(
      call("2", "file_edit", {
        path: "a.txt",
        old_string: "beta",
        new_string: "BETA",
        expected_sha256_before: "0".repeat(64),
      }),
    );
    expect(conflict.success).toBe(false);
    expect(data(conflict)["reason"]).toBe("STALE_CONTENT");
    const prefetch = data(conflict)["prefetched_read"] as Data;
    expect(prefetch["content"]).toBe("alpha\nbeta\ngamma\n");
    expect(prefetch["total_lines"]).toBe(3);
    expect(prefetch["sha256"]).toBe(data(conflict)["sha256_before"]);
    const recommended = (data(conflict)["retry_hint"] as Data)["recommended_args"] as Record<
      string,
      string
    >;
    expect(recommended["expected_sha256_before"]).toBe(data(conflict)["sha256_before"]);
    expect(recommended["old_string"]).toBe("beta");
    expect(recommended["new_string"]).toBe("BETA");
    const retried = await plugin.editFile(call("3", "file_edit", recommended));
    expect(retried.success).toBe(true);
    expect(readFileSync(path.join(root, "a.txt"), "utf8")).toBe("alpha\nBETA\ngamma\n");
  });

  it("(test_edit_conflict_not_found_includes_nearest_excerpt) not-found edits include a numbered excerpt", async () => {
    const plugin = new FilePlugin(root);
    await plugin.writeFile(
      call("1", "write_file", { path: "a.txt", content: "one\ntwo\nthree\nfour\nfive\nsix\n" }),
    );
    const conflict = await plugin.editFile(
      call("2", "file_edit", { path: "a.txt", old_string: "three-ish", new_string: "x" }),
    );
    expect(conflict.success).toBe(false);
    expect(conflict.error).toBe("old_string was not found");
    expect(data(conflict)["reason"]).toBe("MATCH_NOT_FOUND");
    const excerpt = data(conflict)["nearest_excerpt"] as Data;
    expect(Number(excerpt["start_line"])).toBeLessThanOrEqual(3);
    expect(Number(excerpt["end_line"])).toBeGreaterThanOrEqual(3);
    const contents = Object.fromEntries(
      (excerpt["lines"] as Data[]).map((item) => [item["line"], item["content"]]),
    );
    expect(contents[3]).toBe("three");
    expect((data(conflict)["prefetched_read"] as Data)["total_lines"]).toBe(6);
  });

  it("(test_edit_conflict_ambiguous_recommends_replace_all) ambiguous edits recommend replace_all", async () => {
    const plugin = new FilePlugin(root);
    await plugin.writeFile(call("1", "write_file", { path: "a.txt", content: "same same" }));
    const conflict = await plugin.editFile(
      call("2", "file_edit", { path: "a.txt", old_string: "same", new_string: "new" }),
    );
    expect(conflict.success).toBe(false);
    expect(data(conflict)["reason"]).toBe("AMBIGUOUS_MATCH");
    const recommended = (data(conflict)["retry_hint"] as Data)["recommended_args"] as Data;
    expect(recommended["replace_all"]).toBe(true);
    const retried = await plugin.editFile(call("3", "file_edit", recommended));
    expect(retried.success).toBe(true);
    expect(data(retried)["replacements"]).toBe(2);
    expect(readFileSync(path.join(root, "a.txt"), "utf8")).toBe("new new");
  });

  it("(test_edit_conflict_crlf_prefetch_roundtrip) preserves CRLF endings across conflict and edit", async () => {
    const plugin = new FilePlugin(root);
    writeFileSync(path.join(root, "crlf.txt"), "line one\r\nline two\r\n");
    const conflict = await plugin.editFile(
      call("1", "file_edit", { path: "crlf.txt", old_string: "missing", new_string: "x" }),
    );
    expect(conflict.success).toBe(false);
    expect((data(conflict)["prefetched_read"] as Data)["content"]).toBe("line one\r\nline two\r\n");
    const edited = await plugin.editFile(
      call("2", "file_edit", {
        path: "crlf.txt",
        old_string: "line one\nline two",
        new_string: "LINE ONE\nLINE TWO",
      }),
    );
    expect(edited.success).toBe(true);
    expect(data(edited)["normalized_old_string_match"]).toBe(true);
    expect(readFileSync(path.join(root, "crlf.txt"), "utf8")).toBe("LINE ONE\r\nLINE TWO\r\n");
  });
});

describe("FilePlugin sandbox and atomicity", () => {
  it("(test_file_and_search_reject_sandbox_escape) writes and edits never touch files outside the workspace", async () => {
    const workspace = path.join(root, "workspace");
    mkdirSync(workspace);
    const secret = path.join(outside, "outside.txt");
    writeFileSync(secret, "secret");
    symlinkSync(secret, path.join(workspace, "link.txt"));
    symlinkSync(outside, path.join(workspace, "linkdir"), "dir");
    const plugin = new FilePlugin(workspace);
    const targets = [
      { path: "../outside.txt" },
      { path: secret },
      { path: "link.txt" },
      { path: "linkdir/outside.txt" },
      { path: "linkdir/new.txt" },
      { path: "." },
      { path: ".." },
    ];
    for (const [index, args] of targets.entries()) {
      const written = await plugin.writeFile(
        call(`w${index}`, "write_file", { ...args, content: "x" }),
      );
      expect(written.success, JSON.stringify(args)).toBe(false);
      expect(written.error).toMatch(/^Write failed: /);
      const edited = await plugin.editFile(
        call(`e${index}`, "file_edit", { ...args, old_string: "secret", new_string: "x" }),
      );
      expect(edited.success, JSON.stringify(args)).toBe(false);
      expect(edited.error).toMatch(/^Edit failed: /);
    }
    expect(readFileSync(secret, "utf8")).toBe("secret");
    expect(readdirSync(outside)).toEqual(["outside.txt"]);
    const created = await plugin.writeFile(
      call("ok", "write_file", { path: "linkdir/../inside.txt", content: "x" }),
    );
    expect(created.success).toBe(true);
    expect(readFileSync(path.join(workspace, "inside.txt"), "utf8")).toBe("x");
  });

  it("rejects constructor limits that are not positive", () => {
    expect(() => new FilePlugin(root, { maxFileBytes: 0 })).toThrow(
      "max_file_bytes must be positive",
    );
    expect(() => new FilePlugin(root, { maxFileBytes: Number.NaN })).toThrow(RangeError);
    expect(() => new FilePlugin(root, { maxFileBytes: 1 })).not.toThrow();
  });

  it("writes atomically through a temporary file and keeps no leftovers", async () => {
    const plugin = new FilePlugin(root);
    const created = await plugin.writeFile(
      call("1", "write_file", { path: "a.txt", content: "one" }),
    );
    expect(created.success).toBe(true);
    expect(data(created)["size"]).toBe(3);
    expect(data(created)["sha256_after"]).toMatch(/^[0-9a-f]{64}$/);
    expect(statSync(path.join(root, "a.txt")).mode & 0o777).toBe(0o600);
    expect(readdirSync(root)).toEqual(["a.txt"]);
    chmodSync(path.join(root, "a.txt"), 0o640);
    const replaced = await plugin.writeFile(
      call("2", "write_file", { path: "a.txt", content: "twelve" }),
    );
    expect(data(replaced)["size"]).toBe(6);
    expect(statSync(path.join(root, "a.txt")).mode & 0o777).toBe(0o640);
    expect(readdirSync(root)).toEqual(["a.txt"]);
  });

  it("dry-run and no-op edits leave the file untouched", async () => {
    const plugin = new FilePlugin(root);
    const target = path.join(root, "a.txt");
    writeFileSync(target, "same");
    utimesSync(target, new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"));
    const before = statSync(target);
    const dry = await plugin.editFile(
      call("1", "file_edit", {
        path: "a.txt",
        old_string: "same",
        new_string: "other",
        dry_run: true,
      }),
    );
    expect(dry.success).toBe(true);
    expect(data(dry)["dry_run"]).toBe(true);
    expect(data(dry)["changed"]).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("same");
    const unchanged = await plugin.editFile(
      call("2", "file_edit", { path: "a.txt", old_string: "same", new_string: "same" }),
    );
    expect(data(unchanged)["changed"]).toBe(false);
    expect(statSync(target).mtimeMs).toBe(before.mtimeMs - 0);
    expect(readdirSync(root)).toEqual(["a.txt"]);
    const emptyOld = await plugin.editFile(
      call("3", "file_edit", { path: "a.txt", old_string: "", new_string: "x" }),
    );
    expect(emptyOld.error).toBe("Edit failed: Missing or invalid 'old_string' argument");
    const missing = await plugin.editFile(
      call("4", "file_edit", { path: "missing.txt", old_string: "a", new_string: "b" }),
    );
    expect(missing.success).toBe(false);
    expect(readdirSync(root)).toEqual(["a.txt"]);
  });

  it("register exposes the four tools with definitions and honours the execution context", async () => {
    const manager = new PluginManager();
    const workspace = path.join(realpathSync(root), "session-workspace");
    const audit = new WorkspaceAudit(workspace);
    const plugin = FilePlugin.register(manager, path.join(root, "plugin-root"), {
      workspaceAudit: audit,
    });
    expect([...manager.toolNames]).toEqual(["read_file", "write_file", "file_edit", "list_files"]);
    expect(plugin.root).toBe(path.join(realpathSync(root), "plugin-root"));
    expect(manager.getDefinition("read_file")?.toJSON()).toEqual({
      name: "read_file",
      description:
        "Read a text file inside the workspace with optional line window, byte limit and automatic encoding detection",
      input_schema: {
        type: "object",
        properties: {
          path: { type: "string" },
          start_line: { type: "integer", minimum: 1 },
          end_line: { type: "integer", minimum: 1 },
          max_bytes: { type: "integer", minimum: 1 },
        },
        additionalProperties: false,
        required: ["path"],
      },
    });
    expect(manager.getDefinition("write_file")?.inputSchema).toMatchObject({
      required: ["path", "content"],
      properties: { mode: { type: "string", enum: ["create", "overwrite", "append"] } },
    });
    expect(manager.getDefinition("file_edit")?.inputSchema).toMatchObject({
      required: ["path", "old_string", "new_string"],
    });
    expect(manager.getDefinition("list_files")?.inputSchema).not.toHaveProperty("required");
    const context = { sessionId: "session-1", workspace };
    const written = await manager.execute(
      context,
      call("1", "write_file", { path: "a.txt", content: "hello" }),
    );
    expect(written.success).toBe(true);
    expect(data(written)["path"]).toBe(path.join(workspace, "a.txt"));
    expect(audit.hasSnapshot("session-1", path.join(workspace, "a.txt"))).toBe(true);
    expect(audit.hasSnapshot("session-2", path.join(workspace, "a.txt"))).toBe(false);
    const read = await manager.execute(context, call("2", "read_file", { path: "a.txt" }));
    expect(data(read)["content"]).toBe("hello");
    expect(readdirSync(path.join(root, "plugin-root"))).toEqual([]);
    const listed = await manager.execute(context, call("3", "list_files", {}));
    expect(data(listed)["files"]).toEqual([{ name: "a.txt", directory: false, size: 5 }]);
    const outsideRead = await manager.execute(
      context,
      call("4", "read_file", { path: "../../etc/hosts" }),
    );
    expect(outsideRead.success).toBe(false);
    const invalid = await manager.execute(
      context,
      call("5", "read_file", { path: "a.txt", max_bytes: "10" }),
    );
    expect(invalid.error).toBe("Read failed: max_bytes must be a positive integer");
    const missingArgument = await manager.execute(
      context,
      call("6", "write_file", { path: "b.txt" }),
    );
    expect(missingArgument.error).toBe("Write failed: Missing or invalid 'content' argument");
  });
});
