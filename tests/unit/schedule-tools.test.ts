import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import {
  PluginManager,
  RestClient,
  ScheduleRoute,
  ScheduleTools,
  ToolCall,
  ToolResult,
  type ToolExecutionContext,
} from "../../src/index.js";
import {
  callsAs,
  queryOf,
  replyJson,
  startApi,
  type Api,
  type ApiHandler,
} from "../support/api.js";

// Ported from Python test_schedule_tools.py and test_schedule_notice.py.
const SCHEDULES = "/api/v1/agents/client/schedules";
const ROUTE = new ScheduleRoute({ clientType: "cli", clientId: "client-1", deviceId: "device-1" });

const open: Api[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const api of open.splice(0)) {
    await api.close();
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function workspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "schedule-tools-"));
  dirs.push(dir);
  return dir;
}

function context(overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return {
    sessionId: "session-1",
    flowId: "business-flow",
    runId: "run-1",
    workspace: workspace(),
    ...overrides,
  };
}

function call(name: string, args: Record<string, unknown>): ToolCall {
  return ToolCall.fromWire({ id: "call-1", name, arguments: args });
}

function createCall(extra: Record<string, unknown> = {}): ToolCall {
  return call("schedule_create", {
    name: "nightly",
    schedule_type: "cron",
    cron_expr: "0 0 * * *",
    prompt: "run",
    ...extra,
  });
}

async function start(routes: Readonly<Record<string, ApiHandler>>): Promise<{
  api: Api;
  tools: ScheduleTools;
  rest: RestClient;
}> {
  const api = await startApi(routes);
  open.push(api);
  const rest = new RestClient(api.url, { apiKey: "secret" });
  return { api, rest, tools: new ScheduleTools(rest, ROUTE) };
}

function created(): ApiHandler {
  return replyJson({ id: "s1" });
}

function body(api: Api, index = 0): Record<string, unknown> {
  return api.calls[index]?.json as Record<string, unknown>;
}

function metadata(api: Api, index = 0): Record<string, unknown> {
  return body(api, index)["metadata_payload"] as Record<string, unknown>;
}

function errorOf(result: ToolResult): string {
  return String(result.error);
}

function savedTask(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "s1",
    prompt: "saved prompt",
    action_kind: "agent_prompt",
    notice_payload: null,
    ...overrides,
  };
}

const NOTICE: Record<string, unknown> = {
  text: "  日报已生成  ",
  target_principal_id: " principal-b ",
  title: "日报",
  channel: "desktop_ws",
  intent: "report",
  ttl_seconds: 3600,
  deliver_when_offline: false,
  dedup_key: "daily-report",
  unexpected_key: "dropped",
};

function noticeCall(extra: Record<string, unknown> = {}): ToolCall {
  return createCall({
    name: "daily-notice",
    cron_expr: "0 9 * * *",
    prompt: undefined,
    action_kind: "notice",
    notice_payload: { ...NOTICE },
    ...extra,
  });
}

describe("ScheduleTools create", () => {
  it("converges options into metadata_payload; empty values clear", async () => {
    const { api, tools } = await start({ [`POST ${SCHEDULES}`]: created() });
    const result = await tools.create(
      context(),
      createCall({
        session_mode: "new_once",
        timeout_seconds: 120,
        mcp_server_ids: ["mcp-a"],
        skill_names: ["skill-a"],
      }),
    );
    const empty = await tools.create(
      context(),
      createCall({ session_mode: "", timeout_seconds: null, mcp_server_ids: [], skill_names: [] }),
    );
    expect(result.success && empty.success).toBe(true);
    const payload = body(api);
    for (const key of ["session_mode", "timeout_seconds", "mcp_server_ids", "skill_names"]) {
      expect(key in payload).toBe(false);
    }
    expect(metadata(api)).toMatchObject({
      session_mode: "new_once",
      timeout_seconds: 120,
      mcp_server_ids: ["mcp-a"],
      skill_names: ["skill-a"],
    });
    for (const key of ["session_mode", "timeout_seconds", "mcp_server_ids", "skill_names"]) {
      expect(key in metadata(api, 1)).toBe(false);
    }
  });

  it("persists the reasoning/model snapshot; explicit arguments win", async () => {
    const { api, tools } = await start({ [`POST ${SCHEDULES}`]: created() });
    const snapshot = await tools.create(
      context({ capabilities: { reasoning: true, model: "model-a" } }),
      createCall(),
    );
    const override = await tools.create(
      context({ capabilities: { reasoning: true, model: "model-a" } }),
      createCall({ reasoning: false, model: "model-b" }),
    );
    const fallback = await tools.create(context(), createCall());
    expect(snapshot.success && override.success && fallback.success).toBe(true);
    expect(metadata(api)).toMatchObject({ reasoning: true, model: "model-a" });
    expect(metadata(api, 1)).toMatchObject({ reasoning: false, model: "model-b" });
    expect(metadata(api, 2)).toMatchObject({ reasoning: false });
    expect("model" in metadata(api, 2)).toBe(false);
  });

  it("rejects wrong-typed reasoning, model and options before the request", async () => {
    const { api, tools } = await start({ [`POST ${SCHEDULES}`]: created() });
    const results = [
      await tools.create(context(), createCall({ reasoning: "yes" })),
      await tools.create(context(), createCall({ model: 42 })),
      await tools.create(context(), createCall({ session_mode: 7 })),
      await tools.create(context(), createCall({ skill_names: "skill-a" })),
      await tools.create(context(), createCall({ timeout_seconds: "abc" })),
    ];
    for (const result of results) {
      expect(result.success).toBe(false);
    }
    expect(api.calls).toHaveLength(0);
  });

  it("rounds timeout_seconds and accepts numeric strings", async () => {
    const { api, tools } = await start({ [`POST ${SCHEDULES}`]: created() });
    const rounded = await tools.create(context(), createCall({ timeout_seconds: 30.6 }));
    const numeric = await tools.create(context(), createCall({ timeout_seconds: "30" }));
    const cleared = await tools.create(context(), createCall({ timeout_seconds: 0 }));
    expect(rounded.success && numeric.success && cleared.success).toBe(true);
    expect(metadata(api)["timeout_seconds"]).toBe(31);
    expect(metadata(api, 1)["timeout_seconds"]).toBe(30);
    expect("timeout_seconds" in metadata(api, 2)).toBe(false);
  });

  it("requires session_id for the existing session mode", async () => {
    const { api, tools } = await start({ [`POST ${SCHEDULES}`]: created() });
    const missing = await tools.create(context(), createCall({ session_mode: "existing" }));
    const present = await tools.create(
      context(),
      createCall({ session_mode: "existing", session_id: "session-9" }),
    );
    expect(missing.success).toBe(false);
    expect(present.success).toBe(true);
    expect(body(api)["session_id"]).toBe("session-9");
    expect(metadata(api)["session_mode"]).toBe("existing");
  });

  it("injects the trusted route and drops forged routing fields", async () => {
    const { api, tools } = await start({
      [`POST ${SCHEDULES}`]: created(),
      [`PATCH ${SCHEDULES}/s1`]: created(),
      [`GET ${SCHEDULES}`]: replyJson([]),
    });
    const createdResult = await tools.create(
      context(),
      createCall({ client_type: "desktop", client_id: "evil", device_id: "evil" }),
    );
    const updated = await tools.update(
      context(),
      call("schedule_update", { schedule_id: "s1", name: "x", client_id: "evil" }),
    );
    const listed = await tools.list(context(), call("schedule_list", {}));
    expect(createdResult.success && updated.success && listed.success).toBe(true);
    expect(body(api)).toMatchObject({
      client_type: "cli",
      client_id: "client-1",
      device_id: "device-1",
    });
    const { patch, list } = callsAs(api, "create", "patch", "list");
    expect(patch.json).toMatchObject({ client_id: "client-1" });
    expect("device_id" in (patch.json as Record<string, unknown>)).toBe(true);
    expect(queryOf(list)).toMatchObject({ client_id: "client-1", device_id: "device-1" });
  });

  it("rejects create and update without a complete route; reads stay available", async () => {
    const { api, rest } = await start({
      [`POST ${SCHEDULES}`]: created(),
      [`GET ${SCHEDULES}`]: replyJson([]),
    });
    const noRoute = new ScheduleTools(rest);
    const partial = new ScheduleTools(
      rest,
      new ScheduleRoute({ clientType: "cli", clientId: " ", deviceId: "" }),
    );
    const rejected = await noRoute.create(context(), createCall());
    const rejectedUpdate = await noRoute.update(
      context(),
      call("schedule_update", { schedule_id: "s1", name: "x" }),
    );
    const incomplete = await partial.create(context(), createCall());
    const listed = await noRoute.list(context(), call("schedule_list", {}));
    expect([rejected.success, rejectedUpdate.success, incomplete.success]).toEqual([
      false,
      false,
      false,
    ]);
    expect(errorOf(rejected)).toContain("Schedule create/update requires a trusted route");
    expect(listed.success).toBe(true);
    expect(api.calls.map((entry) => entry.method)).toEqual(["GET"]);
  });

  it("defaults working_directory to the session workspace", async () => {
    const { api, tools } = await start({ [`POST ${SCHEDULES}`]: created() });
    const dir = workspace();
    const defaulted = await tools.create(context({ workspace: dir }), createCall());
    const explicit = await tools.create(
      context(),
      createCall({ working_directory: "/explicit/dir" }),
    );
    expect(defaulted.success && explicit.success).toBe(true);
    expect(body(api)["working_directory"]).toBe(dir);
    expect(body(api, 1)["working_directory"]).toBe("/explicit/dir");
  });

  it("nulls the scheduling params of other schedule types", async () => {
    const { api, tools } = await start({
      [`POST ${SCHEDULES}`]: created(),
      [`GET ${SCHEDULES}/s1`]: replyJson({ id: "s1" }),
      [`PATCH ${SCHEDULES}/s1`]: created(),
    });
    const result = await tools.create(
      context(),
      createCall({ interval_seconds: 120, run_at: "2026-12-03T00:00:00+08:00" }),
    );
    const changed = await tools.update(
      context(),
      call("schedule_update", {
        schedule_id: "s1",
        schedule_type: "interval",
        interval_seconds: 300,
        cron_expr: "0 0 * * *",
      }),
    );
    expect(result.success && changed.success).toBe(true);
    expect(body(api)).toMatchObject({
      cron_expr: "0 0 * * *",
      interval_seconds: null,
      run_at: null,
      flow_id: "business-flow",
    });
    const { changed: patch } = callsAs(api, "created", "changed");
    expect(patch.json).toMatchObject({
      interval_seconds: 300,
      run_at: null,
      cron_expr: null,
    });
    expect(api.calls).toHaveLength(2);
  });

  it("validates the schedule type and its params", async () => {
    const { api, tools } = await start({ [`POST ${SCHEDULES}`]: created() });
    const cases: [Record<string, unknown>, string][] = [
      [{ schedule_type: "daily" }, "schedule_type must be once, interval, or cron"],
      [{ schedule_type: "once" }, "run_at is required"],
      [{ schedule_type: "interval", interval_seconds: 30 }, "interval_seconds must be at least 60"],
      [
        { schedule_type: "interval", interval_seconds: 60.5 },
        "interval_seconds must be at least 60",
      ],
      [{ schedule_type: "cron", cron_expr: "0 0 * *" }, "cron_expr must contain five fields"],
    ];
    for (const [extra, message] of cases) {
      const result = await tools.create(context(), createCall(extra));
      expect(result.success, JSON.stringify(extra)).toBe(false);
      expect(errorOf(result)).toContain(message);
    }
    expect(api.calls).toHaveLength(0);
  });

  it("requires a trusted flowId", async () => {
    const { api, tools } = await start({ [`POST ${SCHEDULES}`]: created() });
    const result = await tools.create(context({ flowId: undefined }), createCall());
    expect(result.success).toBe(false);
    expect(errorOf(result)).toContain("Schedule tools require a trusted flowId");
    expect(api.calls).toHaveLength(0);
  });
});

describe("ScheduleTools update", () => {
  it("merges the saved metadata_payload before the patch", async () => {
    const { api, tools } = await start({
      [`GET ${SCHEDULES}/s1`]: replyJson({
        id: "s1",
        session_id: "session-9",
        metadata_payload: {
          reasoning: true,
          model: "model-a",
          session_mode: "existing",
          timeout_seconds: 90,
          skill_names: ["skill-a"],
        },
      }),
      [`PATCH ${SCHEDULES}/s1`]: created(),
    });
    const result = await tools.update(
      context(),
      call("schedule_update", { schedule_id: "s1", timeout_seconds: 120 }),
    );
    expect(result.success).toBe(true);
    expect(api.calls.map((entry) => entry.method)).toEqual(["GET", "PATCH"]);
    expect(body(api, 1)["metadata_payload"]).toEqual({
      reasoning: true,
      model: "model-a",
      session_mode: "existing",
      timeout_seconds: 120,
      skill_names: ["skill-a"],
    });
  });

  it("leaves metadata_payload alone for a plain field update", async () => {
    const { api, tools } = await start({
      [`GET ${SCHEDULES}/s1`]: replyJson({ id: "s1" }),
      [`PATCH ${SCHEDULES}/s1`]: created(),
    });
    const result = await tools.update(
      context(),
      call("schedule_update", { schedule_id: "s1", name: "renamed" }),
    );
    expect(result.success).toBe(true);
    expect(api.calls.map((entry) => entry.method)).toEqual(["PATCH"]);
    expect("metadata_payload" in body(api)).toBe(false);
    expect(body(api)["name"]).toBe("renamed");
  });

  it("accepts an update that carries only extension options", async () => {
    const { api, tools } = await start({
      [`GET ${SCHEDULES}/s1`]: replyJson({ id: "s1", metadata_payload: {} }),
      [`PATCH ${SCHEDULES}/s1`]: created(),
    });
    const result = await tools.update(
      context(),
      call("schedule_update", { schedule_id: "s1", skill_names: ["skill-b"] }),
    );
    const empty = await tools.update(context(), call("schedule_update", { schedule_id: "s1" }));
    expect(result.success).toBe(true);
    expect(empty.success).toBe(false);
    expect(errorOf(empty)).toBe("No schedule fields were supplied");
    expect(api.calls.map((entry) => entry.method)).toEqual(["GET", "PATCH"]);
    expect(metadata(api, 1)["skill_names"]).toEqual(["skill-b"]);
  });

  it("clears the saved model with a blank model", async () => {
    const { api, tools } = await start({
      [`GET ${SCHEDULES}/s1`]: replyJson({
        id: "s1",
        metadata_payload: { model: "model-a", reasoning: true },
      }),
      [`PATCH ${SCHEDULES}/s1`]: created(),
    });
    const result = await tools.update(
      context(),
      call("schedule_update", { schedule_id: "s1", model: "" }),
    );
    expect(result.success).toBe(true);
    expect(metadata(api, 1)).toEqual({ reasoning: true });
  });

  it("validates the final existing-session state before the patch", async () => {
    const { api, tools } = await start({
      [`GET ${SCHEDULES}/s1`]: replyJson({
        id: "s1",
        session_id: "session-9",
        metadata_payload: { session_mode: "existing" },
      }),
      [`PATCH ${SCHEDULES}/s1`]: created(),
    });
    const cleared = await tools.update(
      context(),
      call("schedule_update", { schedule_id: "s1", session_id: null }),
    );
    const modeChanged = await tools.update(
      context(),
      call("schedule_update", { schedule_id: "s1", session_id: null, session_mode: "always_new" }),
    );
    const replaced = await tools.update(
      context(),
      call("schedule_update", { schedule_id: "s1", session_id: "session-new" }),
    );
    expect(cleared.success).toBe(false);
    expect(errorOf(cleared)).toContain("existing");
    expect(modeChanged.success && replaced.success).toBe(true);
    expect(api.calls.filter((entry) => entry.method === "PATCH")).toHaveLength(2);
  });

  it("rejects a wrong-typed reasoning or model before the request", async () => {
    const { api, tools } = await start({
      [`GET ${SCHEDULES}/s1`]: replyJson({ id: "s1", metadata_payload: { reasoning: true } }),
    });
    const badReasoning = await tools.update(
      context(),
      call("schedule_update", { schedule_id: "s1", reasoning: "no" }),
    );
    const badModel = await tools.update(
      context(),
      call("schedule_update", { schedule_id: "s1", model: 7 }),
    );
    expect(errorOf(badReasoning)).toBe("reasoning must be a boolean");
    expect(errorOf(badModel)).toBe("model must be a string");
    expect(api.calls.map((entry) => entry.method)).toEqual(["GET", "GET"]);
  });
});

describe("ScheduleTools notice schedules", () => {
  it("normalizes the notice payload and fills the prompt", async () => {
    const { api, tools } = await start({ [`POST ${SCHEDULES}`]: created() });
    const result = await tools.create(context(), noticeCall());
    expect(result.success).toBe(true);
    expect(body(api)).toMatchObject({
      action_kind: "notice",
      notice_payload: {
        text: "日报已生成",
        target_principal_id: "principal-b",
        title: "日报",
        channel: "desktop_ws",
        intent: "report",
        ttl_seconds: 3600,
        deliver_when_offline: false,
        dedup_key: "daily-report",
      },
      prompt: "日报已生成",
    });
  });

  it("keeps an explicit prompt and accepts voice_broadcast", async () => {
    const { api, tools } = await start({ [`POST ${SCHEDULES}`]: created() });
    const result = await tools.create(
      context(),
      noticeCall({ action_kind: "voice_broadcast", prompt: "p" }),
    );
    expect(result.success).toBe(true);
    expect(body(api)).toMatchObject({ action_kind: "voice_broadcast", prompt: "p" });
  });

  it("drops notice_payload from an agent_prompt schedule", async () => {
    const { api, tools } = await start({ [`POST ${SCHEDULES}`]: created() });
    const result = await tools.create(
      context(),
      createCall({ notice_payload: { text: "ignored" }, action_kind: "agent_prompt" }),
    );
    expect(result.success).toBe(true);
    expect("notice_payload" in body(api)).toBe(false);
    expect(body(api)["action_kind"]).toBe("agent_prompt");
  });

  it.each([
    [null, "notice_payload object is required"],
    ["text", "notice_payload object is required"],
    [{}, "notice_payload.text is required"],
    [{ text: "ok", channel: "sms" }, "notice_payload.channel must be"],
    [{ text: "ok", intent: "urgent" }, "notice_payload.intent must be"],
    [{ text: "ok", ttl_seconds: 0 }, "ttl_seconds must be between 1 and 31536000"],
    [{ text: "ok", ttl_seconds: true }, "ttl_seconds must be between 1 and 31536000"],
    [{ text: "ok", ttl_seconds: 31536001 }, "ttl_seconds must be between 1 and 31536000"],
    [{ text: "ok", ttl_seconds: 1.5 }, "ttl_seconds must be between 1 and 31536000"],
    [{ text: "ok", deliver_when_offline: "yes" }, "deliver_when_offline must be a boolean"],
    [{ text: "ok", title: " " }, "notice_payload.title must be a non-empty string"],
  ])("rejects the invalid notice payload %j", async (noticePayload, message) => {
    const { api, tools } = await start({ [`POST ${SCHEDULES}`]: created() });
    const result = await tools.create(context(), noticeCall({ notice_payload: noticePayload }));
    expect(result.success).toBe(false);
    expect(errorOf(result)).toContain(message);
    expect(api.calls).toHaveLength(0);
  });

  it("rejects an unknown action kind", async () => {
    const { api, tools } = await start({ [`POST ${SCHEDULES}`]: created() });
    const result = await tools.create(context(), createCall({ action_kind: "sms" }));
    expect(result.success).toBe(false);
    expect(errorOf(result)).toBe("action_kind must be agent_prompt, notice, or voice_broadcast");
    expect(api.calls).toHaveLength(0);
  });

  it("uses the argument payload when updating to notice", async () => {
    const { api, tools } = await start({
      [`GET ${SCHEDULES}/s1`]: replyJson(savedTask()),
      [`PATCH ${SCHEDULES}/s1`]: created(),
    });
    const result = await tools.update(
      context(),
      call("schedule_update", {
        schedule_id: "s1",
        action_kind: "notice",
        notice_payload: { text: "go" },
      }),
    );
    expect(result.success).toBe(true);
    expect(api.calls.map((entry) => entry.method)).toEqual(["PATCH"]);
    expect(body(api)).toMatchObject({ action_kind: "notice", notice_payload: { text: "go" } });
    expect("prompt" in body(api)).toBe(false);
  });

  it("reuses the saved action and payload when only the notice text changes", async () => {
    const { api, tools } = await start({
      [`GET ${SCHEDULES}/s1`]: replyJson(
        savedTask({ action_kind: "notice", notice_payload: { text: "old", title: "T" } }),
      ),
      [`PATCH ${SCHEDULES}/s1`]: created(),
    });
    const result = await tools.update(
      context(),
      call("schedule_update", { schedule_id: "s1", notice_payload: { text: "new " } }),
    );
    expect(result.success).toBe(true);
    expect(body(api, 1)).toEqual({
      notice_payload: { text: "new" },
      action_kind: "notice",
      flow_id: "business-flow",
      client_type: "cli",
      client_id: "client-1",
      device_id: "device-1",
    });
  });

  it("renormalizes the saved notice when only the action kind changes", async () => {
    const { api, tools } = await start({
      [`GET ${SCHEDULES}/s1`]: replyJson(
        savedTask({
          action_kind: "notice",
          notice_payload: { text: "saved notice", channel: "inbox", rogue: 1 },
        }),
      ),
      [`PATCH ${SCHEDULES}/s1`]: created(),
    });
    const result = await tools.update(
      context(),
      call("schedule_update", { schedule_id: "s1", action_kind: "voice_broadcast" }),
    );
    expect(result.success).toBe(true);
    expect(body(api, 1)).toMatchObject({
      action_kind: "voice_broadcast",
      notice_payload: { text: "saved notice", channel: "inbox" },
    });
  });

  it("fails when switching to notice without any payload", async () => {
    const { api, tools } = await start({
      [`GET ${SCHEDULES}/s1`]: replyJson(savedTask()),
      [`PATCH ${SCHEDULES}/s1`]: created(),
    });
    const result = await tools.update(
      context(),
      call("schedule_update", { schedule_id: "s1", action_kind: "notice" }),
    );
    expect(result.success).toBe(false);
    expect(errorOf(result)).toContain("notice_payload object is required");
    expect(api.calls.map((entry) => entry.method)).toEqual(["GET"]);
  });

  it("clears the notice and restores the saved prompt when switching back", async () => {
    const { api, tools } = await start({
      [`GET ${SCHEDULES}/s1`]: replyJson(
        savedTask({ action_kind: "notice", notice_payload: { text: "saved notice" } }),
      ),
      [`PATCH ${SCHEDULES}/s1`]: created(),
    });
    const result = await tools.update(
      context(),
      call("schedule_update", { schedule_id: "s1", action_kind: "agent_prompt" }),
    );
    expect(result.success).toBe(true);
    expect(body(api, 1)).toMatchObject({
      notice_payload: null,
      action_kind: "agent_prompt",
      prompt: "saved prompt",
    });
  });

  it("keeps an explicit prompt when switching back to agent_prompt", async () => {
    const { api, tools } = await start({
      [`GET ${SCHEDULES}/s1`]: replyJson(savedTask()),
      [`PATCH ${SCHEDULES}/s1`]: created(),
    });
    const result = await tools.update(
      context(),
      call("schedule_update", {
        schedule_id: "s1",
        action_kind: "agent_prompt",
        prompt: "new prompt",
      }),
    );
    expect(result.success).toBe(true);
    expect(body(api, 1)["prompt"]).toBe("new prompt");
  });

  it("rejects a notice payload on a switch to agent_prompt", async () => {
    const { api, tools } = await start({ [`PATCH ${SCHEDULES}/s1`]: created() });
    const result = await tools.update(
      context(),
      call("schedule_update", {
        schedule_id: "s1",
        action_kind: "agent_prompt",
        notice_payload: { text: "x" },
      }),
    );
    expect(result.success).toBe(false);
    expect(errorOf(result)).toBe(
      "notice_payload is only valid for notice/voice_broadcast schedules",
    );
    expect(api.calls).toHaveLength(0);
  });

  it("fails when no prompt exists for a switch to agent_prompt", async () => {
    const { api, tools } = await start({
      [`GET ${SCHEDULES}/s1`]: replyJson(
        savedTask({ prompt: "  ", action_kind: "notice", notice_payload: { text: "n" } }),
      ),
      [`PATCH ${SCHEDULES}/s1`]: created(),
    });
    const result = await tools.update(
      context(),
      call("schedule_update", { schedule_id: "s1", action_kind: "agent_prompt" }),
    );
    expect(result.success).toBe(false);
    expect(errorOf(result)).toBe("prompt is required when switching a schedule to agent_prompt");
    expect(api.calls.map((entry) => entry.method)).toEqual(["GET"]);
  });
});

describe("ScheduleRoute", () => {
  it("normalizes blank fields and exposes the worker factory", () => {
    const blank = new ScheduleRoute({ clientType: "  ", clientId: " " });
    expect([blank.clientType, blank.clientId, blank.deviceId, blank.principalId]).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(new ScheduleRoute({ clientType: "cli" }).isComplete).toBe(false);
    expect(new ScheduleRoute({ clientType: "cli", clientId: "c" }).isComplete).toBe(true);
    expect(new ScheduleRoute({ deviceId: "d" }).isComplete).toBe(false);
    const worker = ScheduleRoute.worker("client-1", "device-1");
    expect(worker.clientType).toBe("cli");
    expect(worker.query()).toEqual({ client_id: "client-1", device_id: "device-1" });
  });

  it("stamps the route principal and drops a forged one", async () => {
    const { api, rest } = await start({ [`POST ${SCHEDULES}`]: created() });
    expect(
      new ScheduleRoute({ clientType: "cli", clientId: "c", principalId: "  " }).principalId,
    ).toBeUndefined();
    const principalRoute = new ScheduleRoute({
      clientType: "cli",
      clientId: "client-1",
      deviceId: "device-1",
      principalId: "  principal-source  ",
    });
    await new ScheduleTools(rest, principalRoute).create(
      context(),
      createCall({
        action_kind: "notice",
        notice_payload: { text: "hi" },
        principal_id: "forged",
      }),
    );
    expect(body(api)["principal_id"]).toBe("principal-source");
    await new ScheduleTools(rest, ROUTE).create(context(), createCall({ principal_id: "forged" }));
    expect("principal_id" in body(api, 1)).toBe(false);
  });
});

describe("ScheduleTools delete, toggle, runs and registration", () => {
  it("carries the route query on toggle and falls back to a local result", async () => {
    const { api, tools } = await start({
      [`POST ${SCHEDULES}/s1/disable`]: replyJson({ id: "s1", disabled: true }),
      [`POST ${SCHEDULES}/s1/enable`]: (_call, response) => {
        response.writeHead(204).end();
      },
    });
    const disabled = await tools.toggle(
      context(),
      call("schedule_toggle", { schedule_id: "s1", disabled: true }),
    );
    const enabled = await tools.toggle(
      context(),
      call("schedule_toggle", { schedule_id: "s1", disabled: false }),
    );
    expect(disabled.success && enabled.success).toBe(true);
    expect(disabled.result).toEqual({ id: "s1", disabled: true });
    expect(enabled.result).toEqual({ schedule_id: "s1", disabled: false });
    expect(queryOf(api.calls[0]!)).toEqual({ client_id: "client-1", device_id: "device-1" });
    expect(queryOf(api.calls[1]!)).toEqual({ client_id: "client-1", device_id: "device-1" });
  });

  it("rejects a non-boolean disabled flag and reports a failed toggle", async () => {
    const { api, tools } = await start({
      [`POST ${SCHEDULES}/s1/disable`]: replyJson({ detail: "gone" }, 404),
    });
    const invalid = await tools.toggle(
      context(),
      call("schedule_toggle", { schedule_id: "s1", disabled: "yes" }),
    );
    const failed = await tools.toggle(
      context(),
      call("schedule_toggle", { schedule_id: "s1", disabled: true }),
    );
    expect(errorOf(invalid)).toBe("disabled must be boolean");
    expect(failed.success).toBe(false);
    expect(api.calls).toHaveLength(1);
  });

  it("deletes and lists runs", async () => {
    const { api, tools } = await start({
      [`DELETE ${SCHEDULES}/s1`]: (_call, response) => {
        response.writeHead(204).end();
      },
      [`GET ${SCHEDULES}/s1/runs`]: replyJson({ items: [] }),
    });
    const deleted = await tools.delete(context(), call("schedule_delete", { schedule_id: "s1" }));
    const runs = await tools.runs(
      context(),
      call("schedule_runs", { schedule_id: "s1", limit: 5 }),
    );
    expect(deleted).toEqual({
      toolCallId: "call-1",
      success: true,
      result: { schedule_id: "s1", deleted: true },
    });
    expect(runs.success).toBe(true);
    expect(queryOf(api.calls[1]!)).toEqual({ offset: "0", limit: "5" });
  });

  it("validates the runs limit and required ids", async () => {
    const { api, tools } = await start({ [`GET ${SCHEDULES}/s1/runs`]: replyJson({ items: [] }) });
    const results = [
      await tools.runs(context(), call("schedule_runs", { schedule_id: "s1", limit: 0 })),
      await tools.runs(context(), call("schedule_runs", { schedule_id: "s1", limit: 101 })),
      await tools.runs(context(), call("schedule_runs", { schedule_id: "s1", limit: "5" })),
      await tools.runs(context(), call("schedule_runs", { schedule_id: "s1", limit: true })),
      await tools.runs(context(), call("schedule_runs", { schedule_id: " " })),
      await tools.delete(context(), call("schedule_delete", {})),
    ];
    for (const result of results) {
      expect(result.success).toBe(false);
    }
    expect(errorOf(results[0]!)).toBe("limit must be between 1 and 100");
    expect(errorOf(results[5]!)).toBe("schedule_id is required");
    expect(api.calls).toHaveLength(0);
  });

  it("registers the six tools with their definitions and handler binding", async () => {
    const { api, rest } = await start({
      [`POST ${SCHEDULES}`]: created(),
      [`GET ${SCHEDULES}`]: replyJson([]),
    });
    const plugins = new PluginManager();
    const tools = ScheduleTools.register(plugins, rest, ROUTE);
    expect([...plugins.toolNames]).toEqual([
      "schedule_list",
      "schedule_create",
      "schedule_update",
      "schedule_delete",
      "schedule_toggle",
      "schedule_runs",
    ]);
    const create = await plugins.execute(context(), createCall({ skill_names: ["s"] }));
    const list = await plugins.execute(context(), call("schedule_list", {}));
    expect(create.success && list.success, String(create.error)).toBe(true);
    expect(metadata(api)["skill_names"]).toEqual(["s"]);
    expect(queryOf(api.calls[1]!)).toMatchObject({
      flow_id: "business-flow",
      limit: "100",
      is_template: "false",
    });
    expect(tools).toBeInstanceOf(ScheduleTools);
  });

  it("returns the platform error as a failed result", async () => {
    const { api, tools } = await start({
      [`POST ${SCHEDULES}`]: replyJson({ detail: "quota exceeded" }, 429),
    });
    const result = await tools.create(context(), createCall());
    expect(result.success).toBe(false);
    expect(errorOf(result)).toContain("429");
    expect(api.calls).toHaveLength(1);
  });
});
