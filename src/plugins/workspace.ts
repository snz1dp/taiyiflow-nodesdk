import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync, type Stats } from "node:fs";
import path from "node:path";

export const AUDIT_NOTE =
  "Best-effort filtered workspace metadata diff; not a complete transaction record.";

export const IGNORED_DIRECTORIES: ReadonlySet<string> = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "dist",
  "build",
  "out",
  "target",
  "third_party",
  "__pycache__",
  ".venv",
  "venv",
  ".cache",
  ".snz1dp",
  "coverage",
  ".idea",
  ".vscode",
  ".next",
  ".nuxt",
  ".gradle",
  "state",
  "state-dir",
  ".state",
  ".taiyiflow",
  "credentials",
  ".credentials",
  "credential-store",
  ".credential-store",
  "secrets",
  ".secrets",
]);

const MAX_SNAPSHOT_PATHS_PER_SESSION = 10_000;
const TEMPORARY_PREFIX = ".taiyiflow-";
const TEMPORARY_SUFFIX = ".tmp";
const HASH_CHUNK_BYTES = 8192;
const MIB = 1024 * 1024;

export function isIgnoredDirectory(name: string | undefined): boolean {
  return name !== undefined && IGNORED_DIRECTORIES.has(name);
}

export interface AuditLimits {
  readonly maxDepth?: number;
  readonly maxEntries?: number;
  readonly maxScanMs?: number;
  readonly maxHashes?: number;
  readonly maxHashBytes?: number;
}

export interface FileMetadata {
  readonly size: number;
  readonly mtime: number;
}

/** A complete or explicitly degraded scan; a degraded scan never exposes entries. */
export interface WorkspaceScan {
  readonly complete: boolean;
  readonly degradationReasons: readonly string[];
  readonly entries: ReadonlyMap<string, FileMetadata>;
  readonly scannedEntries: number;
}

export interface WorkspaceChange {
  readonly type: "create" | "edit" | "delete";
  readonly path: string;
  readonly size: number | undefined;
  readonly mtime: number | undefined;
  readonly sha256: string | undefined;
}

/** Diff output; `complete: false` always comes with one or more degradation reasons. */
export interface AuditResult {
  readonly complete: boolean;
  readonly degradationReasons: readonly string[];
  readonly changes: readonly WorkspaceChange[];
  readonly scannedEntries: number;
}

const DEFAULT_LIMITS: Required<AuditLimits> = {
  maxDepth: 12,
  maxEntries: 20_000,
  maxScanMs: 250,
  maxHashes: 256,
  maxHashBytes: 16 * MIB,
};

class ScanDegraded extends Error {}

function degradedScan(reason: string, scannedEntries = 0): WorkspaceScan {
  return { complete: false, degradationReasons: [reason], entries: new Map(), scannedEntries };
}

function degradedAudit(reason: string, scannedEntries = 0): AuditResult {
  return { complete: false, degradationReasons: [reason], changes: [], scannedEntries };
}

function mtimeMs(info: Stats): number {
  return Math.floor(info.mtimeMs);
}

/**
 * Bounded workspace metadata baseline for best-effort artifact discovery. The audit keeps
 * metadata only: it is not a transaction log and offers no rollback. Hitting a scan limit or
 * observing a concurrent mutation marks the result incomplete instead of presenting a partial
 * scan as an empty change set.
 */
export class WorkspaceAudit {
  private readonly limits: Required<AuditLimits>;
  private readonly baselines = new Map<string, WorkspaceScan>();
  private readonly reported = new Map<string, Set<string>>();
  private readonly snapshots = new Map<string, Map<string, undefined>>();

  constructor(root: string | undefined, limits: AuditLimits = {}) {
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    if (Object.values(this.limits).some((value) => value < 0)) {
      throw new RangeError("Workspace audit limits must be non-negative");
    }
    this.root = path.resolve(root ?? ".");
  }

  readonly root: string;

  /** Get or lazily create the metadata baseline of a session/run bucket. */
  captureBaseline(sessionId: string | undefined, runId: string | undefined): WorkspaceScan {
    const bucket = bucketOf(sessionId, runId);
    let baseline = this.baselines.get(bucket);
    if (!baseline) {
      // A degraded baseline is cached too, so a full scan is not retried after every command.
      baseline = this.scan();
      this.baselines.set(bucket, baseline);
    }
    return baseline;
  }

  /**
   * Diff the workspace against a baseline and refresh that bucket's baseline. Declared paths
   * are excluded from scan-generated changes; fingerprints deduplicate overlapping scans in
   * the same session/run without hiding later, different revisions.
   */
  diffAndRefresh(
    sessionId: string | undefined,
    runId: string | undefined,
    baseline: WorkspaceScan,
    declaredPaths: readonly string[] = [],
  ): AuditResult {
    const bucket = bucketOf(sessionId, runId);
    if (!baseline.complete) {
      return {
        complete: false,
        degradationReasons: baseline.degradationReasons,
        changes: [],
        scannedEntries: baseline.scannedEntries,
      };
    }
    const current = this.scan();
    this.baselines.set(bucket, current);
    if (!current.complete) {
      return {
        complete: false,
        degradationReasons: mergeReasons(baseline.degradationReasons, current.degradationReasons),
        changes: [],
        scannedEntries: current.scannedEntries,
      };
    }
    const declared = new Set(declaredPaths.map((item) => this.normalizeDeclaredPath(item)));
    const candidates: WorkspaceChange[] = [];
    for (const [filePath, after] of current.entries) {
      if (declared.has(filePath)) {
        continue;
      }
      const before = baseline.entries.get(filePath);
      if (before === undefined) {
        candidates.push({
          type: "create",
          path: filePath,
          size: after.size,
          mtime: after.mtime,
          sha256: undefined,
        });
      } else if (before.size !== after.size || before.mtime !== after.mtime) {
        candidates.push({
          type: "edit",
          path: filePath,
          size: after.size,
          mtime: after.mtime,
          sha256: undefined,
        });
      }
    }
    for (const filePath of baseline.entries.keys()) {
      if (!declared.has(filePath) && !current.entries.has(filePath)) {
        candidates.push({
          type: "delete",
          path: filePath,
          size: undefined,
          mtime: undefined,
          sha256: undefined,
        });
      }
    }
    candidates.sort((left, right) => left.path.localeCompare(right.path));

    const hashed: WorkspaceChange[] = [];
    try {
      for (let candidate of candidates) {
        if (
          candidate.size !== undefined &&
          hashed.length < this.limits.maxHashes &&
          candidate.size <= this.limits.maxHashBytes &&
          candidate.mtime !== undefined
        ) {
          candidate = {
            ...candidate,
            sha256: this.hash(candidate.path, { size: candidate.size, mtime: candidate.mtime }),
          };
        }
        hashed.push(candidate);
      }
    } catch (error) {
      if (error instanceof ScanDegraded) {
        this.baselines.set(bucket, degradedScan(error.message, current.scannedEntries));
        return degradedAudit(error.message, current.scannedEntries);
      }
      throw error;
    }

    let reported = this.reported.get(bucket);
    if (!reported) {
      reported = new Set();
      this.reported.set(bucket, reported);
    }
    const changes: WorkspaceChange[] = [];
    for (const candidate of hashed) {
      const fingerprint = `${candidate.type}|${candidate.path}|${candidate.size}|${candidate.mtime}|${candidate.sha256}`;
      if (!reported.has(fingerprint)) {
        reported.add(fingerprint);
        changes.push(candidate);
      }
    }
    return {
      complete: true,
      degradationReasons: [],
      changes,
      scannedEntries: current.scannedEntries,
    };
  }

  /** Clear one bucket, or every in-memory baseline when both identifiers are undefined. */
  clear(sessionId?: string, runId?: string): void {
    if (sessionId === undefined && runId === undefined) {
      this.baselines.clear();
      this.reported.clear();
      this.snapshots.clear();
      return;
    }
    const bucket = bucketOf(sessionId, runId);
    this.baselines.delete(bucket);
    this.reported.delete(bucket);
  }

  /**
   * Record that this session's agent wrote or declared a path. Scan-discovered edits are
   * attributed to the session only when such a snapshot exists.
   */
  markSnapshot(sessionId: string | undefined, filePath: string | undefined): void {
    if (!filePath) {
      return;
    }
    const key = sessionId ?? "";
    let bucket = this.snapshots.get(key);
    if (!bucket) {
      bucket = new Map();
      this.snapshots.set(key, bucket);
    }
    const snapshot = this.normalizeDeclaredPath(filePath).split(path.sep).join("/");
    bucket.delete(snapshot);
    bucket.set(snapshot, undefined);
    while (bucket.size > MAX_SNAPSHOT_PATHS_PER_SESSION) {
      const oldest = bucket.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      bucket.delete(oldest);
    }
  }

  hasSnapshot(sessionId: string | undefined, filePath: string | undefined): boolean {
    if (!filePath) {
      return false;
    }
    const bucket = this.snapshots.get(sessionId ?? "");
    if (!bucket) {
      return false;
    }
    return bucket.has(this.normalizeDeclaredPath(filePath).split(path.sep).join("/"));
  }

  /** Release every in-memory state of one finished session. */
  clearSession(sessionId: string | undefined): void {
    const key = sessionId ?? "";
    this.snapshots.delete(key);
    for (const store of [this.baselines, this.reported]) {
      for (const bucket of [...store.keys()]) {
        if (bucket.startsWith(`${key}\u0000`)) {
          store.delete(bucket);
        }
      }
    }
  }

  private normalizeDeclaredPath(filePath: string): string {
    const absolute = path.resolve(this.root, filePath);
    let ancestor = absolute;
    while (!existsLexically(ancestor)) {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) {
        break;
      }
      ancestor = parent;
    }
    try {
      const real = realpathSync(ancestor);
      return path.resolve(real, path.relative(ancestor, absolute));
    } catch {
      return absolute;
    }
  }

  private scan(): WorkspaceScan {
    const started = performance.now();
    const budget = this.limits.maxScanMs;
    const entries = new Map<string, FileMetadata>();
    const checkBudget = (): void => {
      if (performance.now() - started >= budget) {
        throw new ScanDegraded("TIME_BUDGET_EXCEEDED");
      }
    };
    try {
      checkBudget();
      const scanRoot = realpathSync(this.root);
      if (!statSync(scanRoot).isDirectory()) {
        return degradedScan("SCAN_IO_ERROR");
      }
      // ("visit" | "post", directory, depth): a directory's mtime is compared again after
      // its subtree was read to detect concurrent mutation.
      const directoryMtimes = new Map<string, number>();
      const pending: Array<["visit" | "post", string, number]> = [["visit", scanRoot, 0]];
      while (pending.length > 0) {
        checkBudget();
        const next = pending.pop();
        if (!next) {
          break;
        }
        const [kind, directory, depth] = next;
        if (kind === "post") {
          const before = directoryMtimes.get(directory);
          directoryMtimes.delete(directory);
          if (before !== undefined && mtimeMs(lstatSync(directory)) !== before) {
            throw new ScanDegraded("SCAN_CONFLICT");
          }
          continue;
        }
        if (depth > this.limits.maxDepth) {
          throw new ScanDegraded("MAX_DEPTH_EXCEEDED");
        }
        directoryMtimes.set(directory, mtimeMs(lstatSync(directory)));
        const children: Array<["visit", string, number]> = [];
        for (const item of readdirSync(directory)) {
          checkBudget();
          const itemPath = path.join(directory, item);
          const info = lstatSync(itemPath);
          if (info.isSymbolicLink()) {
            continue;
          }
          if (info.isDirectory()) {
            if (!isIgnoredDirectory(item)) {
              children.push(["visit", itemPath, depth + 1]);
            }
            continue;
          }
          if (!info.isFile()) {
            continue;
          }
          if (item.startsWith(TEMPORARY_PREFIX) && item.endsWith(TEMPORARY_SUFFIX)) {
            continue;
          }
          if (entries.size >= this.limits.maxEntries) {
            throw new ScanDegraded("MAX_ENTRIES_EXCEEDED");
          }
          const confirmed = lstatSync(itemPath);
          if (info.size !== confirmed.size || mtimeMs(info) !== mtimeMs(confirmed)) {
            throw new ScanDegraded("SCAN_CONFLICT");
          }
          entries.set(itemPath, { size: confirmed.size, mtime: mtimeMs(confirmed) });
        }
        pending.push(["post", directory, depth]);
        pending.push(...children);
      }
      return { complete: true, degradationReasons: [], entries, scannedEntries: entries.size };
    } catch (error) {
      if (error instanceof ScanDegraded) {
        return degradedScan(error.message, entries.size);
      }
      const code = (error as NodeJS.ErrnoException).code;
      return degradedScan(code === "ENOENT" ? "SCAN_CONFLICT" : "SCAN_IO_ERROR", entries.size);
    }
  }

  private hash(filePath: string, expected: FileMetadata): string {
    let content: Buffer;
    let info: Stats;
    try {
      if (lstatSync(filePath).isSymbolicLink()) {
        throw new ScanDegraded("SCAN_CONFLICT");
      }
      content = readFileSync(filePath);
      info = lstatSync(filePath);
    } catch (error) {
      if (error instanceof ScanDegraded) {
        throw error;
      }
      const code = (error as NodeJS.ErrnoException).code;
      throw new ScanDegraded(code === "ENOENT" ? "SCAN_CONFLICT" : "SCAN_IO_ERROR");
    }
    // The file changed while being read: its hash would describe neither revision.
    if (info.size !== expected.size || mtimeMs(info) !== expected.mtime) {
      throw new ScanDegraded("SCAN_CONFLICT");
    }
    const digest = createHash("sha256");
    for (let offset = 0; offset < content.length; offset += HASH_CHUNK_BYTES) {
      digest.update(content.subarray(offset, offset + HASH_CHUNK_BYTES));
    }
    return digest.digest("hex");
  }
}

function bucketOf(sessionId: string | undefined, runId: string | undefined): string {
  return `${sessionId ?? ""}\u0000${runId ?? ""}`;
}

function existsLexically(target: string): boolean {
  try {
    lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

function mergeReasons(...groups: readonly (readonly string[])[]): readonly string[] {
  return [...new Set(groups.flat())];
}
