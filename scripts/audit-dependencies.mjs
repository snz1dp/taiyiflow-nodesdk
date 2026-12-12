// Runs `npm audit`, prints every finding and fails only on critical ones.
import { spawnSync } from "node:child_process";

const npm = process.platform === "win32" ? "npm.cmd" : "npm";

const run = spawnSync(npm, ["audit", "--json"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
let report;
try {
  report = JSON.parse(run.stdout);
} catch {
  console.error(`npm audit produced no report (exit code ${run.status ?? "unknown"})`);
  if (run.stderr.trim()) {
    console.error(run.stderr.trim());
  }
  process.exit(run.status || 2);
}

const findings = [];
for (const [name, vulnerability] of Object.entries(report.vulnerabilities ?? {})) {
  for (const via of vulnerability.via ?? []) {
    if (typeof via === "string") {
      continue; // another package that carries the same advisory
    }
    findings.push({ name, severity: via.severity ?? "unknown", id: via.title ?? via.url ?? "?" });
  }
}

const rank = { critical: 4, high: 3, moderate: 2, low: 1 };
findings.sort(
  (left, right) =>
    (rank[right.severity] ?? 0) - (rank[left.severity] ?? 0) || left.name.localeCompare(right.name),
);
for (const finding of findings) {
  console.log(`${finding.severity.toUpperCase()}: ${finding.name} ${finding.id}`);
}

if (findings.some((finding) => finding.severity === "critical")) {
  console.error("Critical vulnerability found; update the affected dependency.");
  process.exit(1);
}
console.log(
  findings.length > 0 ? `${findings.length} non-critical findings` : "No known vulnerabilities",
);
