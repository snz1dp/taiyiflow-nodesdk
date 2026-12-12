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

  run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      "import('taiyiflow-sdk').then((sdk) => console.log('exports:', JSON.stringify(Object.keys(sdk).sort())))",
    ],
    workDir,
  );
  console.log(`pack smoke passed: ${packed.filename} (${packed.files.length} files)`);
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
