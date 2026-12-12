import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  CheckpointToolResultsAdapter,
  InMemoryReportOutbox,
  NOOP_LOGGER,
  OutboxStatus,
  PlatformResultReconciler,
  ReconcileVerdict,
  ReportConflictError,
  type ResumableCheckpoint,
  RestClient,
  SuspendedToolCallClient,
  ToolCallRecordClient,
  checkpointResultsEntry,
  clientResultEntry,
  reconcileOutboxDeadLetters,
} from "../../src/index.js";
import { readBody, startServer, type TestServer } from "../support/server.js";

interface Reply {
  readonly status?: number;
  readonly body: unknown;
}

type Responder = (url: URL) => Reply;

const RECORDS_PATH = "/api/v1/agents/flows/flow-1/sessions/session-1/messages/message-1/tool-calls";
const FALLBACK_PATH = "/api/v1/run/tool-calls/run-1/call-1";

const servers: TestServer[] = [];
const clients: RestClient[] = [];
afterEach(async () => {
  clients.splice(0).forEach((client) => client.close());
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

/** A platform stub whose answers and request log the test controls per step. */
async function platform(respond: Responder): Promise<{
  rest: RestClient;
  requests: URL[];
}> {
  const requests: URL[] = [];
  const server = await startServer(async (request, response) => {
    await readBody(request);
    const url = new URL(request.url ?? "", "http://x");
    requests.push(url);
    const reply = respond(url);
    response
      .writeHead(reply.status ?? 200, { "Content-Type": "application/json" })
      .end(JSON.stringify(reply.body));
  });
  servers.push(server);
  const rest = new RestClient(server.url, { apiKey: "key" });
  clients.push(rest);
  return { rest, requests };
}

function record(callId: string, status: string, messageId = "message-1"): Record<string, unknown> {
  return { call_id: callId, status, message_id: messageId, run_id: "run-1", via_client: true };
}

function page(data: readonly Record<string, unknown>[], total = data.length): Reply {
  return { body: { total, offset: 0, data } };
}

function clientPayload(callId = "call-1", messageId = "message-1"): Record<string, unknown> {
  return {
    flow_id: "flow-1",
    session_id: "session-1",
    run_id: "run-1",
    message_id: messageId,
    call_id: callId,
    success: true,
    result: { ok: true },
    error_message: null,
  };
}

function suspendPayload(callId = "call-1"): Record<string, unknown> {
  return {
    flow_id: "flow-1",
    session_id: "session-1",
    run_id: "run-1",
    message_id: "message-1",
    call_id: callId,
    suspend: { result: { correlation_id: "corr-1" }, response: "等待审批" },
  };
}

function checkpoint(overrides: Partial<ResumableCheckpoint> = {}): ResumableCheckpoint {
  return {
    id: "checkpoint-1",
    flowId: "flow-1",
    sessionId: "session-1",
    runId: "run-1",
    originClientId: undefined,
    originDeviceId: undefined,
    status: "waiting",
    version: 3,
    resumeStage: undefined,
    pauseReason: undefined,
    requiresUserResume: false,
    waitingCallIds: ["call-1"],
    pendingCallIds: [],
    uncertainCallIds: [],
    lastSubmissionId: undefined,
    lastSubmissionHash: undefined,
    updatedAt: undefined,
    expiresAt: undefined,
    extra: {},
    ...overrides,
  };
}

function checkpointEntry(payload: readonly Record<string, unknown>[]) {
  return checkpointResultsEntry({
    flowId: "flow-1",
    sessionId: "session-1",
    runId: "run-1",
    checkpointId: "checkpoint-1",
    checkpointVersion: 3,
    submissionId: "submission-1",
    payload,
  });
}

describe("PlatformResultReconciler", () => {
  it.each([
    [["success", "error"], "received"],
    [["success", "client_paused"], "discard_paused"],
    [["client_paused"], "discard_paused"],
    [["cancelled"], "discard_paused"],
    [["success", "cancelled"], "discard_paused"],
    [["waiting"], "unknown"],
    [["client_offline"], "unknown"],
    [["uncertain"], "unknown"],
    [["pending"], "unknown"],
  ] as const)(
    "(test_reconciliation: test_reconciler_verdicts) classifies %j as %s",
    async (statuses, verdict) => {
      const callIds = statuses.map((_status, index) => `call-${index}`);
      const { rest } = await platform(() =>
        page(statuses.map((status, index) => record(`call-${index}`, status))),
      );

      const result = await new PlatformResultReconciler(new ToolCallRecordClient(rest)).classify(
        "flow-1",
        "session-1",
        "run-1",
        new Map([["message-1", new Set(callIds)]]),
      );

      expect(result).toBe(verdict);
    },
  );

  it("(test_reconciliation: test_reconciler_missing_record_and_query_failure_are_unknown) treats a missing record and a failed query as unknown", async () => {
    let failing = false;
    const { rest, requests } = await platform((url) =>
      url.pathname === RECORDS_PATH
        ? failing
          ? { status: 500, body: { detail: "down" } }
          : page([record("call-1", "success")], 1)
        : { body: {} },
    );
    const reconciler = new PlatformResultReconciler(new ToolCallRecordClient(rest));

    expect(
      await reconciler.classify(
        "flow-1",
        "session-1",
        "run-1",
        new Map([["message-1", new Set(["call-9"])]]),
      ),
    ).toBe(ReconcileVerdict.UNKNOWN);
    failing = true;
    expect(
      await reconciler.classify(
        "flow-1",
        "session-1",
        "run-1",
        new Map([["message-1", new Set(["call-1"])]]),
      ),
    ).toBe(ReconcileVerdict.UNKNOWN);
    expect(requests).toHaveLength(2);
  });

  it("(test_reconciliation: test_reconciler_blank_message_and_empty_groups_are_unknown) refuses blank messages and empty groups", async () => {
    const { rest, requests } = await platform(() => page([]));
    const reconciler = new PlatformResultReconciler(new ToolCallRecordClient(rest));

    expect(await reconciler.classify("flow-1", "session-1", "run-1", new Map())).toBe(
      ReconcileVerdict.UNKNOWN,
    );
    expect(
      await reconciler.classify(
        "flow-1",
        "session-1",
        "run-1",
        new Map([[" ", new Set(["call-1"])]]),
      ),
    ).toBe(ReconcileVerdict.UNKNOWN);
    expect(
      await reconciler.classify(
        "flow-1",
        "session-1",
        "run-1",
        new Map([["message-1", new Set()]]),
      ),
    ).toBe(ReconcileVerdict.UNKNOWN);
    expect(requests).toHaveLength(0);
  });

  it("(test_reconciliation: test_classify_client_payload_requires_full_identity) requires the full identity before querying", async () => {
    const { rest, requests } = await platform(() => page([record("call-1", "success")], 1));
    const reconciler = new PlatformResultReconciler(new ToolCallRecordClient(rest));
    const partial = clientPayload();
    delete partial["run_id"];

    expect(await reconciler.classifyClientPayload(partial)).toBe(ReconcileVerdict.UNKNOWN);
    expect(requests).toHaveLength(0);
    expect(await reconciler.classifyClientPayload(clientPayload())).toBe(ReconcileVerdict.RECEIVED);
    expect(requests).toHaveLength(1);
  });

  it("(test_reconciliation: test_classify_checkpoint_calls_groups_and_counts) groups checkpoint calls and counts them", async () => {
    const { rest, requests } = await platform(() => page([record("call-1", "success")], 1));
    const reconciler = new PlatformResultReconciler(new ToolCallRecordClient(rest));
    const results = [clientPayload("call-1"), clientPayload("call-2")];
    const missingMessage = clientPayload("call-1");
    delete missingMessage["message_id"];

    expect(
      await reconciler.classifyCheckpointCalls(results, "flow-1", "session-1", "run-1", [
        "call-1",
        "call-3",
      ]),
    ).toBe(ReconcileVerdict.UNKNOWN);
    expect(
      await reconciler.classifyCheckpointCalls([missingMessage], "flow-1", "session-1", "run-1", [
        "call-1",
      ]),
    ).toBe(ReconcileVerdict.UNKNOWN);
    expect(requests).toHaveLength(0);
    expect(
      await reconciler.classifyCheckpointCalls(results, "flow-1", "session-1", "run-1", ["call-1"]),
    ).toBe(ReconcileVerdict.RECEIVED);
  });

  it("(test_reconciliation: test_classify_checkpoint_payload_groups_by_message) groups a checkpoint payload by message", async () => {
    const { rest, requests } = await platform((url) =>
      url.pathname === RECORDS_PATH
        ? page([record("call-1", "success")], 1)
        : page([record("call-2", "error", "message-2")], 1),
    );
    const reconciler = new PlatformResultReconciler(new ToolCallRecordClient(rest));

    expect(
      await reconciler.classifyCheckpointPayload(
        [clientPayload("call-1"), clientPayload("call-2", "message-2")],
        "flow-1",
        "session-1",
        "run-1",
      ),
    ).toBe(ReconcileVerdict.RECEIVED);
    expect(requests.map((url) => url.pathname)).toEqual([
      RECORDS_PATH,
      RECORDS_PATH.replace("message-1", "message-2"),
    ]);
    expect(
      await reconciler.classifyCheckpointPayload(
        [{ call_id: "call-1" }],
        "flow-1",
        "session-1",
        "run-1",
      ),
    ).toBe(ReconcileVerdict.UNKNOWN);
  });

  it("(test_reconciliation: test_rebound_message_id_falls_back_to_run_call_lookup) falls back to the run/call lookup after a message rebind", async () => {
    const { rest, requests } = await platform((url) =>
      url.pathname === RECORDS_PATH
        ? page([], 0)
        : { body: { run_id: "run-1", call_id: "call-1", status: "cancelled" } },
    );
    const reconciler = new PlatformResultReconciler(
      new ToolCallRecordClient(rest),
      new SuspendedToolCallClient(rest),
    );

    expect(await reconciler.classifyClientPayload(clientPayload())).toBe(
      ReconcileVerdict.DISCARD_PAUSED,
    );
    expect(requests.map((url) => url.pathname)).toEqual([RECORDS_PATH, FALLBACK_PATH]);
  });

  it("(test_reconciliation: test_run_call_fallback_non_deterministic_state_stays_unknown) keeps a non-deterministic fallback state unknown", async () => {
    const { rest } = await platform((url) =>
      url.pathname === RECORDS_PATH
        ? page([], 0)
        : { body: { run_id: "run-1", call_id: "call-1", status: "dispatching" } },
    );
    const reconciler = new PlatformResultReconciler(
      new ToolCallRecordClient(rest),
      new SuspendedToolCallClient(rest),
    );

    expect(await reconciler.classifyClientPayload(clientPayload())).toBe(ReconcileVerdict.UNKNOWN);
  });

  it("(test_reconciliation: test_run_call_fallback_failure_stays_unknown) keeps a failed fallback unknown", async () => {
    const { rest } = await platform((url) =>
      url.pathname === RECORDS_PATH ? page([], 0) : { status: 500, body: {} },
    );
    const reconciler = new PlatformResultReconciler(
      new ToolCallRecordClient(rest),
      new SuspendedToolCallClient(rest),
    );

    expect(await reconciler.classifyClientPayload(clientPayload())).toBe(ReconcileVerdict.UNKNOWN);
    expect(
      await new PlatformResultReconciler(new ToolCallRecordClient(rest)).classifyClientPayload(
        clientPayload(),
      ),
    ).toBe(ReconcileVerdict.UNKNOWN);
  });

  it("(test_reconciliation: test_suspend_accepted_via_run_call_fallback_after_rebind) resolves a suspend declaration only on proof", async () => {
    const { rest } = await platform((url) =>
      url.pathname === RECORDS_PATH
        ? page([], 0)
        : { body: { run_id: "run-1", call_id: "call-1", status: "waiting" } },
    );
    const reconciler = new PlatformResultReconciler(
      new ToolCallRecordClient(rest),
      new SuspendedToolCallClient(rest),
    );
    const incomplete = suspendPayload();
    delete incomplete["run_id"];

    expect(await reconciler.suspendAccepted(suspendPayload())).toBe(true);
    expect(await reconciler.suspendAccepted(incomplete)).toBe(false);
    expect(await reconciler.suspendAccepted({})).toBe(false);
  });
});

describe("reconcileOutboxDeadLetters", () => {
  it("(test_reconciliation: test_reconcile_outbox_dead_letters_deletes_resolved_only) deletes resolved entries only", async () => {
    const outbox = new InMemoryReportOutbox();
    const dead = (entry: { id: string }): string => outbox.markDeadLetter(entry.id, "http-404").id;
    const received = dead(outbox.put(clientResultEntry(clientPayload("call-1"))));
    const frozen = dead(outbox.put(clientResultEntry(clientPayload("call-2"))));
    const unknown = dead(outbox.put(clientResultEntry(clientPayload("call-3"))));
    const pending = outbox.put(clientResultEntry(clientPayload("call-4"))).id;
    const checkpointDead = dead(outbox.put(checkpointEntry([clientPayload("call-5")])));
    const { rest } = await platform(() =>
      page(
        [
          record("call-1", "success"),
          record("call-2", "client_paused"),
          record("call-3", "waiting"),
          record("call-5", "error"),
        ],
        4,
      ),
    );

    expect(await reconcileOutboxDeadLetters(outbox, new ToolCallRecordClient(rest))).toBe(3);
    expect(outbox.find(received)).toBeUndefined();
    expect(outbox.find(frozen)).toBeUndefined();
    expect(outbox.find(checkpointDead)).toBeUndefined();
    expect(outbox.find(unknown)).toMatchObject({ status: OutboxStatus.DEAD_LETTER });
    expect(outbox.find(pending)).toBeDefined();
  });

  it("(test_reconciliation: test_cancelled_dead_letter_is_discarded_without_replay) discards a cancelled dead letter without replaying", async () => {
    const outbox = new InMemoryReportOutbox();
    const entry = outbox.put(clientResultEntry(clientPayload()));
    outbox.markDeadLetter(entry.id, "http-400");
    const { rest, requests } = await platform(() => page([record("call-1", "cancelled")], 1));

    expect(await reconcileOutboxDeadLetters(outbox, new ToolCallRecordClient(rest))).toBe(1);

    expect(outbox.find(entry.id)).toBeUndefined();
    expect(requests.every((url) => url.pathname === RECORDS_PATH)).toBe(true);
  });

  it("(test_reconciliation: test_suspend_declaration_dead_letter_resolves_only_when_accepted) resolves a suspend declaration only when the platform accepted it", async () => {
    const outbox = new InMemoryReportOutbox();
    const accepted = outbox.put(clientResultEntry(suspendPayload("call-1")));
    outbox.markDeadLetter(accepted.id, "http-404");
    const unknown = outbox.put(clientResultEntry(suspendPayload("call-2")));
    outbox.markDeadLetter(unknown.id, "http-404");
    const { rest } = await platform(() =>
      page([record("call-1", "waiting"), record("call-2", "pending")], 2),
    );

    // waiting proves the declaration was accepted; pending is not deterministic and stays.
    expect(await reconcileOutboxDeadLetters(outbox, new ToolCallRecordClient(rest))).toBe(1);
    expect(outbox.find(accepted.id)).toBeUndefined();
    expect(outbox.find(unknown.id)).toMatchObject({ status: OutboxStatus.DEAD_LETTER });
  });

  it("keeps a dead letter whose deletion fails and reports it", async () => {
    const outbox = new InMemoryReportOutbox();
    const entry = outbox.put(clientResultEntry(clientPayload()));
    outbox.markDeadLetter(entry.id, "http-400");
    vi.spyOn(outbox, "delete").mockImplementation(() => {
      throw new Error("read-only file system");
    });
    const { rest } = await platform(() => page([record("call-1", "success")], 1));
    const logger = { ...NOOP_LOGGER, warn: vi.fn() };

    expect(
      await reconcileOutboxDeadLetters(outbox, new ToolCallRecordClient(rest), undefined, {
        logger,
      }),
    ).toBe(0);
    expect(logger.warn).toHaveBeenCalledWith(`Unable to delete reconciled dead-letter ${entry.id}`);
  });
});

describe("CheckpointToolResultsAdapter", () => {
  it("(test_outbox: test_checkpoint_retry_keeps_identity_and_acknowledged_replay_is_cleaned) keeps the identity across retries and cleans an acknowledged replay", () => {
    const outbox = new InMemoryReportOutbox();
    const adapter = new CheckpointToolResultsAdapter(outbox);
    const pending = { "call-1": { call_id: "call-1", result: "done" } };

    const first = adapter.prepare(checkpoint(), "flow-1", "session-1", pending);
    const retry = adapter.prepare(checkpoint(), "flow-1", "session-1", {});

    expect(first).toMatchObject({ persisted: true });
    expect(retry).toMatchObject({ persisted: true });
    expect(retry.entry).toMatchObject({
      submissionId: first.entry?.submissionId,
      submissionHash: first.entry?.submissionHash,
    });
    expect(retry.entry?.payload).toEqual(first.entry?.payload);
    expect(retry.toolResults).toEqual([{ call_id: "call-1", result: "done" }]);

    const acknowledged = adapter.prepare(
      checkpoint({
        lastSubmissionId: first.entry?.submissionId,
        lastSubmissionHash: first.entry?.submissionHash,
      }),
      "flow-1",
      "session-1",
      {},
    );
    expect(acknowledged.entry).toBeUndefined();
    expect(acknowledged.toolResults).toEqual([]);
    expect(outbox.listAll()).toEqual([]);
  });

  it("queues nothing when no outstanding call has a result", () => {
    const outbox = new InMemoryReportOutbox();
    const adapter = new CheckpointToolResultsAdapter(outbox);

    const prepared = adapter.prepare(
      checkpoint({ waitingCallIds: [], uncertainCallIds: ["call-2"] }),
      "flow-1",
      "session-1",
      { "call-1": { call_id: "call-1" } },
    );

    expect(prepared).toEqual({ entry: undefined, toolResults: [], persisted: true });
    expect(outbox.listAll()).toEqual([]);
  });

  it("submits outstanding calls in a stable order", () => {
    const adapter = new CheckpointToolResultsAdapter(new InMemoryReportOutbox());

    const prepared = adapter.direct(
      checkpoint({ waitingCallIds: ["call-2", "call-1"], uncertainCallIds: ["call-3"] }),
      "flow-1",
      "session-1",
      {
        "call-1": { call_id: "call-1" },
        "call-2": { call_id: "call-2" },
        "call-3": { call_id: "call-3" },
        "call-4": { call_id: "call-4" },
      },
    );

    expect(prepared.persisted).toBe(false);
    expect((prepared.toolResults as { call_id: string }[]).map((item) => item["call_id"])).toEqual([
      "call-1",
      "call-2",
      "call-3",
    ]);
    expect(prepared.entry).toMatchObject({ checkpointVersion: 3, runId: "run-1" });
  });

  it("dead-letters competing submissions for one checkpoint", () => {
    const outbox = new InMemoryReportOutbox();
    outbox.put(checkpointEntry([clientPayload("call-1")]));
    outbox.put(
      checkpointResultsEntry({
        flowId: "flow-1",
        sessionId: "session-1",
        runId: "run-1",
        checkpointId: "checkpoint-1",
        checkpointVersion: 3,
        submissionId: "submission-2",
        payload: [clientPayload("call-1")],
      }),
    );

    expect(() =>
      new CheckpointToolResultsAdapter(outbox).prepare(checkpoint(), "flow-1", "session-1", {}),
    ).toThrow(ReportConflictError);
    expect(outbox.listAll().map((entry) => entry.lastError)).toEqual([
      "multiple-checkpoint-submissions",
      "multiple-checkpoint-submissions",
    ]);
  });

  const conflicts: readonly [string, Partial<ResumableCheckpoint>][] = [
    ["checkpoint-identity-conflict", { flowId: "flow-2" }],
    ["checkpoint-version-conflict", { version: 4 }],
    ["checkpoint-archive-requires-reconciliation", { status: "cancelled" }],
    ["checkpoint-archive-requires-reconciliation", { status: "expired" }],
    ["submission-hash-conflict", { lastSubmissionId: "submission-1" }],
  ];
  it.each(conflicts)("conflicts with %s instead of guessing", (reason, overrides) => {
    const outbox = new InMemoryReportOutbox();
    const entry = outbox.put(checkpointEntry([clientPayload("call-1")]));

    expect(() =>
      new CheckpointToolResultsAdapter(outbox).prepare(
        checkpoint(overrides),
        overrides.flowId ?? "flow-1",
        "session-1",
        {},
      ),
    ).toThrow(ReportConflictError);
    expect(outbox.find(entry.id)).toMatchObject({
      status: OutboxStatus.DEAD_LETTER,
      lastError: reason,
    });
  });

  it("conflicts when the entry belongs to another flow or session", () => {
    const outbox = new InMemoryReportOutbox();
    const entry = outbox.put(checkpointEntry([clientPayload("call-1")]));

    expect(() =>
      new CheckpointToolResultsAdapter(outbox).prepare(checkpoint(), "flow-2", "session-1", {}),
    ).toThrow(ReportConflictError);
    expect(outbox.find(entry.id)?.lastError).toBe("checkpoint-identity-conflict");
  });

  it("(test_reconciliation: test_sync_reconcile_without_records_conflicts_on_not_waiting) conflicts on a call that is no longer outstanding without consulting records", async () => {
    const outbox = new InMemoryReportOutbox();
    const entry = outbox.put(checkpointEntry([clientPayload("call-1"), clientPayload("call-2")]));
    const { requests } = await platform(() => page([], 0));

    expect(() =>
      new CheckpointToolResultsAdapter(outbox).reconcile(
        entry,
        checkpoint(),
        "flow-1",
        "session-1",
      ),
    ).toThrow(ReportConflictError);
    expect(requests).toHaveLength(0);
    expect(outbox.find(entry.id)).toMatchObject({
      status: OutboxStatus.DEAD_LETTER,
      lastError: "call-not-waiting-or-uncertain",
    });
  });

  it("(test_reconciliation: test_checkpoint_reconcile_replays_only_outstanding) replays only the outstanding calls", async () => {
    const outbox = new InMemoryReportOutbox();
    const entry = outbox.put(checkpointEntry([clientPayload("call-1"), clientPayload("call-2")]));
    const { rest } = await platform(() =>
      page([record("call-1", "waiting"), record("call-2", "success")], 2),
    );

    const prepared = await new CheckpointToolResultsAdapter(outbox).reconcileWithRecords(
      entry,
      checkpoint(),
      "flow-1",
      "session-1",
      new ToolCallRecordClient(rest),
    );

    expect(prepared.entry).toEqual(entry);
    expect((prepared.toolResults as { call_id: string }[]).map((item) => item["call_id"])).toEqual([
      "call-1",
    ]);
    expect(outbox.find(entry.id)).toBeDefined();
  });

  it("(test_reconciliation: test_checkpoint_reconcile_unknown_conflicts_and_all_received_deletes) conflicts on unknown calls and deletes an entry whose calls were all resolved", async () => {
    const outbox = new InMemoryReportOutbox();
    const entry = outbox.put(checkpointEntry([clientPayload("call-1"), clientPayload("call-2")]));
    const { rest } = await platform(() =>
      page([record("call-1", "waiting"), record("call-2", "waiting")], 2),
    );
    const adapter = new CheckpointToolResultsAdapter(outbox);
    const records = new ToolCallRecordClient(rest);

    await expect(
      adapter.reconcileWithRecords(entry, checkpoint(), "flow-1", "session-1", records),
    ).rejects.toBeInstanceOf(ReportConflictError);
    expect(outbox.find(entry.id)?.lastError).toBe("call-not-waiting-or-uncertain");

    const fresh = outbox.put(checkpointEntry([clientPayload("call-1"), clientPayload("call-2")]));
    const resolved = await platform(() =>
      page([record("call-1", "success"), record("call-2", "client_paused")], 2),
    );
    const prepared = await adapter.reconcileWithRecords(
      fresh,
      checkpoint({ waitingCallIds: [] }),
      "flow-1",
      "session-1",
      new ToolCallRecordClient(resolved.rest),
    );

    expect(prepared).toEqual({ entry: undefined, toolResults: [], persisted: true });
    expect(outbox.find(fresh.id)).toBeUndefined();
  });

  it("accepted() drops the submission and the individual results it covers", () => {
    const outbox = new InMemoryReportOutbox();
    const entry = outbox.put(checkpointEntry([clientPayload("call-1"), clientPayload("call-2")]));
    const covered = outbox.put(clientResultEntry(clientPayload("call-1")));
    const unrelated = outbox.put(clientResultEntry(clientPayload("call-9")));

    new CheckpointToolResultsAdapter(outbox).accepted(entry);

    expect(outbox.find(entry.id)).toBeUndefined();
    expect(outbox.find(covered.id)).toBeUndefined();
    expect(outbox.find(unrelated.id)).toBeDefined();
    expect(() => new CheckpointToolResultsAdapter(outbox).accepted(undefined)).not.toThrow();
  });

  it.each([
    [404, undefined, "http-404", "dead_letter"],
    [409, "agent_loop_submit_rejected", "agent_loop_submit_rejected", "dead_letter"],
    [401, undefined, "http-401", "pending"],
    [429, undefined, "http-429", "pending"],
    [503, undefined, "http-503", "pending"],
    ["network", undefined, "network-error", "pending"],
  ] as const)("marks a %s failure as %s", async (status, code, lastError, expected) => {
    const outbox = new InMemoryReportOutbox();
    const entry = outbox.put(checkpointEntry([clientPayload("call-1")]));
    const error =
      status === "network"
        ? new Error("socket hang up")
        : new ApiError(status, { code }, { method: "POST", path: "results" });

    const outcome = new CheckpointToolResultsAdapter(outbox).failed(entry, error);

    expect(outcome).toBe(expected);
    expect(outbox.find(entry.id)).toMatchObject({
      lastError,
      retryCount: expected === "pending" ? 1 : 0,
    });
  });

  it("gives up when the retry budget of the outbox is exhausted", () => {
    const outbox = new InMemoryReportOutbox({ maxRetries: 1 });
    const entry = outbox.put(checkpointEntry([clientPayload("call-1")]));

    expect(new CheckpointToolResultsAdapter(outbox).failed(entry, new ApiError(503))).toBe(
      OutboxStatus.DEAD_LETTER,
    );
    expect(outbox.find(entry.id)?.lastError).toBe("retry-budget-exhausted");
  });
});
