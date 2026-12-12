import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as root from "../../src/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const handbook = readFileSync(path.join(here, "../../docs/handbook.md"), "utf8");
const reference = readFileSync(path.join(here, "../../docs/api-reference.md"), "utf8");

const SOURCES: Readonly<Record<string, Record<string, unknown>>> = { "taiyiflow-sdk": root };

/** Every symbol the handbook imports must be a public export of the entry it names. */
describe("handbook", () => {
  const blocks = [...handbook.matchAll(/```ts\n([\s\S]*?)```/g)].map((match) => match[1]!);

  it("imports only exported symbols", async () => {
    const sources = { ...SOURCES };
    sources["taiyiflow-sdk/otel"] = await import("../../src/otel/index.js");
    sources["taiyiflow-sdk/browser"] = await import("../../src/browser/index.js");
    const imported: { entry: string; name: string; typeOnly: boolean }[] = [];
    for (const block of blocks) {
      for (const match of block.matchAll(
        /import\s*\{([^}]*)\}\s*from\s*"(taiyiflow-sdk(?:\/[a-z]+)?)"/g,
      )) {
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
    expect(imported.length).toBeGreaterThan(20);
    for (const item of imported) {
      expect(reference, `${item.entry} documents ${item.name}`).toContain(`#### \`${item.name}\``);
      if (!item.typeOnly) {
        expect(
          Object.hasOwn(sources[item.entry]!, item.name),
          `${item.entry} exports ${item.name}`,
        ).toBe(true);
      }
    }
  });

  it("links only to documents that exist", () => {
    for (const match of handbook.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
      expect(
        readFileSync(path.join(here, "../../docs", match[1]!), "utf8").length,
        match[1],
      ).toBeGreaterThan(0);
    }
  });
});
