import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, OutboxError, ReportConflictError } from "../../src/errors.js";
import { NOOP_LOGGER } from "../../src/logger.js";
import type { RestClient } from "../../src/transport/rest.js";
import { ReportStatus, ToolResultReporter } from "../../src/tools/reporter.js";
import {
  FileReportOutbox,
  InMemoryReportOutbox,
  OUTBOX_LIMIT_DEFAULTS,
  OutboxStatus,
  OutboxType,
  type OutboxLimits,
  canonicalText,
  checkpointResultsEntry,
  clientResultEntry,
  entryId,
  newSubmissionId,
  payloadHash,
  resolveOutboxLimits,
  safeError,
} from "../../src/tools/outbox.js";

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "taiyiflow-outbox-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function payload(result = "done"): Record<string, unknown> {
  return {
    flow_id: "flow-1",
    session_id: "session-1",
    message_id: "message-1",
    run_id: "run-1",
    call_id: "call-1",
    success: true,
    result,
  };
}

function checkpointEntry(submissionId = "submission-1"): ReturnType<typeof checkpointResultsEntry> {
  return checkpointResultsEntry({
    flowId: "flow-1",
    sessionId: "session-1",
    runId: "run-1",
    checkpointId: "checkpoint-1",
    checkpointVersion: 4,
    submissionId,
    payload: [{ call_id: "call-1", result: "done" }],
  });
}

function postReturning(outcomes: readonly { status: number; body?: unknown }[]): {
  post: ReturnType<typeof vi.fn<RestClient["post"]>>;
} {
  let calls = 0;
  const post = vi.fn<RestClient["post"]>(async () => {
    calls += 1;
    const outcome = outcomes[Math.min(calls, outcomes.length) - 1]!;
    if (outcome.status >= 400) {
      throw new ApiError(outcome.status);
    }
    return outcome.body;
  });
  return { post };
}

describe("entry builders", () => {
  it("derives a stable identity from the run and call", () => {
    const entry = clientResultEntry(payload());
    expect(entry.id).toBe(entryId(OutboxType.CLIENT_TOOL_RESULT, "run-1\0call-1"));
    expect(entry).toMatchObject({
      type: "client_tool_result",
      dedupeKey: "run-1\0call-1",
      flowId: "flow-1",
      runId: "run-1",
      callId: "call-1",
      status: OutboxStatus.PENDING,
    });
    expect(entry.isDue).toBe(true);
    expect(() => clientResultEntry({ call_id: "call-1" })).toThrow(/run_id is required/);
  });

  it("hashes the checkpoint payload so identical content is the same submission", () => {
    const entry = checkpointEntry();
    expect(entry.id).toBe(
      entryId(OutboxType.CHECKPOINT_TOOL_RESULTS, "checkpoint-1\0submission-1"),
    );
    expect(entry.submissionHash).toBe(payloadHash([{ call_id: "call-1", result: "done" }]));
    expect(newSubmissionId("checkpoint-1", [{ a: 1, b: 2 }])).toBe(
      newSubmissionId("checkpoint-1", [{ b: 2, a: 1 }]),
    );
    expect(newSubmissionId("checkpoint-1", [{ a: 1 }])).not.toBe(
      newSubmissionId("checkpoint-2", [{ a: 1 }]),
    );
    expect(newSubmissionId("checkpoint-1", [])).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("serializes payloads canonically and refuses what JSON cannot carry", () => {
    expect(canonicalText({ b: [1, { d: 2, c: undefined }], a: "中文" })).toBe(
      '{"a":"中文","b":[1,{"d":2}]}',
    );
    expect(() => canonicalText(undefined)).toThrow(OutboxError);
    for (const invalid of [() => 1, 1n, Number.NaN]) {
      expect(() => canonicalText({ invalid })).toThrow(OutboxError);
    }
    const circular: Record<string, unknown> = {};
    circular["self"] = circular;
    expect(() => canonicalText(circular)).toThrow(/not JSON serializable/);
  });

  it("normalises stored error codes", () => {
    expect(safeError(undefined)).toBe("report-failed");
    expect(safeError("失败: socket hang up " + "x".repeat(200))).toMatch(/^[A-Za-z0-9_.:-]*$/);
    expect(safeError("a b").length).toBeLessThanOrEqual(128);
    expect(safeError("http-500")).toBe("http-500");
  });
});

describe("OutboxLimits", () => {
  it("applies the documented defaults and validates overrides", () => {
    expect(resolveOutboxLimits()).toEqual(OUTBOX_LIMIT_DEFAULTS);
    expect(() => resolveOutboxLimits({ maxEntries: 0 })).toThrow(/must be positive/);
    expect(() => resolveOutboxLimits({ maxRetries: -1 })).toThrow(/must be positive/);
    expect(() => resolveOutboxLimits({ maxEntryBytes: 10, maxTotalBytes: 5 })).toThrow(
      /must not exceed total limit/,
    );
  });
});

describe("InMemoryReportOutbox", () => {
  it("(test_outbox: test_identical_replay_deduplicates_and_conflict_becomes_dead_letter) deduplicates an identical replay and dead-letters a conflicting one", () => {
    const outbox = new InMemoryReportOutbox();
    const original = outbox.put(clientResultEntry(payload()));
    const reordered = {
      call_id: "call-1",
      run_id: "run-1",
      result: "done",
      success: true,
      message_id: "message-1",
      session_id: "session-1",
      flow_id: "flow-1",
    };
    expect(outbox.put(clientResultEntry(reordered)).id).toBe(original.id);
    expect(outbox.listAll()).toHaveLength(1);

    expect(() => outbox.put(clientResultEntry(payload("other")))).toThrow(ReportConflictError);
    const dead = outbox.find(original.id);
    expect(dead).toMatchObject({
      status: OutboxStatus.DEAD_LETTER,
      lastError: "result-conflict",
    });
    expect(outbox.list(OutboxType.CLIENT_TOOL_RESULT)).toEqual([]);
  });

  it("hands out copies so callers cannot mutate queued results", () => {
    const outbox = new InMemoryReportOutbox();
    const entry = outbox.put(clientResultEntry(payload()));
    entry.status = OutboxStatus.DEAD_LETTER;
    (entry.payload as Record<string, unknown>)["result"] = "mutated";
    expect(outbox.find(entry.id)).toMatchObject({ status: OutboxStatus.PENDING });
    expect((outbox.find(entry.id)?.payload as Record<string, unknown>)["result"]).toBe("done");
  });

  it("validates entries before storing them", () => {
    const outbox = new InMemoryReportOutbox();
    const forged = clientResultEntry(payload());
    Object.defineProperty(forged, "id", { value: "forged" });
    expect(() => outbox.put(forged)).toThrow(/Invalid outbox entry identity/);
    const blank = clientResultEntry(payload());
    Object.defineProperty(blank, "payload", { value: null });
    expect(() => outbox.put(blank)).toThrow(/Invalid outbox entry/);
    const mismatch = checkpointEntry();
    mismatch.submissionHash = "0".repeat(64);
    expect(() => outbox.put(mismatch)).toThrow(/submission hash mismatch/);
  });

  it("rejects oversized entries and enforces the entry and byte bounds", () => {
    const limits: OutboxLimits = {
      maxEntries: 2,
      maxEntryBytes: 1500,
      maxTotalBytes: 2000,
      maxRetries: 3,
    };
    const outbox = new InMemoryReportOutbox(limits);
    outbox.put(clientResultEntry(payload("a".repeat(900))));
    outbox.put(clientResultEntry({ ...payload(), call_id: "call-2" }));
    expect(() => outbox.put(clientResultEntry({ ...payload(), call_id: "call-3" }))).toThrow(
      /Outbox bounds exceeded/,
    );
    const small = new InMemoryReportOutbox({ ...limits, maxEntries: 1 });
    expect(() => small.put(clientResultEntry(payload("a".repeat(1500))))).toThrow(
      /Outbox entry exceeds max-entry-bytes/,
    );
    small.put(clientResultEntry(payload()));
    small.delete(small.listAll()[0]!.id);
    expect(small.listAll()).toEqual([]);
    small.put(clientResultEntry({ ...payload(), call_id: "call-9" }));
    expect(small.listAll()).toHaveLength(1);
  });

  it("tracks retries and stops at the retry budget", () => {
    const outbox = new InMemoryReportOutbox({ maxRetries: 2 });
    const entry = outbox.put(clientResultEntry(payload()));
    const reporting = outbox.markReporting(entry.id);
    expect(reporting.status).toBe(OutboxStatus.REPORTING);
    expect(reporting.isDue).toBe(false);

    const retried = outbox.markRetry(entry.id, "http-503", 30);
    expect(retried).toMatchObject({
      status: OutboxStatus.PENDING,
      retryCount: 1,
      lastError: "http-503",
    });
    expect(retried.isDue).toBe(false);
    expect(outbox.markRetry(entry.id, "http-503", 30)).toMatchObject({
      status: OutboxStatus.DEAD_LETTER,
      retryCount: 2,
      lastError: "retry-budget-exhausted",
    });
    expect(outbox.markReporting(entry.id).status).toBe(OutboxStatus.DEAD_LETTER);
    expect(outbox.markRetry(entry.id, "http-503", 30).status).toBe(OutboxStatus.DEAD_LETTER);
  });

  it("keeps types apart when listing and scopes checkpoint lookups", () => {
    const outbox = new InMemoryReportOutbox();
    outbox.put(clientResultEntry(payload()));
    const checkpoint = outbox.put(checkpointEntry());
    outbox.put(
      checkpointResultsEntry({
        flowId: "flow-1",
        sessionId: "session-1",
        runId: "run-1",
        checkpointId: "checkpoint-2",
        checkpointVersion: 1,
        submissionId: "submission-1",
        payload: [],
      }),
    );
    outbox.markDeadLetter(checkpoint.id, "checkpoint-version-conflict");
    expect(outbox.list(OutboxType.CLIENT_TOOL_RESULT).map((item) => item.id)).toEqual([
      entryId(OutboxType.CLIENT_TOOL_RESULT, "run-1\0call-1"),
    ]);
    expect(
      outbox.list(OutboxType.CHECKPOINT_TOOL_RESULTS).map((item) => item.checkpointId),
    ).toEqual(["checkpoint-2"]);
    expect(outbox.listAll()).toHaveLength(3);
    // Dead letters are kept for inspection but never offered for replay.
    expect(outbox.forCheckpoint("checkpoint-1")).toEqual([]);
    expect(outbox.forCheckpoint("missing")).toEqual([]);
  });

  it("refuses unknown entries and deleting one that is gone is harmless", () => {
    const outbox = new InMemoryReportOutbox();
    expect(() => outbox.markReporting("missing")).toThrow(/Unknown outbox entry missing/);
    expect(() => outbox.markDeadLetter("missing", "x")).toThrow(OutboxError);
    expect(outbox.delete("missing")).toBeUndefined();
  });
});

describe("FileReportOutbox", () => {
  it("(test_outbox: test_file_store_recovers_interrupted_reports_and_quarantines_corruption) recovers interrupted reports and quarantines corruption", () => {
    const first = new FileReportOutbox(root);
    const entry = first.put(clientResultEntry(payload()));
    first.markReporting(entry.id);
    writeFileSync(path.join(first.directory, "broken.json"), "not-json");
    const stored = path.join(first.directory, `${entry.id}.json`);
    expect(statSync(stored).mode & 0o777).toBe(0o600);
    expect(statSync(first.directory).mode & 0o777).toBe(0o700);

    const recovered = new FileReportOutbox(root);

    expect(recovered.find(entry.id)).toMatchObject({
      status: OutboxStatus.PENDING,
      lastError: "recovered-interrupted-report",
    });
    expect(recovered.listAll()).toHaveLength(1);
    expect(recovered.isPersistent).toBe(true);
    const quarantined = readdirSync(recovered.quarantineDirectory);
    expect(quarantined).toHaveLength(1);
    expect(quarantined[0]).toMatch(/^broken\.json\.corrupt-/);
  });

  it("round-trips pending, retrying and dead-lettered entries", () => {
    const first = new FileReportOutbox(root);
    const pending = first.put(clientResultEntry(payload()));
    const retrying = first.put(clientResultEntry({ ...payload(), call_id: "call-2" }));
    first.markRetry(retrying.id, "network-error", 60);
    first.markDeadLetter(pending.id, "http-400");

    const recovered = new FileReportOutbox(root);

    expect(recovered.find(pending.id)).toMatchObject({
      status: OutboxStatus.DEAD_LETTER,
      lastError: "http-400",
    });
    expect(recovered.find(retrying.id)).toMatchObject({
      status: OutboxStatus.PENDING,
      retryCount: 1,
      lastError: "network-error",
      nextAttemptAtEpochMs: first.find(retrying.id)?.nextAttemptAtEpochMs,
    });
    expect(new InMemoryReportOutbox().isPersistent).toBe(false);
  });

  it("removes acknowledged entries from disk", async () => {
    const outbox = new FileReportOutbox(root);
    const { post } = postReturning([{ status: 200, body: {} }]);
    const reporter = new ToolResultReporter({ post } as unknown as RestClient, {
      outbox,
      initialRetryDelayMs: 0,
    });
    await reporter.reportPayload(payload());
    expect(readdirSync(outbox.directory)).toEqual(["quarantine"]);
    expect(outbox.listAll()).toEqual([]);
  });

  it.each([
    ["oversized", (file: string) => writeFileSync(file, "x".repeat(2048))],
    [
      "identity-mismatch",
      (file: string) =>
        writeFileSync(file, JSON.stringify(clientResultEntry(payload()).toRecord())),
    ],
    ["corrupt", (file: string) => writeFileSync(file, "[]")],
  ])("quarantines a record as %s", (reason, damage) => {
    const logger = { ...NOOP_LOGGER, warn: vi.fn() };
    const outbox = new FileReportOutbox(root, { maxEntryBytes: 1024 }, { logger });
    const file = path.join(outbox.directory, `client_tool_result-${"0".repeat(64)}.json`);
    damage(file);
    const reloading = new FileReportOutbox(root, { maxEntryBytes: 1024 }, { logger });

    expect(reloading.listAll()).toEqual([]);
    expect(readdirSync(reloading.quarantineDirectory)).toEqual([
      expect.stringMatching(new RegExp(`\\.json\\.${reason}-`)),
    ]);
    expect(logger.warn).toHaveBeenCalledWith(
      "Quarantined a report outbox record",
      expect.objectContaining({ reason }),
    );
  });

  it("quarantines records that push the store past its bounds", () => {
    const outbox = new FileReportOutbox(root, { maxEntries: 1 });
    outbox.put(clientResultEntry(payload()));
    const extra = clientResultEntry({ ...payload(), call_id: "call-2" });
    writeFileSync(path.join(outbox.directory, `${extra.id}.json`), canonicalText(extra.toRecord()));

    const reloading = new FileReportOutbox(root, { maxEntries: 1 });

    expect(reloading.listAll()).toHaveLength(1);
    const [quarantined] = readdirSync(reloading.quarantineDirectory);
    expect(quarantined).toMatch(/\.bounds-exceeded-/);
    expect(
      JSON.parse(readFileSync(path.join(reloading.quarantineDirectory, quarantined!), "utf8")),
    ).toMatchObject({ type: "client_tool_result", status: "pending" });
  });

  it("leaves no temporary files behind", () => {
    const outbox = new FileReportOutbox(root);
    outbox.put(clientResultEntry(payload()));
    outbox.delete(outbox.listAll()[0]!.id);
    expect(readdirSync(outbox.directory)).toEqual(["quarantine"]);
  });
});

describe("ToolResultReporter with an outbox", () => {
  it("(test_outbox: test_network_failure_keeps_result_pending_and_flush_replays_same_payload) keeps a failed result and replays the same payload", async () => {
    const { post } = postReturning([{ status: 500 }, { status: 200, body: {} }]);
    const reporter = new ToolResultReporter({ post } as unknown as RestClient, {
      maxRetries: 0,
      initialRetryDelayMs: 0,
    });

    const outcome = await reporter.reportPayload(payload());

    expect(outcome.status).toBe(ReportStatus.PENDING);
    expect(outcome.persisted).toBe(true);
    expect(outcome.entry).toMatchObject({ lastError: "http-500" });
    expect(post).toHaveBeenCalledTimes(1);

    const flushed = await reporter.flushNow();

    expect(flushed[0]?.status).toBe(ReportStatus.REPORTED);
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[0]?.[1]).toEqual(post.mock.calls[1]?.[1]);
    expect(reporter.outbox.listAll()).toEqual([]);
  });

  it("skips entries still waiting for their backoff unless forced", async () => {
    const { post } = postReturning([{ status: 500 }]);
    const reporter = new ToolResultReporter({ post } as unknown as RestClient, {
      maxRetries: 0,
      initialRetryDelayMs: 60_000,
    });
    await reporter.reportPayload(payload());
    expect(await reporter.flush()).toEqual([]);
    expect(post).toHaveBeenCalledTimes(1);
    expect((await reporter.flush({ force: true }))[0]?.status).toBe(ReportStatus.PENDING);
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("does not replay a result that conflicts with the queued one", async () => {
    const { post } = postReturning([{ status: 500 }]);
    const reporter = new ToolResultReporter({ post } as unknown as RestClient, {
      maxRetries: 0,
      initialRetryDelayMs: 0,
    });
    await reporter.reportPayload(payload());

    const conflict = await reporter.reportPayload(payload("other"));

    expect(conflict.status).toBe(ReportStatus.DEAD_LETTER);
    expect(conflict.entry?.lastError).toBe("result-conflict");
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("(test_outbox: test_persistence_failure_makes_only_one_direct_attempt) makes one direct attempt when the outbox refuses the entry", async () => {
    const { post } = postReturning([{ status: 500 }]);
    const reporter = new ToolResultReporter({ post } as unknown as RestClient, {
      outbox: new InMemoryReportOutbox({
        maxEntries: 1,
        maxEntryBytes: 128,
        maxTotalBytes: 128,
        maxRetries: 1,
      }),
      maxRetries: 3,
      initialRetryDelayMs: 0,
    });

    const outcome = await reporter.reportPayload(payload());

    expect(outcome.status).toBe(ReportStatus.PENDING);
    expect(outcome.persisted).toBe(false);
    expect(post).toHaveBeenCalledTimes(1);
    expect(reporter.outbox.listAll()).toEqual([]);
  });

  it("keeps the result pending when the outbox itself fails", async () => {
    const { post } = postReturning([{ status: 200, body: {} }]);
    const outbox = new InMemoryReportOutbox();
    vi.spyOn(outbox, "markReporting").mockImplementation(() => {
      throw new OutboxError("disk full");
    });
    vi.spyOn(outbox, "markRetry").mockImplementation(() => {
      throw new OutboxError("disk full");
    });
    const reporter = new ToolResultReporter({ post } as unknown as RestClient, {
      outbox,
      initialRetryDelayMs: 0,
    });

    const outcome = await reporter.reportPayload(payload());

    expect(outcome.status).toBe(ReportStatus.PENDING);
    expect(String(outcome.error)).toContain("disk full");
    expect(post).not.toHaveBeenCalled();
  });
});
