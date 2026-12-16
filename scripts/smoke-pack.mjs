import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`${command} ${args[0]} failed:\n${result.stderr}${result.stdout}`);
  }
  return result.stdout;
}

const workDir = mkdtempSync(join(tmpdir(), "taiyiflow-sdk-smoke-"));

try {
  const [packed] = JSON.parse(
    run(npm, ["pack", "--json", "--ignore-scripts", "--pack-destination", workDir], root),
  );

  const unexpected = packed.files
    .map((file) => file.path)
    .filter(
      (path) =>
        !path.startsWith("dist/") && !["package.json", "README.md", "LICENSE"].includes(path),
    );
  if (unexpected.length > 0) {
    throw new Error(`packaged files outside dist/: ${unexpected.join(", ")}`);
  }

  run(npm, ["install", join(workDir, packed.filename), "--no-audit", "--no-fund"], workDir);
  const installedDir = join(workDir, "node_modules", "taiyiflow-sdk");
  if (!readdirSync(join(installedDir, "dist")).includes("index.js")) {
    throw new Error(`dist/index.js missing from installed package: ${readdirSync(installedDir)}`);
  }

  // Both entry points are imported in a fresh process, as a consumer would.
  run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      "const sdk = await import('taiyiflow-sdk'); console.log('core exports:', JSON.stringify(Object.keys(sdk).sort()));",
    ],
    workDir,
  );
  if (readdirSync(join(workDir, "node_modules")).includes("playwright-core")) {
    throw new Error("playwright-core must stay an optional peer dependency");
  }
  if (readdirSync(join(workDir, "node_modules")).includes("@opentelemetry/api")) {
    throw new Error("@opentelemetry/api must stay an optional peer dependency");
  }
  // The otel subpath needs its optional peer dependency; without it the import fails by name.
  const otelWithoutPeer = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      "await import('taiyiflow-sdk/otel').then(() => process.exit(1), (error) => console.log(error.code));",
    ],
    { cwd: workDir, encoding: "utf8" },
  );
  if (otelWithoutPeer.status !== 0 || !otelWithoutPeer.stdout.includes("ERR_MODULE_NOT_FOUND")) {
    throw new Error(
      `taiyiflow-sdk/otel without @opentelemetry/api: ${otelWithoutPeer.stdout}${otelWithoutPeer.stderr}`,
    );
  }

  // The browser subpath has to load without its optional peer dependency.
  const browserScript = [
    "const browser = await import('taiyiflow-sdk/browser');",
    "const names = Object.keys(browser).sort();",
    "for (const name of ['BrowserSettings', 'BrowserRuntime', 'registerBrowserTools']) {",
    "  if (!names.includes(name)) throw new Error('taiyiflow-sdk/browser missing ' + name);",
    "}",
    "console.log('browser exports:', JSON.stringify(names));",
  ].join("\n");
  run(process.execPath, ["--input-type=module", "-e", browserScript], workDir);
  // The worker subpath is what a worker.yml references by package name (self-reference).
  run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      "const worker = await import('taiyiflow-sdk/worker'); if (typeof worker.ConfiguredIdentityValidator !== 'function') throw new Error('taiyiflow-sdk/worker missing ConfiguredIdentityValidator');",
    ],
    workDir,
  );
  console.log(`pack smoke passed: ${packed.filename} (${packed.files.length} files)`);
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
