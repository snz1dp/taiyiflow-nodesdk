import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import AdmZip from "adm-zip";
import type { ClientSkillFile, SkillDefinition } from "./models.js";

export const MAX_ARCHIVE_ENTRIES = 64;
export const MAX_ARCHIVE_ENTRY_BYTES = 1_000_000;
export const MAX_ARCHIVE_TOTAL_BYTES = 4_000_000;

const EXTENSIONS: ReadonlySet<string> = new Set([
  "md",
  "txt",
  "json",
  "yaml",
  "yml",
  "csv",
  "xml",
  "html",
  "css",
  "js",
  "ts",
  "py",
  "sh",
  "png",
  "jpg",
  "jpeg",
  "webp",
]);
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const FILE_TYPE_MASK = 0o170000;
const LINK_OR_FIFO_TYPES: ReadonlySet<number> = new Set([0o120000, 0o010000]);

export function validateSkillSlug(slug: string): void {
  if (!SLUG.test(slug) || slug.length > 64) {
    throw new RangeError("Skill slug must use lowercase letters, digits and hyphens");
  }
}

export function safeArchivePath(value: string): string {
  if (
    !value ||
    !value.trim() ||
    value.includes("\0") ||
    value.startsWith("/") ||
    value.startsWith("\\") ||
    value.includes("\\") ||
    /^[A-Za-z]:/.test(value)
  ) {
    throw new RangeError("Unsafe skill archive path");
  }
  const parts = value.split("/").filter((part) => part && part !== ".");
  if (parts.includes("..") || parts.length > 8) {
    throw new RangeError("Unsafe skill archive path");
  }
  if (parts.some((part) => part.startsWith("."))) {
    throw new RangeError("Hidden skill archive entries are forbidden");
  }
  const last = parts.at(-1) ?? "";
  const lastDot = last.lastIndexOf(".");
  const suffix = lastDot > 0 ? last.slice(lastDot + 1).toLowerCase() : "";
  if (!suffix || !EXTENSIONS.has(suffix)) {
    throw new RangeError("Unsupported skill archive file type");
  }
  return parts.join("/");
}

/** Packs a validated local skill into `{slug}/SKILL.md` plus its declared files. */
export async function createSkillArchive(skill: SkillDefinition): Promise<Uint8Array> {
  if (
    skill.skillFile === undefined ||
    skill.skillDir === undefined ||
    skill.slug === undefined ||
    !SLUG.test(skill.slug)
  ) {
    throw new RangeError("Only a validated local skill can be uploaded");
  }
  const slug = skill.slug;
  const root = await realpath(skill.skillDir);
  const declared: ClientSkillFile[] = [{ path: "SKILL.md" }, ...skill.files];
  if (declared.length > MAX_ARCHIVE_ENTRIES) {
    throw new RangeError("Too many skill archive entries");
  }
  const written = new Set<string>();
  const archive = new AdmZip();
  for (const declaration of declared) {
    const relative = safeArchivePath(declaration.path);
    if (written.has(relative)) {
      continue;
    }
    written.add(relative);
    const source = path.join(root, ...relative.split("/"));
    let details;
    try {
      details = await lstat(source);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new RangeError("Declared skill file is not a regular file");
      }
      throw error;
    }
    if (details.isSymbolicLink() || !details.isFile()) {
      throw new RangeError("Declared skill file is not a regular file");
    }
    const real = await realpath(source);
    if (!isWithin(root, real) || details.size > MAX_ARCHIVE_ENTRY_BYTES) {
      throw new RangeError("Declared skill file exceeds safety limits");
    }
    // DEFLATE, as Python's zipfile default; adm-zip would otherwise store entries uncompressed.
    archive.addFile(`${slug}/${relative}`, await readFile(real)).header.method = 8;
  }
  const content = archive.toBuffer();
  if (content.length > MAX_ARCHIVE_TOTAL_BYTES) {
    throw new RangeError("Skill archive is too large");
  }
  return new Uint8Array(content);
}

/** Inflates an uploaded package under the expansion limits; returns relative path to content. */
export async function inspectSkillArchive(archive: Uint8Array): Promise<Map<string, Uint8Array>> {
  if (!archive.length || archive.length > MAX_ARCHIVE_TOTAL_BYTES * 2) {
    throw new RangeError("Invalid skill archive size");
  }
  const entries = new Map<string, Uint8Array>();
  let total = 0;
  try {
    const infos = new AdmZip(Buffer.from(archive)).getEntries();
    if (infos.length > MAX_ARCHIVE_ENTRIES) {
      throw new RangeError("Too many skill archive entries");
    }
    for (const info of infos) {
      const mode = info.header.attr >>> 16;
      if (LINK_OR_FIFO_TYPES.has(mode & FILE_TYPE_MASK)) {
        throw new RangeError("Archive links are forbidden");
      }
      if (info.entryName.endsWith("/")) {
        continue;
      }
      const name = safeArchivePath(info.entryName);
      if (entries.has(name)) {
        throw new RangeError("Duplicate skill archive entry");
      }
      if (info.header.size > MAX_ARCHIVE_ENTRY_BYTES) {
        throw new RangeError("Skill archive entry is too large");
      }
      const content = info.getData();
      if (content.length > MAX_ARCHIVE_ENTRY_BYTES) {
        throw new RangeError("Skill archive entry is too large");
      }
      total += content.length;
      if (
        total > MAX_ARCHIVE_TOTAL_BYTES ||
        (info.header.compressedSize > 0 && content.length > info.header.compressedSize * 200)
      ) {
        throw new RangeError("Skill archive exceeds expansion limits");
      }
      entries.set(name, new Uint8Array(content));
    }
  } catch (error) {
    if (error instanceof RangeError) {
      throw error;
    }
    throw new RangeError("Invalid skill archive", { cause: error });
  }
  if (total > archive.length * 200 + 1024) {
    throw new RangeError("Suspicious archive compression ratio");
  }
  let documents = 0;
  for (const [name, content] of entries) {
    if (name !== "SKILL.md" && !name.endsWith("/SKILL.md")) {
      continue;
    }
    if (startsWithFrontmatter(content)) {
      documents += 1;
    }
  }
  if (documents !== 1) {
    throw new RangeError("Skill archive must contain one SKILL.md");
  }
  return entries;
}

export async function readDeclaredSkillFile(
  skill: SkillDefinition,
  requested: string,
): Promise<string> {
  const relative = safeArchivePath(requested);
  if (skill.skillDir === undefined || !skill.files.some((item) => item.path === relative)) {
    throw new RangeError("File is not declared by the skill");
  }
  try {
    const root = await realpath(skill.skillDir);
    const source = path.join(root, ...relative.split("/"));
    const details = await lstat(source);
    if (details.isSymbolicLink() || !details.isFile() || details.size > MAX_ARCHIVE_ENTRY_BYTES) {
      throw new RangeError("Declared skill file is unavailable");
    }
    const real = await realpath(source);
    if (!isWithin(root, real)) {
      throw new RangeError("Declared skill file is unavailable");
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(await readFile(real));
  } catch (error) {
    if (error instanceof RangeError) {
      throw error;
    }
    throw new RangeError("Declared skill file is unavailable", { cause: error });
  }
}

function startsWithFrontmatter(content: Uint8Array): boolean {
  try {
    return decodeUtf8(content).startsWith("---");
  } catch {
    return false;
  }
}

function decodeUtf8(content: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(content);
}

function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}
