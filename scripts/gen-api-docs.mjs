// Generates docs/api-reference.md from the compiled public declarations, so the reference
// cannot drift from what the package actually exports. Requires `npm run build` first.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const target = path.join(root, "docs", "api-reference.md");
const ENTRIES = [
  { file: "index.d.ts", title: "包根 `taiyiflow-sdk`" },
  { file: "otel/index.d.ts", title: "子路径 `taiyiflow-sdk/otel`" },
  { file: "browser/index.d.ts", title: "子路径 `taiyiflow-sdk/browser`" },
  { file: "worker/index.d.ts", title: "子路径 `taiyiflow-sdk/worker`" },
];

const compact = (text) => text.replace(/\s+/g, " ").trim();
const clip = (text, limit) => (text.length <= limit ? text : `${text.slice(0, limit - 1)}…`);

function summary(node) {
  const parts = ts
    .getJSDocCommentsAndTags(node)
    .map((part) => (typeof part === "string" ? part : part.getText()));
  const text = compact(
    parts
      .join(" ")
      .replace(/\/\*\*|\*\//g, "")
      .replace(/(^|\s)\*(?=\s)/g, " "),
  ).replace(/@((param|returns?|remarks|example|internal|deprecated)\b[\s\S]*)$/, "");
  return clip(text, 400);
}

function slug(title) {
  return title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .trim()
    .replace(/\s+/g, "-");
}

function memberLines(declaration) {
  const lines = [];
  for (const member of declaration.members ?? []) {
    if (
      ts.getCombinedModifierFlags(member) &
      (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)
    ) {
      continue;
    }
    const name = member.name ? member.name.getText() : "constructor";
    if (
      (ts.isPropertyDeclaration(member) || ts.isMethodSignature(member)) &&
      name === "constructor"
    ) {
      continue;
    }
    const text = compact(member.getText())
      .replace(/^declare\s+/, "")
      .replace(/^(public|readonly|abstract|declare)\s+/g, "");
    const note = summary(member);
    lines.push(`- \`${clip(text.split(/[;{]/)[0], 160)}\`${note ? ` — ${note}` : ""}`);
  }
  return lines;
}

function render(entry) {
  const file = path.join(root, "dist", entry.file);
  if (!existsSync(file)) {
    throw new Error(`${file} is missing; run npm run build first`);
  }
  const program = ts.createProgram([file], { skipLibCheck: true });
  const typeChecker = program.getTypeChecker();
  const source = program.getSourceFile(file);
  const moduleSymbol = typeChecker.getSymbolAtLocation(source);
  const modules = new Map();
  for (const symbol of typeChecker.getExportsOfModule(moduleSymbol)) {
    const resolved =
      symbol.flags & ts.SymbolFlags.Alias ? typeChecker.getAliasedSymbol(symbol) : symbol;
    const declaration = resolved.declarations?.find((item) =>
      item.getSourceFile().fileName.startsWith(path.join(root, "dist")),
    );
    if (!declaration) {
      throw new Error(`cannot locate the declaration of exported symbol ${symbol.name}`);
    }
    const from = declaration.getSourceFile().fileName.slice(path.join(root, "dist").length + 1);
    const module = `src/${from.replace(/\.d\.ts$/, ".ts")}`;
    const isType =
      declaration.kind === ts.SyntaxKind.InterfaceDeclaration ||
      declaration.kind === ts.SyntaxKind.TypeAliasDeclaration;
    const keyword =
      {
        [ts.SyntaxKind.ClassDeclaration]: "class",
        [ts.SyntaxKind.InterfaceDeclaration]: "interface",
        [ts.SyntaxKind.TypeAliasDeclaration]: "type",
        [ts.SyntaxKind.FunctionDeclaration]: "function",
        [ts.SyntaxKind.EnumDeclaration]: "enum",
        [ts.SyntaxKind.VariableStatement]: "const",
      }[declaration.kind] ?? (isType ? "type" : "value");
    const text = compact(declaration.getText())
      .replace(/^(export\s+)?declare\s+/, "")
      .replace(/^export\s+/, "");
    if (!modules.has(module)) {
      modules.set(module, []);
    }
    modules.get(module).push({
      name: symbol.name,
      keyword,
      isType,
      text,
      note: summary(declaration),
      members:
        ts.isClassDeclaration(declaration) || ts.isInterfaceDeclaration(declaration)
          ? memberLines(declaration)
          : [],
    });
  }
  return modules;
}

const KINDS = {
  class: "类",
  interface: "接口",
  type: "类型",
  function: "函数",
  enum: "枚举",
  const: "常量",
  value: "值",
};

const sections = ENTRIES.map((entry) => ({ entry, modules: render(entry) }));
const lines = [
  "# API 参考",
  "",
  "> 本文件由 `npm run docs:api` 从 `dist` 中的类型声明生成，请勿手工修改；`npm run docs:check` 校验它与代码一致。",
  "> 这里列出每个导出符号的用途和成员签名，完整类型以编辑器提示和 `dist/*.d.ts` 为准。",
  "",
  "## 入口",
  "",
  "- 包根 `taiyiflow-sdk`：`TaiyiAgent`、会话、传输、工具、插件、技能、MCP、协同与数字员工。",
  "- 子路径 `taiyiflow-sdk/otel`：可选的 OpenTelemetry 适配器，需要自行安装 `@opentelemetry/api`。",
  "- 子路径 `taiyiflow-sdk/browser`：可选浏览器能力的类型与运行时，需要自行安装 `playwright-core`。",
  "",
  "模块路径为 `src/` 下的源文件，符号在模块内按导出顺序排列。用法与示例见[文档站](index.md)的各篇指南，按主题查找符号见 [API 索引](api.md)。",
  "",
  "## 模块索引",
  "",
];
for (const { entry, modules } of sections) {
  lines.push(`- [${entry.title}](#${slug(entry.title)})`);
  for (const module of modules.keys()) {
    lines.push(`  - [\`${module}\`](#${slug(module)})`);
  }
}
for (const { entry, modules } of sections) {
  lines.push("", `## ${entry.title}`, "");
  for (const [module, symbols] of modules) {
    lines.push(`### \`${module}\``, "");
    for (const symbol of symbols) {
      lines.push(`#### \`${symbol.name}\``, "");
      const kind = KINDS[symbol.keyword] ?? symbol.keyword;
      const note = symbol.note || "无说明。";
      const signature = symbol.text.split(/[;{]/)[0].trim();
      if (symbol.members.length > 0) {
        lines.push(`${kind}。\`${signature}\``, "", note, "", ...symbol.members);
      } else if (symbol.isType || symbol.keyword === "enum") {
        const text = clip(symbol.text, 360);
        lines.push(
          kind + "。",
          "",
          note,
          "",
          text.length > 120 ? "```ts" : "",
          text.length > 120 ? text : `\`${text}\``,
          text.length > 120 ? "```" : "",
        );
      } else {
        const text = clip(symbol.text, 360);
        lines.push(
          `${kind}。`,
          "",
          note,
          "",
          text.length > 120 ? "```ts" : "",
          text.length > 120 ? text : `\`${text}\``,
          text.length > 120 ? "```" : "",
        );
      }
      lines.push("");
    }
  }
}
const text = `${lines
  .filter((line, index) => !(line === "" && lines[index + 1] === ""))
  .join("\n")
  .trim()}\n`;

if (process.argv.includes("--check")) {
  if (!existsSync(target) || readFileSync(target, "utf8") !== text) {
    console.error("docs/api-reference.md is out of date: run npm run docs:api");
    process.exit(1);
  }
  console.log("api reference is up to date");
} else {
  writeFileSync(target, text);
  console.log(`wrote ${path.relative(root, target)} (${text.split("\n").length} lines)`);
}
