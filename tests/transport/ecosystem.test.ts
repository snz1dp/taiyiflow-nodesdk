import { afterEach, describe, expect, it } from "vitest";
import {
  AgentAppClient,
  AgentPluginClient,
  ApiError,
  ClientDirectoryClient,
  CollaborationTaskClient,
  ConfigClient,
  ConfigurationError,
  FileClient,
  FlowMetadataClient,
  IntentionClient,
  McpServerClient,
  MemoryClient,
  ModelsClient,
  NoticeCreate,
  NotificationClient,
  NotificationPolicy,
  PlatformProbeClient,
  PrincipalClient,
  ProtocolError,
  QuotaCreditClient,
  RestClient,
  ScheduleClient,
  SessionGroupClient,
  SkillClient,
  TaiyiAgent,
  TodoCreate,
} from "../../src/index.js";
import { queryOf, replyBytes, replyJson, startApi, type Api } from "../support/api.js";

const apis: Api[] = [];
const clients: RestClient[] = [];
const agents: TaiyiAgent[] = [];

afterEach(async () => {
  clients.splice(0).forEach((client) => client.close());
  await Promise.all(agents.splice(0).map((agent) => agent.close()));
  await Promise.all(apis.splice(0).map((api) => api.close()));
});

async function api(routes: Parameters<typeof startApi>[0] = {}): Promise<Api> {
  const server = await startApi(routes);
  apis.push(server);
  return server;
}

function clientFor(server: Api): RestClient {
  const rest = new RestClient(server.url, { apiKey: "secret" });
  clients.push(rest);
  return rest;
}

describe("IntentionClient", () => {
  it("reads the intention of a run and of a message", async () => {
    const server = await api({
      "GET /api/v1/agents/flows/flow-1/runs/run-1/intention": replyJson({
        relation_questions: ["q"],
      }),
      "GET /api/v1/agents/flows/flow-1/messages/msg-1/intention": replyJson({
        relation_questions: [],
      }),
    });
    const intentions = new IntentionClient(clientFor(server));
    expect(await intentions.forRun("flow-1", "run-1")).toEqual({ relation_questions: ["q"] });
    expect(await intentions.forMessage("flow-1", "msg-1")).toEqual({ relation_questions: [] });
    expect(server.calls).toHaveLength(2);
  });

  it("returns undefined for 404 and raises other statuses", async () => {
    const server = await api({
      "GET /api/v1/agents/flows/flow-1/runs/missing/intention": replyJson(null, 404),
      "GET /api/v1/agents/flows/flow-1/runs/forbidden/intention": replyJson(
        { detail: "forbidden" },
        403,
      ),
      "GET /api/v1/agents/flows/flow-1/runs/broken/intention": replyJson([]),
    });
    const intentions = new IntentionClient(clientFor(server));
    expect(await intentions.forRun("flow-1", "missing")).toBeUndefined();
    const error = await intentions.forRun("flow-1", "forbidden").catch((caught: unknown) => caught);
    expect((error as ApiError).status).toBe(403);
    await expect(intentions.forRun("flow-1", "broken")).rejects.toThrow(ProtocolError);
  });
});

describe("ClientDirectoryClient", () => {
  it("reads online desktops and principals", async () => {
    const server = await api({
      "GET /api/v1/agents/client/online-desktops": replyJson({ online: true, connections: [] }),
      "GET /api/v1/agents/client/principals": replyJson({ data: [], total: 0 }),
    });
    const directory = new ClientDirectoryClient(clientFor(server));
    expect((await directory.onlineDesktops())["online"]).toBe(true);
    expect((await directory.principals())["total"]).toBe(0);
  });

  it("rejects a non-object directory response", async () => {
    const server = await api({ "GET /api/v1/agents/client/principals": replyJson([]) });
    await expect(new ClientDirectoryClient(clientFor(server)).principals()).rejects.toThrow(
      ProtocolError,
    );
  });
});

describe("QuotaCreditClient", () => {
  it("reads the current usage and checks a quota", async () => {
    const server = await api({
      "GET /api/v1/quotas/usage/current": replyJson({ quota_type: "credit" }),
      "POST /api/v1/quotas/check": replyJson({ passed: true }),
    });
    const quota = new QuotaCreditClient(clientFor(server));
    expect((await quota.currentUsage())["quota_type"]).toBe("credit");
    expect((await quota.checkQuota(5))["passed"]).toBe(true);
    expect(server.calls[1]!.json).toEqual({ required_credits: 5 });
  });

  it("requires positive credits before any request", async () => {
    const server = await api({ default: replyJson({}) });
    const quota = new QuotaCreditClient(clientFor(server));
    await expect(quota.checkQuota(0)).rejects.toThrow(ConfigurationError);
    expect(server.calls).toHaveLength(0);
  });

  it("scopes the credit balance by owner only when given", async () => {
    const server = await api({ "GET /api/v1/credits/balance": replyJson({ total_balance: 10 }) });
    const quota = new QuotaCreditClient(clientFor(server));
    await quota.balance();
    await quota.balance({ ownerAppId: "app-1" });
    expect(server.calls[0]!.url.search).toBe("");
    expect(queryOf(server.calls[1]!)).toEqual({ owner_appid: "app-1" });
  });

  it("sends the credit check body with defaults and overrides", async () => {
    const server = await api({ "POST /api/v1/credits/check": replyJson({ pass: true }) });
    const quota = new QuotaCreditClient(clientFor(server));
    await quota.checkCredits({ modelKey: "model-a" });
    await quota.checkCredits({
      modelKey: "model-a",
      modelFeature: "embedding",
      estimatedInputTokens: 10,
      estimatedOutputTokens: 20,
      ownerAppId: "app-1",
    });
    expect(server.calls.map((call) => call.json)).toEqual([
      { model_key: "model-a" },
      {
        model_key: "model-a",
        model_feature: "embedding",
        estimated_input_tokens: 10,
        estimated_output_tokens: 20,
        owner_appid: "app-1",
      },
    ]);
  });
});

describe("PlatformProbeClient", () => {
  it("sends auth on all probe endpoints (gateway requires login)", async () => {
    const server = await api({
      "GET /health": replyJson({ status: "ok" }),
      "GET /api/health_check": replyJson({ status: "ok" }),
      "GET /api/v1/version": replyJson({ version: "1.0.0" }),
    });
    const probes = new PlatformProbeClient(clientFor(server));
    await probes.health();
    await probes.healthCheck();
    await probes.version();
    expect(server.calls.map((call) => call.headers["authorization"])).toEqual([
      "Bearer secret",
      "Bearer secret",
      "Bearer secret",
    ]);
  });
});

describe("AgentAppClient and AgentPluginClient", () => {
  it("lists agent apps with default paging and optional filters", async () => {
    const server = await api({ "GET /api/v1/agents/agent-apps": replyJson([]) });
    const apps = new AgentAppClient(clientFor(server));
    await apps.list();
    await apps.list({ installedOnly: true, offset: 5, limit: 10 });
    expect(queryOf(server.calls[0]!)).toEqual({ offset: "0", limit: "100" });
    expect(queryOf(server.calls[1]!)).toEqual({
      installed_only: "true",
      offset: "5",
      limit: "10",
    });
  });

  it("reads, downloads and fetches the icon of an agent app", async () => {
    const server = await api({
      "GET /api/v1/agents/agent-apps/app-1": replyJson({ id: "app-1" }),
      "GET /api/v1/agents/agent-apps/app-1/download": replyBytes(new TextEncoder().encode("zip")),
      "GET /api/v1/agents/agent-apps/app-1/icon": replyBytes(new TextEncoder().encode("png")),
    });
    const apps = new AgentAppClient(clientFor(server));
    expect((await apps.get("app-1"))["id"]).toBe("app-1");
    expect(new TextDecoder().decode(await apps.download("app-1"))).toBe("zip");
    expect(new TextDecoder().decode(await apps.icon("app-1"))).toBe("png");
  });

  it("lists and downloads agent plugins", async () => {
    const server = await api({
      "GET /api/v1/agents/plugins": replyJson([]),
      "GET /api/v1/agents/plugins/plugin-1": replyJson({ id: "plugin-1" }),
      "GET /api/v1/agents/plugins/plugin-1/download": replyBytes(new TextEncoder().encode("pkg")),
    });
    const plugins = new AgentPluginClient(clientFor(server));
    await plugins.list();
    await plugins.list({ installedOnly: false, agentAppId: "app-1", terminalType: "cli" });
    expect(queryOf(server.calls[0]!)).toEqual({ offset: "0", limit: "100" });
    expect(queryOf(server.calls[1]!)).toEqual({
      installed_only: "false",
      agent_app_id: "app-1",
      terminal_type: "cli",
      offset: "0",
      limit: "100",
    });
    expect((await plugins.get("plugin-1"))["id"]).toBe("plugin-1");
    expect(new TextDecoder().decode(await plugins.download("plugin-1"))).toBe("pkg");
  });
});

describe("PrincipalClient", () => {
  it("sends todo and notice bodies without unset optional fields", async () => {
    const server = await api({
      default: replyJson({}),
      "POST /api/v1/agents/client/principals/todos": replyJson({ id: "t-1" }, 201),
    });
    const principals = new PrincipalClient(clientFor(server));
    const todo = await principals.createTodo(
      new TodoCreate({
        targetPrincipalId: " user-1 ",
        prompt: " 汇总周报 ",
        flowId: "flow-1",
        expiresInSeconds: 3600,
        deliveryPolicy: "queue_until_online",
        idempotencyKey: "  ",
        files: ["a.txt"],
      }),
    );
    expect(todo).toEqual({ id: "t-1" });
    expect(server.calls[0]!.json).toEqual({
      target_principal_id: "user-1",
      prompt: "汇总周报",
      flow_id: "flow-1",
      expires_in_seconds: 3600,
      delivery_policy: "queue_until_online",
      files: ["a.txt"],
    });

    server.calls.length = 0;
    await principals.createNotice(
      new NoticeCreate({ targetPrincipalId: "user-1", text: "build done", intent: "task_result" }),
    );
    expect(server.calls[0]!.url.pathname).toBe("/api/v1/agents/client/principals/notices");
    expect(server.calls[0]!.json).toEqual({
      target_principal_id: "user-1",
      text: "build done",
      intent: "task_result",
    });
  });

  it("rejects invalid todo, notice and policy input before any request", async () => {
    const server = await api({ default: replyJson({}) });
    const principals = new PrincipalClient(clientFor(server));
    const invalid: (() => unknown)[] = [
      () => new TodoCreate({ targetPrincipalId: " ", prompt: "p" }),
      () => new TodoCreate({ targetPrincipalId: "u", prompt: "" }),
      () => new TodoCreate({ targetPrincipalId: "u", prompt: "p", deliveryPolicy: "later" }),
      () => new TodoCreate({ targetPrincipalId: "u", prompt: "p", expiresInSeconds: 86401 }),
      () => new TodoCreate({ targetPrincipalId: "u", prompt: "p", expiresInSeconds: 0 }),
      () => new NoticeCreate({ targetPrincipalId: "u", text: "t", intent: "loud" }),
      () => new NoticeCreate({ targetPrincipalId: "u", text: "t", channel: "sms" }),
      () => new NoticeCreate({ targetPrincipalId: "u", text: "t", ttlSeconds: 31536001 }),
      () => new NotificationPolicy({ channels: [] }),
      () => new NotificationPolicy({ channels: ["desktop_ws", "pigeon"] }),
      () => new NotificationPolicy({ channels: ["inbox"], preferredChannel: "sms" }),
      () => new NotificationPolicy({ channels: ["inbox"], quietHours: "22:00" }),
      () => new NotificationPolicy({ channels: ["inbox"], quietHours: "24:00-08:00" }),
      () => new NotificationPolicy({ channels: ["inbox"], quietHours: "08:00-08:60" }),
      () => new NotificationPolicy({ channels: ["inbox"], maxNoticePerHour: 61 }),
      () => new NotificationPolicy({ channels: ["inbox"], maxNoticePerHour: 0 }),
      () => principals.getNotificationPolicy(" "),
    ];
    for (const build of invalid) {
      expect(build).toThrow(ConfigurationError);
    }
    expect(server.calls).toHaveLength(0);
  });

  it("reads and updates the notification policy", async () => {
    const server = await api({
      "GET /api/v1/agents/client/principals/principal-b/notification-policy": replyJson({
        channels: ["desktop_ws"],
      }),
      "PUT /api/v1/agents/client/principals/principal-b/notification-policy": replyJson({
        ok: true,
      }),
    });
    const principals = new PrincipalClient(clientFor(server));
    expect(await principals.getNotificationPolicy(" principal-b ")).toEqual({
      channels: ["desktop_ws"],
    });
    expect(
      await principals.updateNotificationPolicy(
        "principal-b",
        new NotificationPolicy({ channels: ["desktop_ws"], quietHours: "22:00-08:00" }),
      ),
    ).toEqual({ ok: true });
    const update = server.calls[1]!;
    expect(update.method).toBe("PUT");
    expect(update.json).toEqual({
      channels: ["desktop_ws"],
      preferred_channel: "auto",
      quiet_hours: "22:00-08:00",
      max_notice_per_hour: 20,
    });
  });

  it("defaults an unset quiet window and prefers a named channel", async () => {
    const policy = new NotificationPolicy({
      channels: ["inbox", "voice"],
      preferredChannel: " voice ",
      quietHours: "  ",
      maxNoticePerHour: 60,
    });
    expect(policy.toPayload()).toEqual({
      channels: ["inbox", "voice"],
      preferred_channel: "voice",
      quiet_hours: null,
      max_notice_per_hour: 60,
    });
  });
});

describe("FlowMetadataClient", () => {
  it("returns the typed metadata view", async () => {
    const server = await api({
      "GET /api/v1/run/flow-name/metadata": replyJson({
        id: "flow",
        features: ["reasoning", "future_feature"],
        future_field: { value: 1 },
      }),
    });
    const metadata = await new FlowMetadataClient(clientFor(server)).get("flow-name");
    expect(metadata.supports("future_feature")).toBe(true);
    expect(metadata.additionalProperties).toEqual({ future_field: { value: 1 } });
  });

  it("rejects a non-object metadata response", async () => {
    const server = await api({ "GET /api/v1/run/flow/metadata": replyJson([]) });
    await expect(new FlowMetadataClient(clientFor(server)).get("flow")).rejects.toThrow(
      ProtocolError,
    );
  });
});

describe("TaiyiAgent capability facades", () => {
  it("exposes one client per capability on the agent's REST channel", () => {
    const agent = new TaiyiAgent({
      baseUrl: "https://example.test",
      flowId: "flow-1",
      apiKey: "secret",
      enableBuiltinTools: false,
    });
    agents.push(agent);
    expect(agent.sessionGroups).toBeInstanceOf(SessionGroupClient);
    expect(agent.models).toBeInstanceOf(ModelsClient);
    expect(agent.skills).toBeInstanceOf(SkillClient);
    expect(agent.memories).toBeInstanceOf(MemoryClient);
    expect(agent.config).toBeInstanceOf(ConfigClient);
    expect(agent.flowMetadataApi).toBeInstanceOf(FlowMetadataClient);
    expect(agent.files).toBeInstanceOf(FileClient);
    expect(agent.schedules).toBeInstanceOf(ScheduleClient);
    expect(agent.collaborationTasks).toBeInstanceOf(CollaborationTaskClient);
    expect(agent.mcpServers).toBeInstanceOf(McpServerClient);
    expect(agent.intentions).toBeInstanceOf(IntentionClient);
    expect(agent.clientDirectory).toBeInstanceOf(ClientDirectoryClient);
    expect(agent.quotaCredits).toBeInstanceOf(QuotaCreditClient);
    expect(agent.probes).toBeInstanceOf(PlatformProbeClient);
    expect(agent.agentApps).toBeInstanceOf(AgentAppClient);
    expect(agent.agentPlugins).toBeInstanceOf(AgentPluginClient);
    expect(agent.notifications()).toBeInstanceOf(NotificationClient);
  });
});
