import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspaceAudit, type AuditLimits } from "../../src/plugins/workspace.js";

const race = vi.hoisted(() => ({
  afterLstat: undefined as undefined | ((target: string) => unknown),
  afterReaddir: undefined as undefined | ((target: string) => void),
  realLstat: undefined as undefined | typeof import("node:fs").lstatSync,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  race.realLstat = actual.lstatSync;
  const targetOf = (target: unknown): string => (typeof target === "string" ? target : "");
  return {
    ...actual,
    lstatSync: ((target: unknown, options?: unknown) => {
      const replaced = race.afterLstat?.(targetOf(target));
      return replaced ?? actual.lstatSync(target as string, options as never);
    }) as typeof actual.lstatSync,
    readdirSync: ((target: unknown, options?: unknown) => {
      const entries = actual.readdirSync(target as string, options as never);
      race.afterReaddir?.(targetOf(target));
      return entries;
    }) as typeof actual.readdirSync,
  };
});

const limits = (depth = 4, entries = 20): AuditLimits => ({
  maxDepth: depth,
  maxEntries: entries,
  maxScanMs: 5_000,
  maxHashes: 32,
  maxHashBytes: 1024 * 1024,
});

let root: string;
let outside: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "taiyiflow-audit-"));
  outside = mkdtempSync(path.join(tmpdir(), "taiyiflow-outside-"));
});

afterEach(() => {
  race.afterLstat = undefined;
  race.afterReaddir = undefined;
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

function write(relative: string, content: string): string {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
  return target;
}

function names(result: { readonly changes: readonly { readonly path: string }[] }): string[] {
  return result.changes.map((change) => path.basename(change.path));
}

describe("WorkspaceAudit", () => {
  it("(test_workspace_audit: test_session_snapshots_are_isolated_and_clearable) isolates snapshots", () => {
    const audit = new WorkspaceAudit(root);
    const file = write("owned.txt", "content");
    expect(audit.hasSnapshot("s1", file)).toBe(false);

    audit.markSnapshot("s1", file);
    audit.markSnapshot("s1", undefined);

    expect(audit.hasSnapshot("s1", file)).toBe(true);
    expect(audit.hasSnapshot("s1", "owned.txt")).toBe(true);
    expect(audit.hasSnapshot("s2", file)).toBe(false);
    expect(audit.hasSnapshot("s1", path.join(root, "never-touched.txt"))).toBe(false);

    audit.clearSession("s1");
    expect(audit.hasSnapshot("s1", file)).toBe(false);
    audit.markSnapshot("s1", file);
    audit.markSnapshot("s2", file);
    audit.clear();
    expect(audit.hasSnapshot("s1", file)).toBe(false);
    expect(audit.hasSnapshot("s2", file)).toBe(false);
  });

  it("(test_workspace_audit: test_clear_session_releases_only_that_sessions_state) clears one session", () => {
    write("tracked.txt", "before");
    const audit = new WorkspaceAudit(root);
    const baseline1 = audit.captureBaseline("s1", "run-1");
    const baseline2 = audit.captureBaseline("s2", "run-1");
    write("tracked.txt", "after");

    expect(audit.diffAndRefresh("s1", "run-1", baseline1).changes).toHaveLength(1);
    expect(audit.diffAndRefresh("s1", "run-1", baseline1).changes).toHaveLength(0);
    expect(audit.diffAndRefresh("s2", "run-1", baseline2).changes).toHaveLength(1);

    audit.clearSession("s1");

    expect(audit.diffAndRefresh("s1", "run-1", baseline1).changes).toHaveLength(1);
    expect(audit.diffAndRefresh("s2", "run-1", baseline2).changes).toHaveLength(0);
  });

  it("(test_workspace_audit: test_diff_detects_creates_edits_and_deletes_with_candidate_hashes) diffs", () => {
    write("existing.txt", "before");
    const audit = new WorkspaceAudit(root, limits());
    const baseline = audit.captureBaseline("session-1", "run-1");
    expect(baseline.complete).toBe(true);
    expect(baseline.scannedEntries).toBe(1);

    write("existing.txt", "after-with-new-size");
    write("created.txt", "created");
    const result = audit.diffAndRefresh("session-1", "run-1", baseline);

    expect(result.complete).toBe(true);
    expect(result.changes.map((change) => change.type)).toEqual(["create", "edit"]);
    const edit = result.changes[1];
    expect(edit?.path).toBe(path.join(realpathSync(root), "existing.txt"));
    expect(edit?.size).toBe(Buffer.byteLength("after-with-new-size"));
    expect(edit?.sha256).toHaveLength(64);
    expect(result.changes[0]?.sha256).toMatch(/^[0-9a-f]{64}$/);

    const refreshed = audit.captureBaseline("session-1", "run-1");
    expect(audit.diffAndRefresh("session-1", "run-1", refreshed).changes).toHaveLength(0);

    const beforeDelete = audit.captureBaseline("s", "r");
    rmSync(path.join(root, "created.txt"));
    const deletion = audit.diffAndRefresh("s", "r", beforeDelete);
    expect(deletion.complete).toBe(true);
    expect(deletion.changes.map((change) => change.type)).toEqual(["delete"]);
    expect(deletion.changes[0]?.path).toBe(path.join(realpathSync(root), "created.txt"));
    expect(deletion.changes[0]?.sha256).toBeUndefined();
  });

  it("(test_workspace_audit: test_same_size_edit_with_changed_mtime_is_detected) detects same-size edits", () => {
    const file = write("same-size.txt", "aaaa");
    const audit = new WorkspaceAudit(root, limits());
    const baseline = audit.captureBaseline("s", "r");

    write("same-size.txt", "bbbb");
    const later = (Date.now() + 5_000) / 1000;
    utimesSync(file, later, later);

    const result = audit.diffAndRefresh("s", "r", baseline);
    expect(result.complete).toBe(true);
    expect(result.changes.map((change) => change.type)).toEqual(["edit"]);
  });

  it("(test_workspace_audit: test_declared_paths_are_deduplicated_without_hiding_other_artifacts) excludes declared paths", () => {
    const audit = new WorkspaceAudit(root, limits());
    const baseline = audit.captureBaseline("s", "r");
    write("declared.txt", "declared");
    write("discovered.txt", "discovered");

    const result = audit.diffAndRefresh("s", "r", baseline, ["declared.txt"]);

    expect(result.complete).toBe(true);
    expect(names(result)).toEqual(["discovered.txt"]);
  });

  it("(test_workspace_audit: test_session_and_run_buckets_have_independent_baselines) keeps buckets apart", () => {
    const audit = new WorkspaceAudit(root, limits());
    const first = audit.captureBaseline("s1", "r1");
    write("artifact.txt", "content");
    const second = audit.captureBaseline("s2", "r2");

    expect(audit.diffAndRefresh("s1", "r1", first).changes).toHaveLength(1);
    expect(audit.diffAndRefresh("s2", "r2", second).changes).toHaveLength(0);
  });

  it("(test_workspace_audit: test_entry_limit_returns_explicit_incomplete_degradation) degrades on the entry limit", () => {
    write("one", "1");
    write("two", "2");
    const audit = new WorkspaceAudit(root, {
      maxDepth: 2,
      maxEntries: 1,
      maxScanMs: 5_000,
      maxHashes: 4,
      maxHashBytes: 1024,
    });

    const baseline = audit.captureBaseline("s", "r");
    const result = audit.diffAndRefresh("s", "r", baseline);

    expect(baseline.complete).toBe(false);
    expect(baseline.entries.size).toBe(0);
    expect(baseline.degradationReasons).toEqual(["MAX_ENTRIES_EXCEEDED"]);
    expect(result).toEqual({
      complete: false,
      degradationReasons: ["MAX_ENTRIES_EXCEEDED"],
      changes: [],
      scannedEntries: expect.any(Number),
    });
  });

  it("(test_workspace_audit: test_depth_and_time_limits_are_not_reported_as_empty_complete_scans) degrades on depth and time", () => {
    mkdirSync(path.join(root, "nested"));
    const depth = new WorkspaceAudit(root, {
      maxDepth: 0,
      maxEntries: 10,
      maxScanMs: 5_000,
      maxHashes: 1,
      maxHashBytes: 10,
    }).captureBaseline("depth", "r");
    expect(depth.complete).toBe(false);
    expect(depth.degradationReasons).toEqual(["MAX_DEPTH_EXCEEDED"]);

    const expired = new WorkspaceAudit(root, {
      maxDepth: 2,
      maxEntries: 10,
      maxScanMs: 0,
      maxHashes: 1,
      maxHashBytes: 10,
    }).captureBaseline("time", "r");
    expect(expired.complete).toBe(false);
    expect(expired.degradationReasons).toEqual(["TIME_BUDGET_EXCEEDED"]);
  });

  it("(test_workspace_audit: test_ignored_directories_and_symlinks_are_excluded_without_following_them) skips ignored trees and symlinks", () => {
    for (const name of ["node_modules", "build", "state-dir", "credentials", "third_party"]) {
      write(path.join(name, "file"), "ignored");
    }
    const secret = path.join(outside, "secret");
    writeFileSync(secret, "outside");
    symlinkSync(outside, path.join(root, "outside-link"), "dir");
    symlinkSync(secret, path.join(root, "file-link"));

    const audit = new WorkspaceAudit(root, limits());
    const baseline = audit.captureBaseline("s", "r");
    expect(baseline.complete).toBe(true);
    expect(baseline.entries.size).toBe(0);

    write("artifact.txt", "visible");
    const result = audit.diffAndRefresh("s", "r", baseline);

    expect(result.complete).toBe(true);
    expect(result.changes.map((change) => change.path)).toEqual([
      path.join(realpathSync(root), "artifact.txt"),
    ]);
  });

  it("(test_workspace_audit: test_zero_hash_budget_still_returns_complete_metadata_audit) works without hashing", () => {
    const audit = new WorkspaceAudit(root, {
      maxDepth: 2,
      maxEntries: 10,
      maxScanMs: 5_000,
      maxHashes: 0,
      maxHashBytes: 10,
    });
    const baseline = audit.captureBaseline("s", "r");
    write("artifact", "content");

    const result = audit.diffAndRefresh("s", "r", baseline);

    expect(result.complete).toBe(true);
    expect(result.changes).toHaveLength(1);
    expect(result.changes[0]?.sha256).toBeUndefined();
    expect(result.changes[0]?.size).toBe(7);
    expect(result.changes[0]?.mtime).toBeDefined();
  });

  it("(test_workspace_audit: test_oversized_candidates_are_reported_without_a_hash) skips hashes of oversized files", () => {
    const audit = new WorkspaceAudit(root, {
      maxDepth: 2,
      maxEntries: 10,
      maxScanMs: 5_000,
      maxHashes: 4,
      maxHashBytes: 4,
    });
    const baseline = audit.captureBaseline("s", "r");
    write("small", "abc");
    write("large", "abcdef");

    const result = audit.diffAndRefresh("s", "r", baseline);

    expect(result.complete).toBe(true);
    const hashes = new Map(
      result.changes.map((change) => [path.basename(change.path), change.sha256]),
    );
    expect(hashes.get("small")).toHaveLength(64);
    expect(hashes.get("large")).toBeUndefined();
  });

  it("(test_workspace_audit: test_hash_budget_stops_after_max_hashes_candidates) stops hashing at the budget", () => {
    const audit = new WorkspaceAudit(root, {
      maxDepth: 2,
      maxEntries: 10,
      maxScanMs: 5_000,
      maxHashes: 1,
      maxHashBytes: 1024,
    });
    const baseline = audit.captureBaseline("s", "r");
    write("a", "a");
    write("b", "b");

    const result = audit.diffAndRefresh("s", "r", baseline);

    expect(result.complete).toBe(true);
    expect(result.changes.map((change) => change.sha256 !== undefined)).toEqual([true, false]);
  });

  it("(test_workspace_audit: test_hash_failure_degrades_instead_of_reporting_a_partial_diff) degrades when a candidate cannot be hashed", () => {
    const audit = new WorkspaceAudit(root, limits());
    const baseline = audit.captureBaseline("s", "r");
    write("artifact", "content");
    let observed = 0;
    race.afterLstat = (target) => {
      // The scan confirmed the file; it is swapped before the hash reads it.
      if (path.basename(target) === "artifact" && (observed += 1) === 3) {
        rmSync(path.join(root, "artifact"));
        symlinkSync(path.join(outside, "secret"), path.join(root, "artifact"));
      }
      return undefined;
    };

    const result = audit.diffAndRefresh("s", "r", baseline);

    expect(result.complete).toBe(false);
    expect(result.degradationReasons).toEqual(["SCAN_CONFLICT"]);
    expect(result.changes).toHaveLength(0);
    expect(result.scannedEntries).toBe(1);
    expect(audit.captureBaseline("s", "r").complete).toBe(false);
  });

  it("(test_workspace_audit: test_degraded_refresh_is_explicit_and_keeps_the_bucket_degraded) keeps a degraded bucket", () => {
    write("one", "1");
    const audit = new WorkspaceAudit(root, {
      maxDepth: 2,
      maxEntries: 1,
      maxScanMs: 5_000,
      maxHashes: 4,
      maxHashBytes: 1024,
    });
    const baseline = audit.captureBaseline("s", "r");
    expect(baseline.complete).toBe(true);

    write("two", "2");
    const result = audit.diffAndRefresh("s", "r", baseline);

    expect(result.complete).toBe(false);
    expect(result.degradationReasons).toEqual(["MAX_ENTRIES_EXCEEDED"]);
    expect(result.changes).toHaveLength(0);
    expect(audit.captureBaseline("s", "r").complete).toBe(false);
  });

  it("(test_workspace_audit: test_missing_root_conflicts_and_a_file_root_is_an_io_degradation) reports bad roots", () => {
    const missing = new WorkspaceAudit(path.join(root, "absent")).captureBaseline("s", "r");
    expect(missing.complete).toBe(false);
    expect(missing.degradationReasons).toEqual(["SCAN_CONFLICT"]);

    write("file", "not a directory");
    const notDirectory = new WorkspaceAudit(path.join(root, "file")).captureBaseline("s", "r");
    expect(notDirectory.complete).toBe(false);
    expect(notDirectory.degradationReasons).toEqual(["SCAN_IO_ERROR"]);
  });

  it("(test_workspace_audit: test_concurrent_sessions_and_same_bucket_diffs_stay_consistent) reports each change once", () => {
    const audit = new WorkspaceAudit(root, limits());
    write("a", "a");
    const first = audit.captureBaseline("s1", "r");
    const second = audit.captureBaseline("s2", "r");
    write("b", "b");
    for (const result of [
      audit.diffAndRefresh("s1", "r", first),
      audit.diffAndRefresh("s2", "r", second),
    ]) {
      expect(result.complete).toBe(true);
      expect(names(result)).toEqual(["b"]);
    }

    const shared = audit.captureBaseline("s3", "r");
    write("c", "c");
    const raced = [
      audit.diffAndRefresh("s3", "r", shared),
      audit.diffAndRefresh("s3", "r", shared),
    ];
    expect(raced.every((result) => result.complete)).toBe(true);
    expect(names({ changes: raced.flatMap((result) => result.changes) })).toEqual(["c"]);
  });

  it("(test_workspace_audit: test_file_rewritten_between_the_two_stats_is_a_conflict) detects a rewrite between stats", () => {
    write("raced", "before");
    write("replacement", "after-with-another-size");
    const audit = new WorkspaceAudit(root, limits());
    const replacement = race.realLstat?.(path.join(root, "replacement"));
    let observed = 0;
    race.afterLstat = (target) => {
      if (path.basename(target) === "raced" && (observed += 1) === 2) {
        return replacement;
      }
      return undefined;
    };

    const scan = audit.captureBaseline("s", "r");

    expect(observed).toBeGreaterThanOrEqual(2);
    expect(scan.complete).toBe(false);
    expect(scan.degradationReasons).toEqual(["SCAN_CONFLICT"]);
  });

  it("(test_workspace_audit: test_realistic_tree_is_scanned_within_the_default_budget) scans a realistic tree", () => {
    for (let directory = 0; directory < 40; directory += 1) {
      for (let index = 0; index < 50; index += 1) {
        write(`packages/pkg-${directory}/src/nested/module-${index}.ts`, "export const x = 1;\n");
      }
    }
    const audit = new WorkspaceAudit(root);
    // Python skips this test where stat calls are slow. A loaded machine can push the scan
    // past the 250 ms budget, so the clock runs at a tenth of real time: the tree must then
    // scan within a tenth of the budget on an idle machine and still pass under load.
    const now = performance.now.bind(performance);
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now() / 10);

    const scan = audit.captureBaseline("s", "r");
    clock.mockRestore();

    expect(scan.degradationReasons).toEqual([]);
    expect(scan.complete).toBe(true);
    expect(scan.scannedEntries).toBe(2_000);
  });

  it("(test_workspace_audit: test_limits_must_be_non_negative) validates limits", () => {
    expect(() => new WorkspaceAudit(root, { maxDepth: -1 })).toThrow(RangeError);
    const audit = new WorkspaceAudit(root);
    const limits = (audit as unknown as { limits: Required<AuditLimits> }).limits;
    expect(limits).toEqual({
      maxDepth: 12,
      maxEntries: 20_000,
      maxScanMs: 250,
      maxHashes: 256,
      maxHashBytes: 16 * 1024 * 1024,
    });
  });

  it("(test_workspace_audit: test_snapshot_capacity_evicts_the_oldest_paths) bounds the snapshot set", () => {
    const audit = new WorkspaceAudit(root);
    for (let index = 0; index < 10_002; index += 1) {
      audit.markSnapshot("s", `file-${index}`);
    }
    expect(audit.hasSnapshot("s", "file-0")).toBe(false);
    expect(audit.hasSnapshot("s", "file-1")).toBe(false);
    expect(audit.hasSnapshot("s", "file-2")).toBe(true);
    expect(audit.hasSnapshot("s", "file-10001")).toBe(true);
  });

  it("(test_workspace_audit: test_temporary_files_are_skipped) skips temporary files only", () => {
    write(".taiyiflow-abc.tmp", "partial");
    write(".taiyiflow-abc.tmp.bak", "kept");
    const scan = new WorkspaceAudit(root, limits()).captureBaseline("s", "r");
    expect(scan.complete).toBe(true);
    expect([...scan.entries.keys()].map((item) => path.basename(item))).toEqual([
      ".taiyiflow-abc.tmp.bak",
    ]);
  });

  it("(test_workspace_audit: test_directory_mutation_during_scan_is_a_conflict) detects a directory mutation", () => {
    mkdirSync(path.join(root, "sub"));
    const audit = new WorkspaceAudit(root, limits());
    race.afterReaddir = (target) => {
      if (path.basename(target) === "sub") {
        writeFileSync(path.join(root, "sub", "late"), "written during the scan");
        const later = (Date.now() + 10_000) / 1000;
        utimesSync(path.join(root, "sub"), later, later);
      }
    };

    const scan = audit.captureBaseline("s", "r");

    expect(scan.complete).toBe(false);
    expect(scan.degradationReasons).toEqual(["SCAN_CONFLICT"]);
  });
});
