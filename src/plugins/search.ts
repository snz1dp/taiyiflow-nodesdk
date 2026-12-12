import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { realpathSync } from "node:fs";
import path from "node:path";
import { redact } from "../errors.js";
import { ToolCall, toolCallArguments, ToolResult } from "../models/tool.js";
import { type PluginManager, type ToolExecutionContext, toolDefinition } from "./manager.js";

// Glob-style entries such as *.egg-info only take effect as grep --exclude-dir.
export const FILE_SEARCH_SKIP_DIRS: ReadonlySet<string> = new Set(
  `
    .git .svn .hg node_modules vendor bower_components .pnpm-store venv .venv env
    __pypackages__ .bundle Pods dist build out target bin obj .next .nuxt .output
    .turbo .quasar .idea .vscode .vs .eclipse .settings .cache __pycache__
    .parcel-cache .pytest_cache .mypy_cache .ruff_cache .tox .nox tmp temp .tmp
    coverage .nyc_output htmlcov .docker .terraform .serverless .DS_Store Thumbs.db
    desktop.ini .gradle .m2 .cocoapods .dart_tool .pub-cache .angular .svelte-kit
    .astro .snz1dp .eggs *.egg-info .gotestcache .tap
    `
    .split(/\s+/)
    .filter(Boolean),
);

const BINARY_EXTENSIONS: ReadonlySet<string> = new Set(
  `
    .png .jpg .jpeg .gif .bmp .ico .webp .avif .tiff .tif .mp3 .mp4 .wav .ogg
    .flac .aac .avi .mov .wmv .flv .mkv .webm .zip .tar .gz .bz2 .xz .7z .rar
    .zst .exe .dll .so .dylib .a .o .obj .lib .pdf .doc .docx .xls .xlsx .ppt
    .pptx .woff .woff2 .ttf .eot .otf .class .pyc .pyo .jar .war .ear .sqlite
    .db .mdb .iso .img .dmg .bin .dat .lock .svg .wasm
    `
    .split(/\s+/)
    .filter(Boolean),
);

const SEARCH_FILES_MAX_RESULTS = 200;
const DEFAULT_MAX_RESULTS = 100;
const DEFAULT_MAX_FILE_BYTES = 1_000_000;
const NUL_PROBE_BYTES = 512;

type GlobFilter = { readonly regex: RegExp; readonly hasSlash: boolean };

/** Visits one directory; returns the sub-directories to descend into, or `null` to stop. */
type DirectoryVisitor = (
  directory: string,
  names: string[],
  files: string[],
) => Promise<string[] | null>;

export interface SearchPluginOptions {
  readonly maxResults?: number;
  readonly maxFileBytes?: number;
}

/** `search`/`grep`, `glob_files` and `search_files`, confined to a workspace root. */
export class SearchPlugin {
  readonly root: string;
  readonly maxResults: number;
  readonly maxFileBytes: number;

  constructor(sandboxRoot: string, init: SearchPluginOptions = {}) {
    const maxResults = init.maxResults ?? DEFAULT_MAX_RESULTS;
    const maxFileBytes = init.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    if (!(maxResults > 0) || !(maxFileBytes > 0)) {
      throw new RangeError("Search limits must be positive");
    }
    this.root = resolvePath(sandboxRoot);
    this.maxResults = maxResults;
    this.maxFileBytes = maxFileBytes;
  }

  async search(call: ToolCall, init: { readonly root?: string } = {}): Promise<ToolResult> {
    try {
      const workspace = resolvePath(init.root ?? this.root);
      const args = toolCallArguments(call);
      const pattern = args["pattern"];
      if (typeof pattern !== "string") {
        throw new Error("Missing 'pattern' argument");
      }
      const root = await this.resolveRoot(args, workspace, "Path escapes sandbox");
      const expression = compile(args["regex"] === true ? pattern : escapeRegExp(pattern));
      const matches: Record<string, unknown>[] = [];
      let truncated = false;
      await walkTree(root, async (directory, names, files) => {
        // The walk starts at root, so a root inside an excluded dir is still searched.
        const kept: string[] = [];
        for (const name of names) {
          const full = path.join(directory, name);
          if (
            FILE_SEARCH_SKIP_DIRS.has(name) ||
            (await lstat(full)).isSymbolicLink() ||
            !isInside(workspace, await realpath(full))
          ) {
            continue;
          }
          kept.push(name);
        }
        for (const name of [...files].sort(compareStrings)) {
          const target = path.join(directory, name);
          const info = await lstat(target);
          const resolved = info.isSymbolicLink() ? undefined : await realpath(target);
          if (!resolved || !info.isFile() || !isInside(workspace, resolved)) {
            continue;
          }
          const content = await readText(resolved, this.maxFileBytes);
          if (content === undefined) {
            continue;
          }
          for (const [index, line] of splitLines(content).entries()) {
            if (!expression.test(line)) {
              continue;
            }
            matches.push({
              file: toPosix(path.relative(workspace, resolved)),
              line: index + 1,
              content: line.trim(),
            });
            if (matches.length >= this.maxResults) {
              truncated = true;
              break;
            }
          }
          if (truncated) {
            break;
          }
        }
        return truncated ? null : kept;
      });
      return ToolResult.ok(call.id, {
        matches,
        totalMatches: matches.length,
        truncated,
      });
    } catch (error) {
      return ToolResult.fail(call.id, `Search failed: ${redact(failureMessage(error))}`);
    }
  }

  async glob(call: ToolCall, init: { readonly root?: string } = {}): Promise<ToolResult> {
    try {
      const workspace = resolvePath(init.root ?? this.root);
      const args = toolCallArguments(call);
      const pattern = args["pattern"];
      if (
        typeof pattern !== "string" ||
        !pattern ||
        path.isAbsolute(pattern) ||
        pattern.split(/[\\/]/).includes("..")
      ) {
        throw new Error("Missing or unsafe 'pattern' argument");
      }
      const root = await this.resolveRoot(
        args,
        workspace,
        "Path escapes sandbox or is not a directory",
        true,
      );
      const expression = compile(`^${globToRegex(pattern)}$`);
      const matches: string[] = [];
      await walkTree(root, async (directory, names, files) => {
        const kept: string[] = [];
        for (const name of names) {
          if (!(await lstat(path.join(directory, name))).isSymbolicLink()) {
            kept.push(name);
          }
        }
        for (const name of files) {
          const target = path.join(directory, name);
          const info = await lstat(target);
          const resolved = info.isSymbolicLink() ? undefined : await realpath(target);
          if (!resolved || !info.isFile() || !isInside(workspace, resolved)) {
            continue;
          }
          if (expression.test(toPosix(path.relative(root, resolved)))) {
            matches.push(toPosix(path.relative(workspace, resolved)));
          }
        }
        return kept;
      });
      matches.sort(compareStrings);
      const truncated = matches.length > this.maxResults;
      return ToolResult.ok(call.id, {
        files: truncated ? matches.slice(0, this.maxResults) : matches,
        count: Math.min(matches.length, this.maxResults),
        truncated,
      });
    } catch (error) {
      return ToolResult.fail(call.id, `Glob failed: ${redact(failureMessage(error))}`);
    }
  }

  async searchFiles(call: ToolCall, init: { readonly root?: string } = {}): Promise<ToolResult> {
    try {
      const workspace = resolvePath(init.root ?? this.root);
      const args = toolCallArguments(call);
      const pattern = args["pattern"];
      if (typeof pattern !== "string") {
        throw new Error("Missing 'pattern' argument");
      }
      const root = await this.resolveRoot(args, workspace, "Path escapes sandbox");
      const caseSensitive = boolean(args, "caseSensitive", true);
      const isRegexp = boolean(args, "isRegexp", false);
      const includeHidden = boolean(args, "includeHidden", false);
      const includeExcludedDirs = boolean(args, "includeExcludedDirs", false);
      const rawMode = args["outputMode"];
      const mode = rawMode === "files_with_matches" || rawMode === "count" ? rawMode : "content";
      const maxResults = Math.min(
        positiveInt(args, "maxResults", SEARCH_FILES_MAX_RESULTS),
        SEARCH_FILES_MAX_RESULTS,
      );
      const offset = positiveInt(args, "offset", 0);
      const expression = compile(
        isRegexp ? pattern : escapeRegExp(pattern),
        caseSensitive ? undefined : "i",
      );
      const globRegex = compileGlob(args["glob"]);
      const includes = compileGlobs(args["includePatterns"]);
      const excludes = compileGlobs(args["excludePatterns"]);
      const matches: Record<string, unknown>[] = [];
      const fileCounts = new Map<string, number>();
      let total = 0;
      const rootIsFile = !(await stat(root)).isDirectory();
      let stopped = false;
      for (const candidate of await this.candidates(root, includeHidden, includeExcludedDirs)) {
        const relative = rootIsFile
          ? path.basename(candidate)
          : toPosix(path.relative(root, candidate));
        if (globRegex && !globRegex.test(relative)) {
          continue;
        }
        if (includes.length > 0 && !matchesGlobs(includes, relative)) {
          continue;
        }
        if (matchesGlobs(excludes, relative, true)) {
          continue;
        }
        if (BINARY_EXTENSIONS.has(suffix(path.basename(candidate)))) {
          continue;
        }
        if (!includeExcludedDirs && FILE_SEARCH_SKIP_DIRS.has(path.basename(candidate))) {
          continue;
        }
        const text = await readTextFile(candidate);
        if (text === undefined) {
          continue;
        }
        let fileCount = 0;
        for (const [index, line] of splitUniversalLines(text).entries()) {
          if (!expression.test(line)) {
            continue;
          }
          total += 1;
          fileCount += 1;
          if (mode !== "content") {
            continue;
          }
          if (total > offset && matches.length < maxResults) {
            matches.push({
              path: toPosix(path.relative(workspace, candidate)),
              relative_path: relative,
              line: index + 1,
              text: line.trimEnd(),
            });
          }
          if (matches.length >= maxResults) {
            stopped = true;
            break;
          }
        }
        if (mode === "files_with_matches" && fileCount > 0) {
          fileCounts.set(relative, fileCount);
          if (fileCounts.size >= maxResults) {
            stopped = true;
          }
        }
        if (stopped) {
          break;
        }
      }
      const rootIsWorkspace = root === workspace;
      const result: Record<string, unknown> = {
        root: rootIsWorkspace ? "." : toPosix(path.relative(workspace, root)),
        engine: "node",
        output_mode: mode,
        total_matches: total,
      };
      if (mode === "content") {
        Object.assign(result, {
          matches,
          count: matches.length,
          offset,
          has_more: matches.length >= maxResults,
        });
      } else if (mode === "files_with_matches") {
        Object.assign(result, {
          files: [...fileCounts]
            .sort(([left], [right]) => compareStrings(left, right))
            .map(([name, count]) => ({ relative_path: name, count })),
          count: fileCounts.size,
        });
      } else {
        Object.assign(result, { matches: [], count: total });
      }
      return ToolResult.ok(call.id, result);
    } catch (error) {
      return ToolResult.fail(call.id, `Search files failed: ${redact(failureMessage(error))}`);
    }
  }

  private async resolveRoot(
    args: Readonly<Record<string, unknown>>,
    workspace: string,
    escapeMessage: string,
    requireDirectory = false,
  ): Promise<string> {
    const rawPath = args["path"] === undefined ? "." : args["path"];
    if (typeof rawPath !== "string") {
      throw new Error("path must be a string");
    }
    const root = await realpath(path.resolve(workspace, rawPath));
    if (!isInside(workspace, root) || (requireDirectory && !(await stat(root)).isDirectory())) {
      throw new Error(escapeMessage);
    }
    return root;
  }

  private async candidates(
    root: string,
    includeHidden: boolean,
    includeExcludedDirs: boolean,
  ): Promise<string[]> {
    const rootInfo = await lstat(root);
    if (!rootInfo.isDirectory()) {
      return rootInfo.isSymbolicLink() ? [] : [root];
    }
    const found: string[] = [];
    await walkTree(root, async (directory, names, files) => {
      const kept: string[] = [];
      for (const name of names) {
        const allowed =
          (includeExcludedDirs || !FILE_SEARCH_SKIP_DIRS.has(name)) &&
          (includeHidden || !name.startsWith(".")) &&
          !(await lstat(path.join(directory, name))).isSymbolicLink();
        if (allowed) {
          kept.push(name);
        }
      }
      for (const name of files) {
        if (
          (!includeExcludedDirs && FILE_SEARCH_SKIP_DIRS.has(name)) ||
          (!includeHidden && name.startsWith("."))
        ) {
          continue;
        }
        const target = path.join(directory, name);
        const info = await lstat(target);
        if (info.isSymbolicLink() || !info.isFile()) {
          continue;
        }
        found.push(target);
      }
      return kept;
    });
    return found.sort(comparePaths);
  }

  static register(
    manager: PluginManager,
    sandboxRoot: string,
    init: SearchPluginOptions = {},
  ): SearchPlugin {
    const plugin = new SearchPlugin(sandboxRoot, init);
    const schema = {
      pattern: { type: "string" },
      path: { type: "string" },
      regex: { type: "boolean" },
    };
    for (const name of ["search", "grep"]) {
      manager.register(
        name,
        (context: ToolExecutionContext, call) => plugin.search(call, rootOf(context)),
        {
          definition: toolDefinition(name, "Search text in workspace files", schema, {
            required: ["pattern"],
          }),
        },
      );
    }
    manager.register("glob_files", (context, call) => plugin.glob(call, rootOf(context)), {
      definition: toolDefinition(
        "glob_files",
        "List sandbox files matching a glob pattern",
        { pattern: { type: "string" }, path: { type: "string" } },
        { required: ["pattern"] },
      ),
    });
    manager.register("search_files", (context, call) => plugin.searchFiles(call, rootOf(context)), {
      definition: toolDefinition(
        "search_files",
        "Search workspace files with the platform search_files contract.",
        {
          pattern: { type: "string" },
          path: { type: "string" },
          caseSensitive: { type: "boolean" },
          isRegexp: { type: "boolean" },
          includeHidden: { type: "boolean" },
          includeExcludedDirs: { type: "boolean" },
          outputMode: { type: "string" },
          maxResults: { type: "integer" },
          offset: { type: "integer" },
          glob: { type: "string" },
          includePatterns: { type: "array", items: { type: "string" } },
          excludePatterns: { type: "array", items: { type: "string" } },
        },
        { required: ["pattern"] },
      ),
    });
    return plugin;
  }
}

function rootOf(context: ToolExecutionContext): { readonly root?: string } {
  return { root: context.workspace };
}

async function walkTree(directory: string, visit: DirectoryVisitor): Promise<void> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    // Unreadable directories are skipped, as with os.walk's default error handling.
    return;
  }
  const names: string[] = [];
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.isFile()) {
      files.push(entry.name);
    } else if (entry.isDirectory() || entry.isSymbolicLink()) {
      names.push(entry.name);
    } else if ((await lstat(path.join(directory, entry.name))).isFile()) {
      files.push(entry.name);
    } else {
      names.push(entry.name);
    }
  }
  const kept = await visit(directory, names, files);
  if (kept === null) {
    return;
  }
  for (const name of kept) {
    await walkTree(path.join(directory, name), visit);
  }
}

async function readText(target: string, maxFileBytes: number): Promise<string | undefined> {
  try {
    if ((await stat(target)).size > maxFileBytes) {
      return undefined;
    }
    return decodeUtf8(await readFile(target));
  } catch (error) {
    if (isSkippableReadError(error)) {
      return undefined;
    }
    throw error;
  }
}

async function readTextFile(target: string): Promise<string | undefined> {
  try {
    const raw = await readFile(target);
    if (raw.subarray(0, NUL_PROBE_BYTES).includes(0)) {
      return undefined;
    }
    return decodeUtf8(raw);
  } catch (error) {
    if (isSkippableReadError(error)) {
      return undefined;
    }
    throw error;
  }
}

function resolvePath(target: string): string {
  const absolute = path.resolve(target);
  try {
    return realpathSync(absolute);
  } catch (error) {
    if (!isErrno(error, "ENOENT")) {
      throw error;
    }
  }
  const parent = path.dirname(absolute);
  if (parent === absolute) {
    return absolute;
  }
  return path.join(resolvePath(parent), path.basename(absolute));
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === code;
}

function isSkippableReadError(error: unknown): boolean {
  if (error instanceof TypeError) {
    return true;
  }
  return (
    typeof error === "object" &&
    error !== null &&
    typeof (error as { code?: unknown }).code === "string"
  );
}

function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function toPosix(value: string): string {
  return value.split(path.sep).join("/");
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function comparePaths(left: string, right: string): number {
  const leftParts = left.split(path.sep);
  const rightParts = right.split(path.sep);
  const length = Math.min(leftParts.length, rightParts.length);
  for (let index = 0; index < length; index += 1) {
    const order = compareStrings(leftParts[index] ?? "", rightParts[index] ?? "");
    if (order !== 0) {
      return order;
    }
  }
  return leftParts.length - rightParts.length;
}

function suffix(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).toLowerCase() : "";
}

function decodeUtf8(raw: Buffer): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(raw);
}

// Python's str.splitlines() boundary set, including the file/group separators.
const SPLIT_LINES = new RegExp(
  `\\r\\n|[\\n\\r\\v\\f${String.fromCharCode(0x1c, 0x1d, 0x1e, 0x85)}\\u2028\\u2029]`,
);

function splitLines(text: string): string[] {
  return text === "" ? [] : text.split(SPLIT_LINES);
}

function splitUniversalLines(text: string): string[] {
  const lines = text.split(/\r\n|\r|\n/);
  return lines.at(-1) === "" ? lines.slice(0, -1) : lines;
}

function compile(pattern: string, flags?: string): RegExp {
  return new RegExp(pattern, flags);
}

function escapeRegExp(pattern: string): string {
  return pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function boolean(args: Readonly<Record<string, unknown>>, name: string, fallback: boolean) {
  const value = args[name];
  return typeof value === "boolean" ? value : fallback;
}

function positiveInt(args: Readonly<Record<string, unknown>>, name: string, fallback: number) {
  const value = args[name];
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

function compileGlob(value: unknown): RegExp | undefined {
  return typeof value === "string" && value ? compile(`^${globToRegex(value)}$`) : undefined;
}

function compileGlobs(value: unknown): GlobFilter[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const items: unknown[] = value;
  const filters: GlobFilter[] = [];
  for (const item of items) {
    const regex = compileGlob(item);
    if (regex) {
      filters.push({ regex, hasSlash: typeof item === "string" && item.includes("/") });
    }
  }
  return filters;
}

function matchesGlobs(filters: readonly GlobFilter[], relative: string, ancestors = false) {
  const hit = (target: string): boolean =>
    filters.some(({ regex, hasSlash }) =>
      regex.test(hasSlash ? target : target.slice(target.lastIndexOf("/") + 1)),
    );
  if (hit(relative)) {
    return true;
  }
  if (!ancestors) {
    return false;
  }
  let index = relative.lastIndexOf("/");
  while (index > 0) {
    if (hit(relative.slice(0, index))) {
      return true;
    }
    index = relative.lastIndexOf("/", index - 1);
  }
  return false;
}

function globToRegex(pattern: string): string {
  // Follows the Java translation: `**/` matches zero directories, and +()|^$ are
  // escaped literally (Electron leaves them as regex metacharacters).
  const parts: string[] = [];
  let index = 0;
  while (index < pattern.length) {
    const char = pattern[index] ?? "";
    if (char === "*") {
      if (pattern.startsWith("**/", index)) {
        parts.push("(?:.*/)?");
        index += 3;
      } else if (pattern.startsWith("**", index)) {
        parts.push(".*");
        index += 2;
      } else {
        parts.push("[^/]*");
        index += 1;
      }
    } else if (char === "?") {
      parts.push("[^/]");
      index += 1;
    } else if (char === "{") {
      const close = matchingBrace(pattern, index);
      if (close < 0) {
        parts.push("\\{");
        index += 1;
      } else {
        const alternatives = splitAlternatives(pattern.slice(index + 1, close));
        parts.push(`(?:${alternatives.map(globToRegex).join("|")})`);
        index = close + 1;
      }
    } else if (char === "[") {
      const close = classEnd(pattern, index);
      if (close < 0) {
        parts.push("\\[");
        index += 1;
      } else {
        let body = pattern.slice(index + 1, close);
        if (body.startsWith("!")) {
          body = `^${body.slice(1)}`;
        }
        // JavaScript cannot hold a leading `]` inside a class unless it is escaped.
        parts.push(`[${body.replace(/^]/, "\\]")}]`);
        index = close + 1;
      }
    } else if (".\\+()^$|]".includes(char)) {
      parts.push(`\\${char}`);
      index += 1;
    } else {
      parts.push(char);
      index += 1;
    }
  }
  return parts.join("");
}

function matchingBrace(pattern: string, start: number): number {
  let depth = 0;
  for (let index = start; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return -1;
}

function splitAlternatives(inner: string): string[] {
  const parts: string[] = [];
  let current = "";
  let depth = 0;
  for (const char of inner) {
    if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
    }
    if (char === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  parts.push(current);
  return parts;
}

function classEnd(pattern: string, start: number): number {
  let index = start + 1;
  if (pattern[index] === "!" || pattern[index] === "^") {
    index += 1;
  }
  if (pattern[index] === "]") {
    index += 1;
  }
  while (index < pattern.length) {
    if (pattern[index] === "]") {
      return index;
    }
    index += 1;
  }
  return -1;
}
