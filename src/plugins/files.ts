import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { redact } from "../errors.js";
import { ToolCall, toolCallArguments, ToolResult } from "../models/tool.js";
import { BIG5_REMAPS, BIG5_TRAIL_MASKS } from "./big5-table.js";
import { type PluginManager, type ToolExecutionContext, toolDefinition } from "./manager.js";
import type { WorkspaceAudit } from "./workspace.js";

const TEMPORARY_PREFIX = ".taiyiflow-";
const TEMPORARY_SUFFIX = ".tmp";
const DEFAULT_MAX_FILE_BYTES = 1_000_000;
const BINARY_PROBE_BYTES = 512;
const MAX_UTF8_SEQUENCE_BYTES = 4;

const BOMS: readonly (readonly [Buffer, string])[] = [
  [Buffer.from("efbbbf", "hex"), "utf-8-sig"],
  [Buffer.from("fffe0000", "hex"), "utf-32"],
  [Buffer.from("0000feff", "hex"), "utf-32"],
  [Buffer.from("fffe", "hex"), "utf-16"],
  [Buffer.from("feff", "hex"), "utf-16"],
];

const UTF16_32_BOMS: readonly Buffer[] = [
  Buffer.from("fffe", "hex"),
  Buffer.from("feff", "hex"),
  Buffer.from("fffe0000", "hex"),
  Buffer.from("0000feff", "hex"),
];

export interface FilePluginOptions {
  readonly maxFileBytes?: number;
  readonly workspaceAudit?: WorkspaceAudit;
}

export interface FilePluginCallOptions {
  /** Workspace root for this call; defaults to the plugin's sandbox root. */
  readonly root?: string;
  /** Session that owns a write, used to attribute later edits in the workspace audit. */
  readonly sessionId?: string;
}

/** `read_file`, `write_file`, `file_edit` and `list_files`, confined to a workspace root. */
export class FilePlugin {
  readonly root: string;
  readonly maxFileBytes: number;
  private readonly workspaceAudit: WorkspaceAudit | undefined;

  constructor(sandboxRoot: string, init: FilePluginOptions = {}) {
    const maxFileBytes = init.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    if (!(maxFileBytes > 0)) {
      throw new RangeError("max_file_bytes must be positive");
    }
    const expanded = expandUser(sandboxRoot);
    mkdirSync(expanded, { recursive: true });
    this.root = realpathSync(expanded);
    this.maxFileBytes = maxFileBytes;
    this.workspaceAudit = init.workspaceAudit;
  }

  async readFile(call: ToolCall, init: FilePluginCallOptions = {}): Promise<ToolResult> {
    try {
      const workspace = await this.workspace(init.root);
      const args = toolCallArguments(call);
      const rawPath = requiredString(args, "path");
      const target = await this.resolveExisting(rawPath, workspace);
      const info = await lstat(target);
      if (!info.isFile()) {
        throw new Error(`Not a file: ${rawPath}`);
      }
      const startLine = positiveInt(args["start_line"], "start_line");
      const endLine = positiveInt(args["end_line"], "end_line");
      if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
        throw new Error("end_line must not be smaller than start_line");
      }
      const maxBytes = positiveInt(args["max_bytes"], "max_bytes");
      const limit = maxBytes ? Math.min(maxBytes, this.maxFileBytes) : this.maxFileBytes;
      const totalBytes = info.size;
      if (totalBytes > this.maxFileBytes) {
        throw new Error("File exceeds the configured size limit");
      }
      const raw = await readFile(target);
      if (looksBinary(raw)) {
        return ToolResult.ok(call.id, {
          path: target,
          binary: true,
          content: "",
          size: raw.length,
          total_bytes: totalBytes,
          sha256: sha256(raw),
        });
      }
      const { text, encoding } = decodeText(raw);
      const lines = splitLines(text);
      const totalLines = lines.length;
      const begin = startLine ?? 1;
      const finish = endLine ?? totalLines;
      const window = begin <= totalLines ? lines.slice(begin - 1, finish) : [];
      let content = window.join("\n");
      let truncated = false;
      if (Buffer.byteLength(content, "utf-8") > limit) {
        content = safeTruncate(content, limit);
        truncated = true;
      }
      const result: Record<string, unknown> = {
        path: target,
        content,
        size: raw.length,
        sha256: sha256(raw),
        encoding,
        total_lines: totalLines,
        total_bytes: totalBytes,
        binary: false,
      };
      if (startLine !== undefined || endLine !== undefined) {
        result["start_line"] = begin;
        result["end_line"] = Math.min(finish, totalLines);
      }
      if (truncated) {
        result["truncated"] = true;
      }
      return ToolResult.ok(call.id, result);
    } catch (error) {
      return ToolResult.fail(call.id, `Read failed: ${redact(failureMessage(error))}`);
    }
  }

  async writeFile(call: ToolCall, init: FilePluginCallOptions = {}): Promise<ToolResult> {
    let temporary: string | undefined;
    try {
      const workspace = await this.workspace(init.root);
      const args = toolCallArguments(call);
      const rawPath = requiredString(args, "path");
      const mode = args["mode"] === undefined ? "overwrite" : args["mode"];
      if (mode !== "create" && mode !== "overwrite" && mode !== "append") {
        throw new Error("mode must be create, overwrite or append");
      }
      let content = Buffer.from(requiredString(args, "content", true), "utf-8");
      const target = await this.resolveWritable(rawPath, workspace);
      const existing = await pathExists(target);
      if (mode === "create" && existing) {
        throw new Error("File already exists; use mode=overwrite or mode=append");
      }
      if (mode === "append" && existing) {
        content = Buffer.concat([await readFile(target), content]);
      }
      if (content.length > this.maxFileBytes) {
        throw new Error("File exceeds the configured size limit");
      }
      temporary = await this.atomicWrite(target, content);
      this.markSnapshot(init.sessionId, target);
      return ToolResult.ok(call.id, {
        path: target,
        written: true,
        mode,
        size: content.length,
        sha256_after: sha256(content),
      });
    } catch (error) {
      return ToolResult.fail(call.id, `Write failed: ${redact(failureMessage(error))}`);
    } finally {
      await removeTemporary(temporary);
    }
  }

  async editFile(call: ToolCall, init: FilePluginCallOptions = {}): Promise<ToolResult> {
    let temporary: string | undefined;
    try {
      const workspace = await this.workspace(init.root);
      const args = toolCallArguments(call);
      const rawPath = requiredString(args, "path");
      const oldString = requiredString(args, "old_string");
      const newString = requiredString(args, "new_string", true);
      const target = await this.resolveWritable(rawPath, workspace);
      const beforeBytes = await this.readBounded(target);
      const beforeHash = sha256(beforeBytes);
      const expected = args["expected_sha256_before"];
      if (typeof expected === "string" && expected && expected.toLowerCase() !== beforeHash) {
        return editConflict(call, target, "STALE_CONTENT", beforeHash, {
          message: "Expected content SHA-256 does not match current content",
          beforeBytes,
          oldString,
          newString,
        });
      }
      const before = decodeUtf8(beforeBytes);
      const {
        old: matchedOld,
        new: matchedNew,
        normalized,
      } = adaptLineEndings(before, oldString, newString);
      const occurrences = countOccurrences(before, matchedOld);
      const replaceAll = args["replace_all"] === true;
      const dryRun = args["dry_run"] === true;
      if (occurrences === 0) {
        return editConflict(call, target, "MATCH_NOT_FOUND", beforeHash, {
          message: "old_string was not found",
          beforeBytes,
          oldString,
          newString,
        });
      }
      if (occurrences > 1 && !replaceAll) {
        return editConflict(call, target, "AMBIGUOUS_MATCH", beforeHash, {
          message: "old_string is ambiguous; add context or set replace_all=true",
          beforeBytes,
          oldString,
          newString,
        });
      }
      const after = replaceOccurrences(before, matchedOld, matchedNew, replaceAll);
      const afterBytes = Buffer.from(after, "utf-8");
      if (afterBytes.length > this.maxFileBytes) {
        throw new Error("File exceeds the configured size limit");
      }
      if (!dryRun && after !== before) {
        temporary = await this.atomicWrite(target, afterBytes, beforeHash);
        this.markSnapshot(init.sessionId, target);
      }
      const result: Record<string, unknown> = {
        status: "applied",
        path: target,
        dry_run: dryRun,
        replacements: replaceAll ? occurrences : 1,
        occurrences,
        replace_all: replaceAll,
        bytes_before: beforeBytes.length,
        bytes_after: afterBytes.length,
        sha256_before: beforeHash,
        sha256_after: sha256(afterBytes),
        changed: after !== before,
      };
      if (normalized) {
        result["normalized_old_string_match"] = true;
      }
      return ToolResult.ok(call.id, result);
    } catch (error) {
      return ToolResult.fail(call.id, `Edit failed: ${redact(failureMessage(error))}`);
    } finally {
      await removeTemporary(temporary);
    }
  }

  async listFiles(call: ToolCall, init: FilePluginCallOptions = {}): Promise<ToolResult> {
    try {
      const workspace = await this.workspace(init.root);
      const args = toolCallArguments(call);
      const rawPath = args["path"] === undefined ? "." : args["path"];
      if (typeof rawPath !== "string") {
        throw new Error("path must be a string");
      }
      const target = await this.resolveExisting(rawPath, workspace);
      if (!(await stat(target)).isDirectory()) {
        throw new Error(`Not a directory: ${rawPath}`);
      }
      const names = (await readdir(target)).sort(compareNames);
      // lstat never follows symlinks: a link is reported by its own name with size 0.
      const files = await Promise.all(
        names.map(async (name) => {
          const info = await lstat(path.join(target, name));
          return {
            name,
            directory: info.isDirectory(),
            size: info.isFile() ? info.size : 0,
          };
        }),
      );
      return ToolResult.ok(call.id, { path: target, files });
    } catch (error) {
      return ToolResult.fail(call.id, `List failed: ${redact(failureMessage(error))}`);
    }
  }

  private markSnapshot(sessionId: string | undefined, target: string): void {
    this.workspaceAudit?.markSnapshot(sessionId, target);
  }

  private async workspace(root: string | undefined): Promise<string> {
    if (root === undefined) {
      return this.root;
    }
    const expanded = expandUser(root);
    await mkdir(expanded, { recursive: true });
    return realpath(expanded);
  }

  private async resolveExisting(rawPath: string, root: string): Promise<string> {
    const candidate = await realpath(path.resolve(root, rawPath));
    requireInside(candidate, rawPath, root);
    return candidate;
  }

  private async resolveWritable(rawPath: string, root: string): Promise<string> {
    const candidate = path.resolve(root, rawPath);
    requireInside(candidate, rawPath, root);
    if (candidate === root) {
      throw new Error("Path does not identify a file");
    }
    let ancestor = path.dirname(candidate);
    while (!(await pathExists(ancestor))) {
      if (ancestor === path.dirname(ancestor)) {
        throw new Error("Path has no existing sandbox ancestor");
      }
      ancestor = path.dirname(ancestor);
    }
    requireInside(await realpath(ancestor), rawPath, root);
    const parent = path.dirname(candidate);
    await mkdir(parent, { recursive: true });
    const realParent = await realpath(parent);
    requireInside(realParent, rawPath, root);
    const target = path.join(realParent, path.basename(candidate));
    const targetInfo = await lstat(target).catch((error: unknown) => {
      if (isErrno(error, "ENOENT")) {
        return undefined;
      }
      throw error;
    });
    if (targetInfo?.isSymbolicLink()) {
      throw new Error("Symbolic link writes are not allowed");
    }
    if (targetInfo && !targetInfo.isFile()) {
      throw new Error("Write target is not a regular file");
    }
    return target;
  }

  private async readBounded(target: string): Promise<Buffer> {
    if ((await stat(target)).size > this.maxFileBytes) {
      throw new Error("File exceeds the configured size limit");
    }
    return readFile(target);
  }

  private async atomicWrite(
    target: string,
    content: Buffer,
    expectedBeforeHash?: string,
  ): Promise<string> {
    const directory = path.dirname(target);
    const temporary = path.join(
      directory,
      `${TEMPORARY_PREFIX}${randomBytes(8).toString("hex")}${TEMPORARY_SUFFIX}`,
    );
    try {
      const handle = await open(temporary, "wx", 0o600);
      try {
        await handle.writeFile(content);
        await handle.sync();
      } finally {
        await handle.close();
      }
      const existing = await stat(target).catch((error: unknown) => {
        if (isErrno(error, "ENOENT")) {
          return undefined;
        }
        throw error;
      });
      await chmod(temporary, existing ? existing.mode & 0o7777 : 0o600);
      if (expectedBeforeHash !== undefined) {
        const current = await readFile(target).catch((error: unknown) => {
          if (isErrno(error, "ENOENT")) {
            return undefined;
          }
          throw error;
        });
        if ((current === undefined ? undefined : sha256(current)) !== expectedBeforeHash) {
          throw new Error("File content changed before the atomic edit could be committed");
        }
      }
      const [expected, actual] = await Promise.all([
        lstat(directory),
        lstat(path.dirname(temporary)),
      ]);
      if (
        (
          await lstat(target).catch((error: unknown) => {
            if (isErrno(error, "ENOENT")) {
              return undefined;
            }
            throw error;
          })
        )?.isSymbolicLink() ||
        !sameDirectory(expected, actual)
      ) {
        throw new Error("Atomic write target failed sandbox validation");
      }
      await rename(temporary, target);
      return temporary;
    } catch (error) {
      await removeTemporary(temporary);
      throw error;
    }
  }

  static register(
    manager: PluginManager,
    sandboxRoot: string,
    init: FilePluginOptions = {},
  ): FilePlugin {
    const plugin = new FilePlugin(sandboxRoot, init);
    const pathSchema = { path: { type: "string" } };
    const entries: readonly (readonly [
      string,
      string,
      Readonly<Record<string, unknown>>,
      readonly string[],
      (context: ToolExecutionContext, call: ToolCall) => Promise<ToolResult>,
    ])[] = [
      [
        "read_file",
        "Read a text file inside the workspace with optional line window, " +
          "byte limit and automatic encoding detection",
        {
          path: { type: "string" },
          start_line: { type: "integer", minimum: 1 },
          end_line: { type: "integer", minimum: 1 },
          max_bytes: { type: "integer", minimum: 1 },
        },
        ["path"],
        (context, call) => plugin.readFile(call, { root: context.workspace }),
      ],
      [
        "write_file",
        "Write a UTF-8 file inside the workspace; mode=create fails when the " +
          "file exists, mode=append appends, default overwrite replaces",
        {
          path: { type: "string" },
          content: { type: "string" },
          mode: { type: "string", enum: ["create", "overwrite", "append"] },
        },
        ["path", "content"],
        (context, call) =>
          plugin.writeFile(call, { root: context.workspace, sessionId: context.sessionId }),
      ],
      [
        "file_edit",
        "Edit a UTF-8 file with exact string replacement",
        {
          path: { type: "string" },
          old_string: { type: "string" },
          new_string: { type: "string" },
          expected_sha256_before: { type: "string" },
          dry_run: { type: "boolean" },
          replace_all: { type: "boolean" },
        },
        ["path", "old_string", "new_string"],
        (context, call) =>
          plugin.editFile(call, { root: context.workspace, sessionId: context.sessionId }),
      ],
      [
        "list_files",
        "List files inside the workspace",
        pathSchema,
        [],
        (context, call) => plugin.listFiles(call, { root: context.workspace }),
      ],
    ];
    for (const [name, description, properties, required, handler] of entries) {
      manager.register(name, handler, {
        definition: toolDefinition(name, description, properties, { required }),
      });
    }
    return plugin;
  }
}

function expandUser(target: string): string {
  if (target === "~") {
    return homedir();
  }
  return target.startsWith("~/") ? path.join(homedir(), target.slice(2)) : target;
}

function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function requiredString(
  args: Readonly<Record<string, unknown>>,
  name: string,
  allowEmpty = false,
): string {
  const value = args[name];
  if (typeof value !== "string" || (!allowEmpty && !value)) {
    throw new Error(`Missing or invalid '${name}' argument`);
  }
  return value;
}

function positiveInt(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function requireInside(candidate: string, rawPath: string, root: string): void {
  if (!isInside(root, candidate)) {
    throw new Error(`Path escapes sandbox: ${rawPath}`);
  }
}

async function pathExists(target: string): Promise<boolean> {
  return stat(target).then(
    () => true,
    (error: unknown) => {
      if (isErrno(error, "ENOENT")) {
        return false;
      }
      throw error;
    },
  );
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === code;
}

async function removeTemporary(temporary: string | undefined): Promise<void> {
  if (temporary === undefined) {
    return;
  }
  await unlink(temporary).catch((error: unknown) => {
    if (!isErrno(error, "ENOENT")) {
      throw error;
    }
  });
}

function sameDirectory(left: { dev: number; ino: number }, right: { dev: number; ino: number }) {
  return left.dev === right.dev && left.ino === right.ino;
}

function compareNames(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sha256(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function looksBinary(raw: Buffer): boolean {
  // BOM-prefixed UTF-16/32 files legitimately contain NUL bytes; detect them first.
  if (UTF16_32_BOMS.some((bom) => raw.subarray(0, bom.length).equals(bom))) {
    return false;
  }
  return raw.subarray(0, BINARY_PROBE_BYTES).includes(0);
}

// Python's str.splitlines() boundary set, including the file/group separators.
const SPLIT_LINES = new RegExp(
  `\\r\\n|[\\n\\r\\v\\f${String.fromCharCode(0x1c, 0x1d, 0x1e, 0x85)}\\u2028\\u2029]`,
);

function splitLines(text: string): string[] {
  if (text === "") {
    return [];
  }
  // Unlike split(), splitlines() drops the empty piece after a final line break.
  const lines = text.split(SPLIT_LINES);
  if (lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function decodeUtf8(raw: Buffer): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(raw);
}

function decodeText(raw: Buffer): { text: string; encoding: string } {
  for (const [bom, encoding] of BOMS) {
    if (raw.subarray(0, bom.length).equals(bom)) {
      return { text: decodeWithBom(raw, bom, encoding), encoding };
    }
  }
  try {
    return { text: decodeUtf8(raw), encoding: "utf-8" };
  } catch {
    // fall through to legacy encodings
  }
  // gb18030 accepts nearly any byte sequence, so try the stricter Big5 first.
  try {
    return { text: decodeBig5(raw), encoding: "big5" };
  } catch {
    // fall through to gb18030
  }
  try {
    return { text: new TextDecoder("gb18030", { fatal: true }).decode(raw), encoding: "gb18030" };
  } catch {
    // fall through to lossy UTF-8
  }
  return { text: new TextDecoder("utf-8").decode(raw), encoding: "utf-8 (lossy)" };
}

function decodeWithBom(raw: Buffer, bom: Buffer, encoding: string): string {
  const body = raw.subarray(bom.length);
  switch (encoding) {
    case "utf-8-sig":
      return decodeUtf8(body);
    case "utf-16":
      return new TextDecoder(bom[0] === 0xff ? "utf-16le" : "utf-16be", { fatal: true }).decode(
        body.length % 2 === 0 ? body : body.subarray(0, body.length - 1),
      );
    default:
      return decodeUtf32(body, bom[0] === 0xff);
  }
}

function decodeUtf32(body: Buffer, littleEndian: boolean): string {
  const complete = body.length - (body.length % 4);
  const units: number[] = [];
  for (let offset = 0; offset < complete; offset += 4) {
    units.push(littleEndian ? body.readUInt32LE(offset) : body.readUInt32BE(offset));
  }
  let text = "";
  for (const unit of units) {
    text += String.fromCodePoint(unit);
  }
  return text;
}

// Node's Big5 decoder accepts every lead/trail pair, so enforce the byte ranges of
// Python's strict Big5 codec before trusting it.
const BIG5_PAIRS = new Map<string, string>();
const BIG5_DECODER = new TextDecoder("big5", { fatal: true });

/** Python's big5 table: every two-byte pair must be mapped, or the whole text is not Big5. */
function decodeBig5(raw: Buffer): string {
  const parts: string[] = [];
  for (let index = 0; index < raw.length;) {
    const lead = raw[index]!;
    if (lead < 0x80) {
      parts.push(String.fromCharCode(lead));
      index += 1;
      continue;
    }
    const trail = raw[index + 1];
    if (lead > 0xf9 || trail === undefined || !big5TrailMapped(lead, trail)) {
      throw new RangeError("Not a Big5 sequence");
    }
    const key = lead.toString(16).padStart(2, "0") + trail.toString(16).padStart(2, "0");
    let character = BIG5_PAIRS.get(key);
    if (character === undefined) {
      const remapped = BIG5_REMAPS[key];
      character =
        remapped === undefined
          ? BIG5_DECODER.decode(Buffer.from([lead, trail]))
          : String.fromCharCode(remapped);
      BIG5_PAIRS.set(key, character);
    }
    parts.push(character);
    index += 2;
  }
  return parts.join("");
}

function big5TrailMapped(lead: number, trail: number): boolean {
  const bit = trail >= 0xa1 ? trail - 0xa1 + 63 : trail - 0x40;
  if (bit < 0 || bit > 156) {
    return false;
  }
  const mask = BIG5_TRAIL_MASKS[lead - 0x81];
  if (mask === undefined) {
    return false;
  }
  const byte = Number.parseInt(mask.slice((bit >> 3) * 2, (bit >> 3) * 2 + 2), 16);
  return ((byte >> (7 - (bit & 7))) & 1) === 1;
}

function safeTruncate(content: string, limit: number): string {
  const encoded = Buffer.from(content, "utf-8").subarray(0, limit);
  for (let drop = 0; drop < MAX_UTF8_SEQUENCE_BYTES && drop <= encoded.length; drop += 1) {
    try {
      return decodeUtf8(encoded.subarray(0, encoded.length - drop));
    } catch {
      // drop the trailing partial character and retry
    }
  }
  return "";
}

function editConflict(
  call: ToolCall,
  target: string,
  reason: string,
  currentHash: string,
  init: {
    readonly message: string;
    readonly beforeBytes?: Buffer;
    readonly oldString?: string;
    readonly newString?: string;
  },
): ToolResult {
  const payload: Record<string, unknown> = {
    status: "conflict",
    reason,
    path: target,
    sha256_before: currentHash,
  };
  if (init.beforeBytes && !init.beforeBytes.subarray(0, BINARY_PROBE_BYTES).includes(0)) {
    const { text, encoding } = decodeText(init.beforeBytes);
    const lines = splitLines(text);
    payload["prefetched_read"] = {
      content: text,
      encoding,
      total_lines: lines.length,
      total_bytes: init.beforeBytes.length,
      sha256: currentHash,
    };
    const excerpt = nearestExcerpt(lines, init.oldString ?? "");
    if (excerpt) {
      payload["nearest_excerpt"] = excerpt;
    }
    const recommended: Record<string, unknown> = {
      path: target,
      expected_sha256_before: currentHash,
    };
    if (init.oldString !== undefined) {
      recommended["old_string"] = init.oldString;
    }
    if (init.newString !== undefined) {
      recommended["new_string"] = init.newString;
    }
    let hint =
      "Re-read prefetched_read.content, adjust old_string to the current text, " +
      "then retry file_edit with recommended_args (update expected_sha256_before).";
    if (reason === "AMBIGUOUS_MATCH") {
      recommended["replace_all"] = true;
      hint =
        "old_string matches multiple locations; add surrounding context to " +
        "old_string, or retry with replace_all=true as in recommended_args.";
    }
    payload["retry_hint"] = { message: hint, recommended_args: recommended };
  }
  return { ...ToolResult.fail(call.id, init.message), result: payload };
}

function nearestExcerpt(
  lines: readonly string[],
  oldString: string,
): Record<string, unknown> | undefined {
  const stripped = oldString.trim();
  const needle = stripped ? (splitLines(oldString)[0] ?? "").trim() : "";
  let bestIndex = -1;
  if (needle) {
    bestIndex = lines.findIndex((line) => line.includes(needle));
  }
  if (bestIndex === -1) {
    // Fall back to the first non-empty line so the model still gets an anchor.
    bestIndex = lines.findIndex((line) => line.trim() !== "");
  }
  if (bestIndex === -1) {
    return undefined;
  }
  const start = Math.max(0, bestIndex - 2);
  const end = Math.min(lines.length, bestIndex + 3);
  return {
    start_line: start + 1,
    end_line: end,
    lines: lines.slice(start, end).map((content, offset) => ({
      line: start + offset + 1,
      content,
    })),
  };
}

function adaptLineEndings(
  content: string,
  old: string,
  replacement: string,
): { old: string; new: string; normalized: boolean } {
  if (content.includes(old)) {
    return { old, new: replacement, normalized: false };
  }
  const normalizedOld = old.replaceAll("\r\n", "\n");
  const normalizedNew = replacement.replaceAll("\r\n", "\n");
  if (normalizedOld !== old && content.includes(normalizedOld)) {
    return { old: normalizedOld, new: normalizedNew, normalized: true };
  }
  const crlfOld = normalizedOld.replaceAll("\n", "\r\n");
  if (crlfOld !== old && content.includes(crlfOld)) {
    return {
      old: crlfOld,
      new: normalizedNew.replaceAll("\n", "\r\n"),
      normalized: true,
    };
  }
  return { old, new: replacement, normalized: false };
}

function countOccurrences(text: string, needle: string): number {
  let count = 0;
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) {
    count += 1;
  }
  return count;
}

function replaceOccurrences(text: string, from: string, to: string, all: boolean): string {
  const at = text.indexOf(from);
  if (at === -1) {
    return text;
  }
  return all ? text.split(from).join(to) : text.slice(0, at) + to + text.slice(at + from.length);
}
