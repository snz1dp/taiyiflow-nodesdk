import { describe, expect, it } from "vitest";
import {
  AgentLoopControlResult,
  CloseCode,
  ResumableCheckpoint,
  RunContext,
  StreamEvent,
  describeClose,
  licenseErrorFromCloseReason,
} from "../../src/index.js";

function event(kind: string, data: Record<string, unknown>): StreamEvent {
  return new StreamEvent({ event: kind, data });
}

function freezeEvent(overrides: Record<string, unknown> = {}): StreamEvent {
  return event("message", {
    name: "agent_loop_network_freeze_requested",
    session_id: "session-1",
    run_id: "run-1",
    execution_attempt_id: "attempt-1",
    run_status: "network_freezing",
    pause_reason: "network",
    requires_user_resume: false,
    retry_after: 1,
    checkpoint_id: null,
    request_id: null,
    ...overrides,
  });
}

function networkCheckpoint(overrides: Record<string, unknown> = {}): StreamEvent {
  return event("message", {
    name: "agent_loop_checkpoint_created",
    session_id: "session-1",
    run_id: "run-1",
    checkpoint_id: "checkpoint-n1",
    checkpoint_status: "ready",
    pause_reason: "network",
    requires_user_resume: false,
    ...overrides,
  });
}

function userPauseCheckpoint(): StreamEvent {
  return event("message", {
    name: "agent_loop_checkpoint_created",
    run_id: "run-1",
    checkpoint_id: "checkpoint-u1",
    checkpoint_status: "paused",
    pause_reason: "user",
    requires_user_resume: true,
  });
}

function runSnapshot(runStatus: string, checkpoint: Record<string, unknown> | null): StreamEvent {
  return event("message", {
    name: "run_snapshot",
    run_id: "run-1",
    run_status: runStatus,
    checkpoint,
  });
}

function readyCheckpoint(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "cp-1",
    version: 1,
    status: "ready",
    resume_stage: "request_model",
    waiting_call_ids: [],
    uncertain_call_ids: [],
    requires_user_resume: false,
    ...overrides,
  };
}

function startedContext(): RunContext {
  const context = new RunContext();
  context.begin({ inputValue: "hello", sessionId: "session-1", runId: "run-1" });
  return context;
}

describe("network freeze predicates", () => {
  it("matches the backend payload and compatibility forms", () => {
    const freeze = freezeEvent();
    expect(freeze.isNetworkFreezeRequested).toBe(true);
    expect(freeze.isMessage).toBe(true);
    expect(freeze.isError).toBe(false);
    expect(freeze.errorMessage).toBeUndefined();
    expect(freeze.retryAfterSeconds).toBe(1);
    expect(freeze.isCheckpointCreated).toBe(false);
    expect(freeze.isNetworkResumableCheckpoint).toBe(false);
    for (const field of ["run_status", "status", "type", "code"]) {
      expect(event("message", { [field]: "network_freezing" }).isNetworkFreezeRequested).toBe(true);
    }
    expect(networkCheckpoint().isNetworkResumableCheckpoint).toBe(true);
    expect(networkCheckpoint().isNetworkFreezeRequested).toBe(false);
  });

  it("never treats a user pause or a legacy payload as a freeze", () => {
    expect(userPauseCheckpoint().isNetworkFreezeRequested).toBe(false);
    expect(userPauseCheckpoint().isNetworkResumableCheckpoint).toBe(false);
    expect(
      event("message", { run_status: "network_freezing", pause_reason: "user" })
        .isNetworkFreezeRequested,
    ).toBe(false);
    expect(
      event("custom", { name: "agent_loop_network_freeze_requested" }).isNetworkFreezeRequested,
    ).toBe(false);
    expect(new StreamEvent({ event: "message" }).isNetworkFreezeRequested).toBe(false);
    expect(new StreamEvent({ event: "message" }).isNetworkResumableCheckpoint).toBe(false);
    // A missing requires_user_resume stays conservative (older backend).
    const bare = networkCheckpoint();
    delete (bare.data as Record<string, unknown>).requires_user_resume;
    expect(bare.isNetworkResumableCheckpoint).toBe(false);
    expect(networkCheckpoint({ requires_user_resume: true }).isNetworkResumableCheckpoint).toBe(
      false,
    );
    expect(networkCheckpoint({ pause_reason: "tool_suspend" }).isNetworkResumableCheckpoint).toBe(
      false,
    );
  });

  it("parses the retry-after hint conservatively", () => {
    expect(freezeEvent().retryAfterSeconds).toBe(1);
    expect(freezeEvent({ retry_after: 0 }).retryAfterSeconds).toBe(0);
    expect(networkCheckpoint().retryAfterSeconds).toBeUndefined();
    for (const value of ["1", -1, 1.5, true, null]) {
      expect(freezeEvent({ retry_after: value }).retryAfterSeconds).toBeUndefined();
    }
    expect(new StreamEvent({ event: "message" }).retryAfterSeconds).toBeUndefined();
  });

  it("treats the service restart close as recoverable and not a license refusal", () => {
    expect(CloseCode.SERVICE_RESTART).toBe(1012);
    const reason = describeClose(1012, "service restart");
    expect(reason).toBe("Service restart (server draining): service restart");
    expect(licenseErrorFromCloseReason(reason)).toBeUndefined();
  });
});

describe("RunContext", () => {
  it("ignores events from other runs and blank identifiers", () => {
    const context = new RunContext({ runId: "run-1" });
    context.update(event("message", { run_id: "run-2", event_id: "evt-x" }));
    expect(context.afterEventId).toBeUndefined();
    context.update(event("message", { run_id: "run-1", event_id: "evt-1" }));
    expect(context.afterEventId).toBe("evt-1");
    context.update(event("message", "text" as never));
    context.update(event("message", { run_id: "  ", event_id: "" }));
    expect(context.afterEventId).toBe("evt-1");
  });

  it("tracks run identity, attempts and checkpoints from events", () => {
    const context = new RunContext();
    context.update(
      event("message", {
        run_id: "run-1",
        event_id: "evt-1",
        execution_attempt_id: "attempt-1",
        checkpoint_id: "cp-1",
        checkpoint_version: 3,
      }),
    );

    expect(context).toMatchObject({
      runId: "run-1",
      afterEventId: "evt-1",
      executionAttemptId: "attempt-1",
      checkpointId: "cp-1",
      checkpointVersion: 3,
      persisted: true,
    });
  });

  it("records the freeze in any event order and clears it on demand", () => {
    for (const order of [
      [freezeEvent(), networkCheckpoint()],
      [networkCheckpoint(), freezeEvent()],
    ]) {
      const context = new RunContext({ runId: "run-1" });
      for (const item of order) {
        context.update(item);
      }
      expect(context.networkFreezeSeen).toBe(true);
      context.consumeNetworkFreeze();
      expect(context.networkFreezeSeen).toBe(false);
    }
    const lost = new RunContext({ runId: "run-1" });
    lost.update(networkCheckpoint());
    expect(lost.networkFreezeSeen).toBe(true);
    const paused = new RunContext({ runId: "run-1" });
    paused.update(userPauseCheckpoint());
    expect(paused.networkFreezeSeen).toBe(false);
  });

  it("takes the retry-after hint from the freeze event", () => {
    const context = new RunContext({ runId: "run-1" });
    context.update(freezeEvent({ retry_after: 7 }));
    expect(context.retryAfterHintSeconds).toBe(7);
    context.update(networkCheckpoint());
    expect(context.retryAfterHintSeconds).toBe(7);
    context.noteRetryAfterHint(2);
    expect(context.retryAfterHintSeconds).toBe(2);
    context.noteRetryAfterHint(-1);
    expect(context.retryAfterHintSeconds).toBe(2);
  });

  it("resets the freeze marker and the hint when a new execution begins", () => {
    const context = new RunContext({
      runId: "run-1",
      networkFreezeSeen: true,
      retryAfterHintSeconds: 3,
    });
    context.begin({ inputValue: "x" });

    expect(context.networkFreezeSeen).toBe(false);
    expect(context.retryAfterHintSeconds).toBeUndefined();
  });

  it("tracks waiting and uncertain tool calls", () => {
    const context = new RunContext({ runId: "run-1" });
    context.update(
      event("message", {
        name: "tool_call_status",
        tool_call: { call_id: "c-1", status: "waiting" },
      }),
    );
    context.update(
      event("message", {
        name: "tool_call_status",
        tool_call: { call_id: "c-2", status: "uncertain" },
      }),
    );
    context.update(
      event("message", {
        name: "tool_call_status",
        tool_call: { call_id: "c-1", status: "waiting" },
      }),
    );

    expect(context.waitingCallIds).toEqual(["c-1"]);
    expect(context.uncertainCallIds).toEqual(["c-2"]);
    expect(context.hasOutstandingSuspensions).toBe(true);

    context.update(
      event("message", {
        name: "tool_call_status",
        tool_call: { call_id: "c-1", status: "success" },
      }),
    );
    expect(context.waitingCallIds).toEqual([]);

    const waiting = event("message", {
      name: "agent_loop_waiting",
      waiting_call_ids: ["c-9"],
      uncertain_call_ids: ["c-8"],
    });
    context.update(waiting);
    expect(context.waitingCallIds).toEqual(["c-9"]);
    expect(context.uncertainCallIds).toEqual(["c-8"]);

    context.update(
      event("message", {
        name: "agent_loop_checkpoint_created",
        checkpoint_id: "cp-1",
        checkpoint_status: "waiting",
        pause_reason: "tool_suspend",
        waiting_call_ids: ["c-5"],
      }),
    );
    expect(context.waitingCallIds).toEqual(["c-5"]);
    // An absent uncertain_call_ids list keeps the ids observed earlier.
    expect(context.uncertainCallIds).toEqual(["c-8"]);
    expect(context.hasOutstandingSuspensions).toBe(true);
    context.update(
      event("message", {
        name: "agent_loop_checkpoint_created",
        checkpoint_status: "ready",
        pause_reason: "tool_suspend",
      }),
    );
    expect(context.hasOutstandingSuspensions).toBe(false);
  });

  it("treats a ready snapshot with a resumable checkpoint as recoverable, not done", () => {
    const context = startedContext();
    expect(context.isSnapshotResumable).toBe(false);

    context.update(runSnapshot("ready", readyCheckpoint()));

    expect(context.isSnapshotResumable).toBe(true);
    expect(context.checkpointId).toBe("cp-1");
    expect(context.checkpointVersion).toBe(1);
  });

  it("does not treat a snapshot as resumable unless the run is frozen and ready", () => {
    const running = startedContext();
    running.update(runSnapshot("running", readyCheckpoint()));
    expect(running.isSnapshotResumable).toBe(false);

    const waiting = startedContext();
    waiting.update(
      runSnapshot("ready", readyCheckpoint({ status: "waiting", waiting_call_ids: ["c-1"] })),
    );
    expect(waiting.isSnapshotResumable).toBe(false);

    const userResume = startedContext();
    userResume.update(runSnapshot("ready", readyCheckpoint({ requires_user_resume: true })));
    expect(userResume.isSnapshotResumable).toBe(false);

    const none = startedContext();
    none.update(runSnapshot("ready", null));
    expect(none.isSnapshotResumable).toBe(false);

    // A malformed non-array value counts as "no outstanding calls" and must not block recovery.
    const malformed = startedContext();
    malformed.update(
      runSnapshot("ready", readyCheckpoint({ waiting_call_ids: "oops", uncertain_call_ids: 7 })),
    );
    expect(malformed.isSnapshotResumable).toBe(true);
  });

  it("makes the close of a resumed run authoritative until a fresh snapshot arrives", () => {
    const context = startedContext();
    context.update(runSnapshot("ready", readyCheckpoint()));
    context.consumeSnapshot();
    expect(context.isSnapshotResumable).toBe(false);

    context.update(runSnapshot("ready", readyCheckpoint()));
    expect(context.isSnapshotResumable).toBe(true);

    context.begin({ inputValue: "again", sessionId: "session-1", runId: "run-2" });
    expect(context.isSnapshotResumable).toBe(false);
  });

  it("applies control, checkpoint and adoption updates only to the expected generation", () => {
    const context = new RunContext();
    const generation = context.nextRecoveryGeneration();

    expect(
      context.updateControl(
        AgentLoopControlResult.fromWire({
          session_id: "s",
          run_id: "r-2",
          status: "paused",
          request_id: "req-1",
          checkpoint_id: "cp-2",
          subtask_cancel_requested: 0,
          subtask_cancel_pending: 0,
          subtask_cancel_failed: false,
        }),
        generation,
      ),
    ).toBe(true);
    expect(context).toMatchObject({ runId: "r-2", checkpointId: "cp-2" });

    expect(
      context.updateCheckpoint(
        ResumableCheckpoint.fromWire({
          id: "cp-3",
          flow_id: "f",
          session_id: "s",
          run_id: "r-3",
          status: "ready",
          version: 2,
          requires_user_resume: false,
          waiting_call_ids: [],
          pending_call_ids: [],
          uncertain_call_ids: [],
        }),
        generation + 1,
      ),
    ).toBe(false);
    expect(context.checkpointId).toBe("cp-2");
    expect(context.adoptExecution("r-9", "a-9", generation)).toBe(false);
  });

  it("adopts a waiting run only while no run identity is known", () => {
    const context = new RunContext();
    expect(context.adoptWaitingRun("run-1")).toBe(true);
    expect(context.adoptWaitingRun("run-2")).toBe(false);
    expect(new RunContext().adoptWaitingRun(" ")).toBe(false);
  });

  it("snapshots the client MCP binding with a deep copy on begin", () => {
    const binding = { local: [{ name: "echo", input_schema: { type: "object" } }] };
    const context = new RunContext();
    context.begin({
      inputValue: "hello",
      sessionId: "session-1",
      runId: "run-1",
      clientMcpServers: binding,
    });

    expect(context.clientMcpServers).toEqual(binding);
    const snapshot = context.clientMcpServers!;
    expect(snapshot).not.toBe(binding);
    (snapshot as Record<string, unknown>)["local"] = "mutated";
    expect(binding.local[0]?.name).toBe("echo");

    context.begin({ inputValue: "again", sessionId: "session-1", runId: "run-2" });
    expect(context.clientMcpServers).toBeUndefined();
  });
});
