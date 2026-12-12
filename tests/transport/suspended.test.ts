import { afterEach, describe, expect, it } from "vitest";
import {
  ApiError,
  ConfigurationError,
  ExternalToolResultClient,
  RESULT_TOKEN_HEADER,
  RestClient,
  SuspendedToolCallClient,
  ToolCallRecord,
  ToolCallRecordClient,
  TransportError,
  appendQuery,
} from "../../src/index.js";
import { readBody, startServer, type TestServer } from "../support/server.js";

interface Seen {
  readonly method: string | undefined;
  readonly url: URL;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: unknown;
}

const servers: TestServer[] = [];
const clients: RestClient[] = [];
afterEach(async () => {
  clients.splice(0).forEach((client) => client.close());
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

/** Starts a server answering every request with the same JSON value. */
async function jsonRest(value: unknown, status = 200): Promise<{ rest: RestClient; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = await startServer(async (request, response) => {
    const text = String(await readBody(request));
    seen.push({
      method: request.method,
      url: new URL(request.url ?? "", "http://x"),
      headers: request.headers,
      body: text ? JSON.parse(text) : undefined,
    });
    response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
  });
  servers.push(server);
  const rest = new RestClient(server.url, { apiKey: "secret" });
  clients.push(rest);
  return { rest, seen };
}

function submitResponse(): Record<string, unknown> {
  return {
    checkpoint_id: "checkpoint-1",
    run_id: "run-1",
    session_id: "session-1",
    status: "ready",
    changed: true,
    ready: true,
    waiting_call_ids: [],
    uncertain_call_ids: [],
  };
}

const waitingCall = {
  call_id: "call-1",
  run_id: "run-1",
  session_id: "session-1",
  session_title: "报销审批会话",
  requester_user_id: "user-r",
  requester_name: "申请人",
  requester_kind: "agentbot",
  status: "suspended",
  tool_name: "expense_approval",
  approval: { mode: "any" },
  notify: true,
  tally: null,
};

describe("SuspendedToolCallClient", () => {
  it("(test_suspended_client: test_submit_results_posts_idempotent_payload) posts an idempotent payload", async () => {
    const { rest, seen } = await jsonRest(submitResponse());

    const result = await new SuspendedToolCallClient(rest).submitResults(
      "session-1",
      [{ callId: "call-1", success: true, result: { ok: true } }],
      { submissionId: "submit-1", runId: "run-1" },
    );

    expect(result).toMatchObject({ ready: true, checkpointId: "checkpoint-1" });
    expect(seen[0]?.url.pathname).toBe("/api/v1/run/sessions/session-1/tool-results");
    expect(seen[0]?.body).toEqual({
      submission_id: "submit-1",
      tool_results: [{ call_id: "call-1", success: true, result: { ok: true } }],
      run_id: "run-1",
    });
  });

  it("(test_suspended_client: test_submit_results_generates_submission_id_when_omitted) generates a submission id when omitted", async () => {
    const { rest, seen } = await jsonRest(submitResponse());

    await new SuspendedToolCallClient(rest).submitResults("session-1", [
      { correlationId: "corr-1", error: "审批超时" },
    ]);

    expect(seen[0]?.body).toMatchObject({
      tool_results: [{ correlation_id: "corr-1", error: "审批超时" }],
    });
    expect(String((seen[0]?.body as Record<string, unknown>)["submission_id"])).toMatch(
      /^[0-9a-f-]{36}$/,
    );
    expect(seen[0]?.body).not.toHaveProperty("run_id");
    expect(seen[0]?.body).not.toHaveProperty("correlation_id");
  });

  it("(test_suspended_client: test_submit_results_validates_locators_and_failure_error) validates locators and failure errors", async () => {
    const rest = new RestClient("https://example.test", { apiKey: "secret" });
    clients.push(rest);
    const client = new SuspendedToolCallClient(rest);
    const cases: Parameters<typeof client.submitResults>[] = [
      ["session-1", []],
      ["session-1", [{ success: true }]],
      ["session-1", [{ callId: "c", correlationId: "x", success: true }]],
      ["session-1", [{ callId: "c", success: false }]],
      ["session-1", [{ callId: "c", success: true }], { submissionId: "x".repeat(65) }],
      ["session-1", [{ callId: "c", success: true }], { submissionId: "  " }],
      ["  ", [{ callId: "c", success: true }]],
    ];

    for (const args of cases) {
      await expect(client.submitResults(...args)).rejects.toBeInstanceOf(ConfigurationError);
    }
  });

  it("(test_suspended_client: test_submit_results_conflict_surfaces_structured_code) surfaces a conflict as a structured code", async () => {
    const { rest } = await jsonRest(
      { detail: { code: "agent_loop_submit_rejected", message: "同标识不同内容" } },
      409,
    );

    await expect(
      new SuspendedToolCallClient(rest).submitResults(
        "session-1",
        [{ callId: "call-1", success: true }],
        { submissionId: "submit-1" },
      ),
    ).rejects.toMatchObject({ status: 409, detailCode: "agent_loop_submit_rejected" });
  });

  it("(test_suspended_client: test_list_waiting_parses_calls_and_paginates) lists waiting calls with pagination", async () => {
    const { rest, seen } = await jsonRest([waitingCall]);

    const calls = await new SuspendedToolCallClient(rest).listWaiting({ limit: 10, offset: 20 });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      callId: "call-1",
      tally: null,
      sessionTitle: "报销审批会话",
      requesterUserId: "user-r",
      requesterName: "申请人",
      requesterKind: "agentbot",
    });
    expect(seen[0]?.url.searchParams.get("limit")).toBe("10");
    expect(seen[0]?.url.searchParams.get("offset")).toBe("20");
  });

  it("(test_suspended_client: test_list_waiting_rejects_out_of_range_pagination) rejects out-of-range pagination and shapes", async () => {
    const rest = new RestClient("https://example.test", { apiKey: "secret" });
    clients.push(rest);
    const client = new SuspendedToolCallClient(rest);
    await expect(client.listWaiting({ limit: 0 })).rejects.toBeInstanceOf(ConfigurationError);
    await expect(client.listWaiting({ limit: 201 })).rejects.toBeInstanceOf(ConfigurationError);
    await expect(client.listWaiting({ offset: -1 })).rejects.toBeInstanceOf(ConfigurationError);

    const shaped = await jsonRest({ list: [] });
    await expect(new SuspendedToolCallClient(shaped.rest).listWaiting()).rejects.toBeInstanceOf(
      TransportError,
    );
  });

  it("(test_suspended_client: test_get_call_includes_tally) gets a call with its tally", async () => {
    const { rest, seen } = await jsonRest({
      call_id: "call-1",
      run_id: "run-1",
      status: "suspended",
      approval: { mode: "quorum", min: 2 },
      tally: {
        approved_by: ["user-a"],
        rejected_by: [],
        pending: ["user-b"],
        approve_threshold: 2,
        reject_min: 1,
        outcome: "pending",
      },
    });

    const call = await new SuspendedToolCallClient(rest).get("run-1", "call-1");

    expect(call.tally?.pending).toEqual(["user-b"]);
    expect(seen[0]?.url.pathname).toBe("/api/v1/run/tool-calls/run-1/call-1");
  });

  it("(test_suspended_client: test_get_call_forbidden_surfaces_code) surfaces a forbidden call as a structured code", async () => {
    const { rest } = await jsonRest(
      { detail: { code: "tool_call_forbidden", message: "无权查看" } },
      403,
    );

    const failure = await new SuspendedToolCallClient(rest)
      .get("run-1", "call-1")
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ApiError);
    expect(failure).toMatchObject({ detailCode: "tool_call_forbidden" });
  });

  it("(test_suspended_client: test_decide_approve_posts_vote) posts an approval vote", async () => {
    const { rest, seen } = await jsonRest({
      decision: "approve",
      outcome: "approved",
      tally: null,
      changed: true,
      ready: true,
    });

    const result = await new SuspendedToolCallClient(rest).decide("run-1", "call-1", "approve", {
      result: { approved: true },
    });

    expect(result).toMatchObject({ outcome: "approved", changed: true, ready: true });
    expect(seen[0]?.url.pathname).toBe("/api/v1/run/tool-calls/run-1/call-1/decisions");
    expect(seen[0]?.body).toEqual({ decision: "approve", result: { approved: true } });
  });

  it("(test_suspended_client: test_decide_reject_requires_comment) requires a comment when rejecting", async () => {
    const rest = new RestClient("https://example.test", { apiKey: "secret" });
    clients.push(rest);
    const client = new SuspendedToolCallClient(rest);

    await expect(client.decide("run-1", "call-1", "reject")).rejects.toBeInstanceOf(
      ConfigurationError,
    );
    await expect(
      client.decide("run-1", "call-1", "reject", { comment: "   " }),
    ).rejects.toBeInstanceOf(ConfigurationError);
    await expect(
      client.decide("run-1", "call-1", "approve", { comment: "x".repeat(2001) }),
    ).rejects.toBeInstanceOf(ConfigurationError);
    await expect(client.decide("run-1", "call-1", "abstain" as never)).rejects.toBeInstanceOf(
      ConfigurationError,
    );
  });

  it.each([
    ["approval_already_voted", "reject", { comment: "金额不符" }],
    ["tool_call_not_suspended", "approve", {}],
  ] as const)(
    "(test_suspended_client: test_decide_%s) surfaces %s as a structured code",
    async (code, decision, init) => {
      const { rest } = await jsonRest({ detail: { code, message: "冲突" } }, 409);

      await expect(
        new SuspendedToolCallClient(rest).decide("run-1", "call-1", decision, init),
      ).rejects.toMatchObject({ status: 409, detailCode: code });
    },
  );

  it("(test_suspended_client: test_call_path_requires_ids) requires both ids", async () => {
    const rest = new RestClient("https://example.test", { apiKey: "secret" });
    clients.push(rest);
    const client = new SuspendedToolCallClient(rest);

    await expect(client.get("", "call-1")).rejects.toBeInstanceOf(ConfigurationError);
    await expect(client.get("run-1", " ")).rejects.toBeInstanceOf(ConfigurationError);
    await expect(client.decide(" ", "c", "approve")).rejects.toBeInstanceOf(ConfigurationError);
  });

  it("encodes path segments", async () => {
    const { rest, seen } = await jsonRest(waitingCall);

    await new SuspendedToolCallClient(rest).get("run/1", "call 1");

    expect(seen[0]?.url.pathname).toBe("/api/v1/run/tool-calls/run%2F1/call%201");
  });
});

describe("ExternalToolResultClient", () => {
  it("submits with the result token in its header and the gateway credential as bearer", async () => {
    const seen: Seen[] = [];
    const server = await startServer(async (request, response) => {
      seen.push({
        method: request.method,
        url: new URL(request.url ?? "", "http://x"),
        headers: request.headers,
        body: JSON.parse(String(await readBody(request))),
      });
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify(submitResponse()));
    });
    servers.push(server);
    const client = new ExternalToolResultClient(`${server.url}/`, () => "gateway-jwt");

    const result = await client.submitWithResultToken(
      [{ callId: "call-1", success: true, result: { ok: true } }],
      { submissionId: " submit-1 ", resultToken: " token-1 ", runId: " run-1 " },
    );
    client.close();

    expect(result.checkpointId).toBe("checkpoint-1");
    expect(seen[0]?.url.pathname).toBe("/api/v1/external/agent-loop/tool-results");
    expect(seen[0]?.headers["authorization"]).toBe("Bearer gateway-jwt");
    expect(seen[0]?.headers[RESULT_TOKEN_HEADER.toLowerCase()]).toBe("token-1");
    expect(seen[0]?.body).toEqual({
      submission_id: "submit-1",
      tool_results: [{ call_id: "call-1", success: true, result: { ok: true } }],
      run_id: "run-1",
    });
    expect(JSON.stringify(result)).not.toContain("token-1");
  });

  it("submits as a service account", async () => {
    const seen: Seen[] = [];
    const server = await startServer(async (request, response) => {
      seen.push({
        method: request.method,
        url: new URL(request.url ?? "", "http://x"),
        headers: request.headers,
        body: JSON.parse(String(await readBody(request))),
      });
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify(submitResponse()));
    });
    servers.push(server);
    const client = new ExternalToolResultClient(server.url, () => "service-token");

    await client.submitAsServiceAccount([{ correlationId: "corr-1", error: "拒绝" }], {
      submissionId: "submit-2",
      correlationId: "corr-1",
    });
    client.close();

    expect(seen[0]?.headers["authorization"]).toBe("Bearer service-token");
    expect(seen[0]?.headers[RESULT_TOKEN_HEADER.toLowerCase()]).toBeUndefined();
    expect(seen[0]?.body).toEqual({
      submission_id: "submit-2",
      tool_results: [{ correlation_id: "corr-1", error: "拒绝" }],
      correlation_id: "corr-1",
    });
  });

  it("fails fast without a credential or a result token", async () => {
    let requests = 0;
    const server = await startServer((_request, response) => {
      requests += 1;
      response.writeHead(200).end("{}");
    });
    servers.push(server);
    const anonymous = new ExternalToolResultClient(server.url);
    const blank = new ExternalToolResultClient(server.url, () => "  ");
    const missingToken = new ExternalToolResultClient(server.url, () => "jwt");

    await expect(
      anonymous.submitWithResultToken([{ callId: "c", success: true }], {
        submissionId: "s",
        resultToken: "t",
      }),
    ).rejects.toBeInstanceOf(ConfigurationError);
    await expect(
      blank.submitAsServiceAccount([{ callId: "c", success: true }], { submissionId: "s" }),
    ).rejects.toThrow(/Service-account credential is not configured/);
    await expect(
      missingToken.submitWithResultToken([{ callId: "c", success: true }], {
        submissionId: "s",
        resultToken: " ",
      }),
    ).rejects.toThrow(/result_token is required/);
    expect(requests).toBe(0);
  });

  it("requires a submission id and validates the items", async () => {
    const client = new ExternalToolResultClient("https://example.test", () => "jwt");

    await expect(
      client.submitAsServiceAccount([{ callId: "c", success: true }], { submissionId: " " }),
    ).rejects.toThrow(/submission_id is required/);
    await expect(
      client.submitAsServiceAccount([{ callId: "c", success: true }], {
        submissionId: "x".repeat(65),
      }),
    ).rejects.toThrow(/at most 64 characters/);
    await expect(client.submitAsServiceAccount([], { submissionId: "s" })).rejects.toThrow(
      /must not be empty/,
    );
    await expect(
      client.submitAsServiceAccount([{ success: true }], { submissionId: "s" }),
    ).rejects.toThrow(/exactly one of call_id or correlation_id/);
  });
});

describe("ToolCallRecordClient", () => {
  it("(test_reconciliation: test_tool_call_record_client_pages_in_created_order) pages in creation order and keeps the first record per call", async () => {
    const pages = [
      {
        data: [
          { call_id: "call-1", status: "waiting", message_id: "message-1", run_id: "run-1" },
          { call_id: "call-2", status: "waiting" },
        ],
        total: 3,
      },
      { data: [{ call_id: "call-1", status: "success" }], total: 3 },
    ];
    const server = await startServer((request, response) => {
      const offset = Number(new URL(request.url ?? "", "http://x").searchParams.get("offset"));
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify(pages[offset === 0 ? 0 : 1]));
    });
    servers.push(server);
    const rest = new RestClient(server.url, { apiKey: "secret" });
    clients.push(rest);
    const queries: URL[] = [];
    const listing = rest.get.bind(rest);
    rest.get = (path, options) => {
      queries.push(new URL(appendQuery(path, options?.params), "http://x"));
      return listing(path, options);
    };

    const records = await new ToolCallRecordClient(rest).byCallId(
      "flow-1",
      "session-1",
      "message-1",
      "run-1",
    );

    expect([...records.keys()]).toEqual(["call-1", "call-2"]);
    expect(records.get("call-1")).toMatchObject({
      status: "waiting",
      messageId: "message-1",
      runId: "run-1",
    });
    expect(queries[0]?.pathname).toBe(
      "/api/v1/agents/flows/flow-1/sessions/session-1/messages/message-1/tool-calls",
    );
    expect(Object.fromEntries(queries[0]?.searchParams ?? [])).toEqual({
      offset: "0",
      limit: "1000",
      run_id: "run-1",
      via_client: "true",
      order_by: "created_at asc",
    });
    expect(queries[1]?.searchParams.get("offset")).toBe("2");
  });

  it("stops after a page without a total and tolerates non-record items", async () => {
    const { rest, seen } = await jsonRest({
      data: [{ call_id: "call-1", status: "error" }, "junk"],
    });

    const records = await new ToolCallRecordClient(rest).byCallId("f", "s", "m", undefined);

    expect(records.get("call-1")?.resultReceived).toBe(true);
    expect(seen[0]?.url.searchParams.has("run_id")).toBe(false);
    expect(seen).toHaveLength(1);
  });

  it("validates its paging arguments and the response shape", async () => {
    const { rest } = await jsonRest([]);
    const client = new ToolCallRecordClient(rest);

    await expect(client.list("f", "s", "m", { offset: -1 })).rejects.toBeInstanceOf(RangeError);
    await expect(client.list("f", "s", "m", { limit: 0 })).rejects.toBeInstanceOf(RangeError);
    await expect(client.list("f", "s", "m", { limit: 1001 })).rejects.toBeInstanceOf(RangeError);
    await expect(client.list("f", "s", "m")).rejects.toBeInstanceOf(ConfigurationError);
  });

  it("passes the optional filters as query parameters", async () => {
    const { rest, seen } = await jsonRest({ data: [], total: 0 });

    await new ToolCallRecordClient(rest).list("f", "s", "m", {
      toolType: "client",
      viaClient: false,
      orderBy: "created_at desc",
      offset: 5,
      limit: 20,
    });

    expect(Object.fromEntries(seen[0]?.url.searchParams ?? [])).toEqual({
      offset: "5",
      limit: "20",
      tool_type: "client",
      via_client: "false",
      order_by: "created_at desc",
    });
  });

  it("classifies record states", () => {
    const status = (value: string): ToolCallRecord => ToolCallRecord.fromWire({ status: value });

    expect(status("success")).toMatchObject({ resultReceived: true, suspendAccepted: true });
    expect(status("error").resultReceived).toBe(true);
    expect(status("client_paused")).toMatchObject({
      frozenPaused: true,
      suspendAccepted: false,
    });
    expect(status("cancelled")).toMatchObject({ cancelled: true, suspendAccepted: true });
    expect(status("waiting").suspendAccepted).toBe(true);
    expect(status("uncertain").suspendAccepted).toBe(true);
    expect(status("pending")).toMatchObject({ resultReceived: false, suspendAccepted: false });
    expect(ToolCallRecord.fromWire({ status: 1, call_id: 7 }).status).toBe("");
  });
});
