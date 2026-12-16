import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as root from "../../src/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const docsDirectory = path.join(here, "../../docs");
const REFERENCE = "api-reference.md";
const pages = readdirSync(docsDirectory)
  .filter((name) => name.endsWith(".md") && name !== REFERENCE)
  .sort();
const textOf = (name: string): string => readFileSync(path.join(docsDirectory, name), "utf8");

const SOURCES: Readonly<Record<string, Record<string, unknown>>> = {
  "taiyiflow-sdk": root,
  "taiyiflow-sdk/otel": await import("../../src/otel/index.js"),
  "taiyiflow-sdk/browser": await import("../../src/browser/index.js"),
  "taiyiflow-sdk/worker": await import("../../src/worker/index.js"),
};

/** Same rule VitePress applies to page headings. */
function slug(text: string): string {
  return (
    text
      .normalize("NFKD")
      .replace(/[\u0300-\u036F]/g, "")
      // eslint-disable-next-line no-control-regex -- mirrors VitePress, which strips control characters
      .replace(/[\u0000-\u001f]/g, "")
      .replace(/[\s~`!@#$%^&*()\-_+=[\]{}|\\;:"'“”‘’<>,.?/]+/g, "-")
      .replace(/-{2,}/g, "-")
      .replace(/^-+|-+$/g, "")
      .replace(/^(\d)/, "_$1")
      .toLowerCase()
  );
}

/** Page content without front matter and fenced code blocks. */
function prose(text: string): string {
  return text.replace(/^---\n[\s\S]*?\n---\n/, "").replace(/^```[^\n]*\n[\s\S]*?^```\s*$/gm, "");
}

function anchorsOf(text: string): Set<string> {
  return new Set(
    [...prose(text).matchAll(/^#{1,6}\s+(.+)$/gm)].map((match) => slug(match[1]!.trim())),
  );
}

/** Every symbol the documentation imports must be a public export of the entry it names. */
describe("docs", () => {
  it.each(pages)("imports only exported symbols (%s)", async (page) => {
    const reference = textOf(REFERENCE);
    const blocks = [...textOf(page).matchAll(/```ts\n([\s\S]*?)```/g)].map((match) => match[1]!);
    const imported: { entry: string; name: string; typeOnly: boolean }[] = [];
    for (const block of blocks) {
      for (const match of block.matchAll(/import\s*\{([^}]*)\}\s*from\s*"(taiyiflow-sdk[^"]*)"/g)) {
        expect(Object.hasOwn(SOURCES, match[2]!), `${page} imports from ${match[2]}`).toBe(true);
        for (const item of match[1]!.split(",")) {
          const parts = item.trim().split(/\s+/);
          if (parts.length === 0 || parts[0] === "") {
            continue;
          }
          imported.push({
            entry: match[2]!,
            name: parts.at(-1)!,
            typeOnly: parts[0] === "type",
          });
        }
      }
    }
    for (const item of imported) {
      expect(reference, `${item.entry} documents ${item.name}`).toContain(`#### \`${item.name}\``);
      if (!item.typeOnly) {
        expect(
          Object.hasOwn(SOURCES[item.entry]!, item.name),
          `${item.entry} exports ${item.name}`,
        ).toBe(true);
      }
    }
  });

  it("shows a meaningful number of typed examples", () => {
    const typed = pages
      .map((page) => [...textOf(page).matchAll(/```ts\n/g)].length)
      .reduce((sum, count) => sum + count, 0);
    expect(typed).toBeGreaterThan(40);
  });

  it.each(pages)("links only to existing documents and anchors (%s)", (page) => {
    const own = anchorsOf(textOf(page));
    for (const match of prose(textOf(page)).matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = match[1]!;
      if (/^(https?:|mailto:)/.test(target)) {
        continue;
      }
      const [, filePart, anchor] = /^(?:\/)?([^#]*)(?:#(.*))?$/.exec(target)!;
      const file =
        filePart === "" ? page : filePart!.endsWith(".md") ? filePart! : `${filePart}.md`;
      if (file !== page) {
        const absolute = filePart!.startsWith("/")
          ? path.join(docsDirectory, file)
          : path.resolve(docsDirectory, file);
        expect(() => readFileSync(absolute, "utf8"), target).not.toThrow();
      }
      if (anchor) {
        const targetText =
          file === page ? textOf(page) : readFileSync(path.resolve(docsDirectory, file), "utf8");
        const anchors = file === page ? own : anchorsOf(targetText);
        expect(anchors.has(decodeURIComponent(anchor!)), `${page} links to ${target}`).toBe(true);
      }
    }
  });

  it("lists every page in the site sidebar or navigation", () => {
    const config = readFileSync(path.join(docsDirectory, ".vitepress/config.mjs"), "utf8");
    const linked = new Set(
      [...config.matchAll(/link:\s*"\/([^"]*)"/g)].map((match) =>
        match[1] === "" ? "index.md" : `${match[1]}.md`,
      ),
    );
    expect(pages.filter((page) => !linked.has(page))).toEqual([]);
  });
});
