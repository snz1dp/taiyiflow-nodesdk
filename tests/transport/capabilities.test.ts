import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ApiError,
  CollaborationTaskClient,
  ConfigClient,
  FileClient,
  McpServerClient,
  MemoryClient,
  ModelsClient,
  NotificationClient,
  ProtocolError,
  RestClient,
  ScheduleClient,
  ServiceConfig,
  SessionClient,
  SessionGroupClient,
  SkillClient,
} from "../../src/index.js";
import { callsAs, queryOf, replyJson, sequence, startApi, type Api } from "../support/api.js";

const apis: Api[] = [];
const clients: RestClient[] = [];
const dirs: string[] = [];

afterEach(async () => {
  clients.splice(0).forEach((client) => client.close());
  await Promise.all(apis.splice(0).map((api) => api.close()));
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

async function api(routes: Parameters<typeof startApi>[0] = {}): Promise<Api> {
  const server = await startApi(routes);
  apis.push(server);
  return server;
}

function clientFor(
  server: Api,
  init: { accessToken?: () => string; onUnauthorized?: () => void } = {},
) {
  const rest = new RestClient(server.url, { apiKey: "secret", ...init });
  clients.push(rest);
  return rest;
}

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "taiyiflow-capabilities-"));
  dirs.push(dir);
  return dir;
}

describe("SessionClient", () => {
  it("routes session operations and message deletion", async () => {
    const server = await api({
      default: replyJson({}),
      "GET /api/v1/session_id": replyJson({ session_id: "new-session" }),
    });
    const sessions = new SessionClient(clientFor(server));
    const empty: Record<string, never> = {};

    expect(await sessions.createSessionId()).toBe("new-session");
    expect(
      await sessions.list("flow", { offset: 2, limit: 10, filters: { client_id: "client" } }),
    ).toEqual(empty);
    expect(await sessions.get("flow", "session")).toEqual(empty);
    expect(await sessions.rename("flow", "session", "renamed")).toEqual(empty);
    await sessions.delete("flow", "session");
    await sessions.deleteAll("flow", ["session"]);
    await sessions.messages("flow", "session", { filters: { enabled: true } });
    await sessions.deleteMessages("flow", "session", ["one", "two"]);

    expect(server.calls).toHaveLength(8);
    const { id, list, get, rename, remove, removeAll, messages, deleteMessages } = callsAs(
      server,
      "id",
      "list",
      "get",
      "rename",
      "remove",
      "removeAll",
      "messages",
      "deleteMessages",
    );
    expect(`${id.method} ${id.url.pathname}`).toBe("GET /api/v1/session_id");
    expect(queryOf(list)).toEqual({ client_id: "client", limit: "10", offset: "2" });
    expect(`${get.method} ${get.url.pathname}`).toBe(
      "GET /api/v1/agents/flows/flow/sessions/session",
    );
    expect(rename.json).toEqual({ session_name: "renamed" });
    expect([remove.method, removeAll.method]).toEqual(["DELETE", "DELETE"]);
    expect(queryOf(messages!)).toEqual({ enabled: "true" });
    expect(deleteMessages!.method).toBe("DELETE");
    expect(queryOf(deleteMessages!)).toEqual({ message_ids: "one,two" });
  });

  it("requires a non-blank session_id in the response", async () => {
    const server = await api({
      "GET /api/v1/session_id": replyJson({ session_id: " " }),
      "GET /api/v1/agents/flows/flow/sessions": replyJson([]),
    });
    const sessions = new SessionClient(clientFor(server));
    await expect(sessions.createSessionId()).rejects.toThrow(ProtocolError);
  });
});

describe("ModelsClient and SessionGroupClient", () => {
  it("lists models with an optional client_type", async () => {
    const server = await api({ "GET /api/v1/agents/flows/flow/models": replyJson([]) });
    const models = new ModelsClient(clientFor(server));
    await models.list("flow");
    await models.list("flow", { clientType: "cli" });
    expect(queryOf(server.calls[0]!)).toEqual({});
    expect(queryOf(server.calls[1]!)).toEqual({ client_type: "cli" });
  });

  it("routes session group CRUD and session moves", async () => {
    const server = await api({ default: replyJson({}) });
    const groups = new SessionGroupClient(clientFor(server));
    await groups.list("flow", {
      clientId: "client",
      keyword: "kw",
      orderBy: "name",
      offset: 1,
      limit: 5,
    });
    await groups.create({ name: "group" });
    await groups.get("group");
    await groups.update("group", { name: "renamed" });
    await groups.moveSessions(["s1"], "group");
    await groups.moveSessions(["s1"], undefined);
    await groups.delete("group");

    const { list, create, get, update, move, ungroup, remove } = callsAs(
      server,
      "list",
      "create",
      "get",
      "update",
      "move",
      "ungroup",
      "remove",
    );
    expect(queryOf(list)).toEqual({
      flow_id: "flow",
      client_id: "client",
      keyword: "kw",
      order_by: "name",
      offset: "1",
      limit: "5",
    });
    expect(create.json).toEqual({ name: "group" });
    expect(`${create.method} ${create.url.pathname}`).toBe("POST /api/v1/agents/session-groups");
    expect(`${get.method} ${get.url.pathname}`).toBe("GET /api/v1/agents/session-groups/group");
    expect(`${update.method} ${update.url.pathname}`).toBe(
      "POST /api/v1/agents/session-groups/group/update",
    );
    expect(move.json).toEqual({ session_ids: ["s1"], group_id: "group" });
    expect(ungroup.json).toEqual({ session_ids: ["s1"] });
    expect(`${ungroup.method} ${ungroup.url.pathname}`).toBe(
      "POST /api/v1/agents/session-groups/sessions",
    );
    expect(`${remove.method} ${remove.url.pathname}`).toBe(
      "DELETE /api/v1/agents/session-groups/group",
    );
  });
});

describe("SkillClient", () => {
  it("uses the backend multipart field for skill packages", async () => {
    const server = await api({ default: replyJson({}) });
    const skills = new SkillClient(clientFor(server));
    await skills.list({ context: { flow_id: "flow" } });
    await skills.getContent("skill", { context: { flow_id: "flow" } });
    await skills.upload({ name: "skill", content: "instructions" });
    await skills.uploadArchive({
      name: "skill",
      displayName: "Skill",
      filename: "skill.zip",
      zipContent: new TextEncoder().encode("zip-content"),
      summary: "summary",
      version: "1.0",
    });
    await skills.reportInstallation({ skill_package_id: "skill" });
    await skills.installations({ filters: { client_id: "client" } });
    await skills.uninstall("record");
    await skills.delete("skill");

    const { list, content, upload, archive, install, installations, uninstall, remove } = callsAs(
      server,
      "list",
      "content",
      "upload",
      "archive",
      "install",
      "installations",
      "uninstall",
      "remove",
    );
    expect(queryOf(list)).toEqual({ flow_id: "flow" });
    expect(`${content.method} ${content.url.pathname}`).toBe("GET /api/v1/agents/skills/skill");
    expect(upload.json).toEqual({ name: "skill", content: "instructions" });
    expect(`${archive.method} ${archive.url.pathname}`).toBe("POST /api/v1/agents/skills/upload");
    expect(server.uploads).toHaveLength(1);
    const multipart = new TextDecoder().decode(server.uploads[0]);
    expect(multipart).toContain('name="package_file"');
    expect(multipart).not.toContain('name="file";');
    expect(multipart).toContain('name="display_name"\r\n\r\nSkill');
    expect(multipart).toContain("zip-content");
    expect(install.url.pathname).toBe("/api/v1/agents/skills/installations");
    expect(queryOf(installations)).toEqual({ client_id: "client" });
    expect(`${uninstall.method} ${uninstall.url.pathname}`).toBe(
      "POST /api/v1/agents/skills/installations/record/uninstall",
    );
    expect(`${remove.method} ${remove.url.pathname}`).toBe("DELETE /api/v1/agents/skills/skill");
  });
});

describe("MemoryClient, ConfigClient and McpServerClient", () => {
  it("routes memory operations", async () => {
    const server = await api({ default: replyJson({}) });
    const memories = new MemoryClient(clientFor(server));
    await memories.list({ filters: { status: "active" } });
    await memories.create({ summary_text: "remember" });
    await memories.get("memory");
    await memories.forget("memory");
    await memories.restore("memory");
    expect(server.calls.map((call) => `${call.method} ${call.url.pathname}`)).toEqual([
      "GET /api/v1/agents/memories",
      "POST /api/v1/agents/memories",
      "GET /api/v1/agents/memories/memory",
      "POST /api/v1/agents/memories/memory/forget",
      "POST /api/v1/agents/memories/memory/restore",
    ]);
    expect(queryOf(server.calls[0]!)).toEqual({ status: "active" });
    expect(server.calls[1]!.json).toEqual({ summary_text: "remember" });
  });

  it("reads the raw config and the service config view", async () => {
    const server = await api({ "GET /api/v1/config": replyJson({ stream_protocol: "sse" }) });
    const config = new ConfigClient(clientFor(server));
    expect(await config.get()).toEqual({ stream_protocol: "sse" });
    expect((await config.getServiceConfig()).streamProtocol).toBe("sse");
  });

  it("lists, updates, toggles and removes MCP servers", async () => {
    const server = await api({ default: replyJson({}) });
    const servers = new McpServerClient(clientFor(server));
    await servers.list("flow", { clientType: "cli" });
    await servers.list("flow");
    await servers.create({ server_url: "https://mcp.test" });
    await servers.update("server", { name: "server" });
    await servers.setEnabled("server", true);
    await servers.delete("server");

    expect(queryOf(server.calls[0]!)).toEqual({ flow_id: "flow", client_type: "cli" });
    expect(queryOf(server.calls[1]!)).toEqual({ flow_id: "flow", client_type: "web" });
    const status = server.calls[4]!;
    expect(`${status.method} ${status.url.pathname}`).toBe(
      "POST /api/v1/agents/mcp/servers/server/status",
    );
    expect(String(status.headers["content-type"])).toBe("application/x-www-form-urlencoded");
    expect(status.text).toBe("enabled=true");
    expect(`${server.calls[5]!.method} ${server.calls[5]!.url.pathname}`).toBe(
      "DELETE /api/v1/agents/mcp/servers/server",
    );
  });
});

describe("ScheduleClient", () => {
  it("routes schedule operations and passes the route queries", async () => {
    const server = await api({ default: replyJson({}) });
    const schedules = new ScheduleClient(clientFor(server));
    await schedules.list({ filters: { disabled: false } });
    await schedules.get("schedule");
    await schedules.create({ name: "schedule" });
    await schedules.update("schedule", { name: "updated" });
    await schedules.delete("schedule");
    await schedules.enable("schedule", { route: { client_id: "client", device_id: "device" } });
    await schedules.disable("schedule", { route: { client_id: "client" } });
    await schedules.runs("schedule", { offset: 1, limit: 5, filters: { status: "running" } });
    await schedules.report("run", { status: "success" });

    const { list, get, create, update, remove, enable, disable, runs, report } = callsAs(
      server,
      "list",
      "get",
      "create",
      "update",
      "remove",
      "enable",
      "disable",
      "runs",
      "report",
    );
    expect(queryOf(list)).toEqual({ disabled: "false" });
    expect(`${get.method} ${get.url.pathname}`).toBe(
      "GET /api/v1/agents/client/schedules/schedule",
    );
    expect(`${create.method} ${create.url.pathname}`).toBe("POST /api/v1/agents/client/schedules");
    expect(`${update.method} ${update.url.pathname}`).toBe(
      "PATCH /api/v1/agents/client/schedules/schedule",
    );
    expect(update.json).toEqual({ name: "updated" });
    expect(`${remove.method} ${remove.url.pathname}`).toBe(
      "DELETE /api/v1/agents/client/schedules/schedule",
    );
    expect(`${enable.method} ${enable.url.pathname}`).toBe(
      "POST /api/v1/agents/client/schedules/schedule/enable",
    );
    expect(queryOf(enable)).toEqual({ client_id: "client", device_id: "device" });
    expect(`${disable.url.pathname}`).toBe("/api/v1/agents/client/schedules/schedule/disable");
    expect(queryOf(runs)).toEqual({ limit: "5", offset: "1", status: "running" });
    expect(`${report.method} ${report.url.pathname}`).toBe(
      "POST /api/v1/agents/client/schedules/runs/run/report",
    );
  });
});

describe("CollaborationTaskClient", () => {
  it("sends the lifecycle payloads and expected versions", async () => {
    const server = await api({ default: replyJson({}) });
    const tasks = new CollaborationTaskClient(clientFor(server));
    await tasks.create({ prompt: "work" });
    await tasks.get("task");
    await tasks.list({ filters: { status: "pending" } });
    await tasks.cancel("task", "request", { expectedVersion: 2 });
    await tasks.feedback("task", "ack", { client_id: "client", version: 2 });
    await tasks.acknowledged("task", { expectedVersion: 3 });
    await tasks.running("task");
    await tasks.progress("task", { percent: 50 }, { expectedVersion: 4 });
    await tasks.success("task", "done", { expectedVersion: 5 });
    await tasks.failure("task", " ", { expectedVersion: 6 });
    await tasks.cancelled("task", "cancel-request", { expectedVersion: 7 });

    const { create, get, list, cancel, feedback } = callsAs(
      server,
      "create",
      "get",
      "list",
      "cancel",
      "feedback",
    );
    const updates = server.calls.slice(5);
    expect(`${create.method} ${create.url.pathname}`).toBe(
      "POST /api/v1/agents/client/collaborations",
    );
    expect(`${get.method} ${get.url.pathname}`).toBe(
      "GET /api/v1/agents/client/collaborations/task",
    );
    expect(queryOf(list)).toEqual({ status: "pending" });
    expect(`${cancel.method} ${cancel.url.pathname}`).toBe(
      "POST /api/v1/agents/client/collaborations/task/cancel",
    );
    expect(cancel.json).toEqual({ request_id: "request", expected_version: 2 });
    expect(feedback.json).toEqual({ client_id: "client", version: 2, event: "ack" });
    expect(updates.every((call) => call.method === "PATCH")).toBe(true);
    expect(updates.map((call) => call.json)).toEqual([
      { status: "acknowledged", expected_version: 3 },
      { status: "running" },
      // Progress updates carry status_payload only: the platform rejects running -> running.
      { status_payload: { percent: 50 }, expected_version: 4 },
      { status: "success", result_payload: { result: "done" }, expected_version: 5 },
      { status: "failed", error_message: "Task execution failed", expected_version: 6 },
      {
        status: "cancelled",
        status_payload: { cancel_request_id: "cancel-request" },
        expected_version: 7,
      },
    ]);
  });

  it("keeps an object result as the result payload", async () => {
    const server = await api({ default: replyJson({}) });
    const tasks = new CollaborationTaskClient(clientFor(server));
    await tasks.success("task", { answer: 42 });
    await tasks.running("task", 30);
    expect(server.calls[0]!.json).toEqual({ status: "success", result_payload: { answer: 42 } });
    expect(server.calls[1]!.json).toEqual({ status: "running", status_payload: { progress: 30 } });
  });
});

describe("FileClient", () => {
  it("uploads with session_id as a query parameter and downloads by encoded path", async () => {
    const dir = tempDir();
    const source = path.join(dir, "hello.txt");
    writeFileSync(source, "hello");
    const server = await api({
      "POST /api/v1/agents/upload/flow": replyJson(
        { flowId: "flow", file_path: "flow/session/a.txt" },
        201,
      ),
      "GET /api/v1/agents/download/flow/session/folder/a%20b.txt": (_call, response) =>
        response.writeHead(200).end("downloaded"),
    });
    const files = new FileClient(clientFor(server));

    const uploaded = await files.upload("flow", "session", source, {
      remotePath: "folder/a b.txt",
    });
    expect(uploaded).toEqual({ flowId: "flow", filePath: "flow/session/a.txt" });
    expect(await files.download("flow", "session", "folder/a b.txt")).toEqual(
      new TextEncoder().encode("downloaded"),
    );

    const { upload, download } = callsAs(server, "upload", "download");
    expect(queryOf(upload)).toEqual({ session_id: "session" });
    const multipart = new TextDecoder().decode(server.uploads[0]);
    expect(multipart).not.toContain('name="session_id"');
    expect(multipart).toContain('name="file_path"\r\n\r\nfolder/a b.txt');
    expect(multipart).toContain('name="file"; filename="hello.txt"');
    expect(multipart).toContain("Content-Type: text/plain");
    expect(`${download.url.pathname}${download.url.search}`).toBe(
      "/api/v1/agents/download/flow/session/folder/a%20b.txt",
    );
  });

  it("accepts the snake_case flow_id and rejects a response without it", async () => {
    const dir = tempDir();
    const source = path.join(dir, "data.bin");
    writeFileSync(source, "payload");
    const server = await api({
      "POST /api/v1/agents/upload/flow": sequence([
        replyJson({ flow_id: "flow", file_path: "remote.txt" }, 201),
        replyJson({ file_path: "remote.txt" }, 201),
      ]),
    });
    const files = new FileClient(clientFor(server));
    expect((await files.upload("flow", "session", source)).flowId).toBe("flow");
    await expect(files.upload("flow", "session", source)).rejects.toThrow(ProtocolError);
    expect(String(server.calls[0]!.headers["content-type"])).toContain("multipart/form-data");
    expect(new TextDecoder().decode(server.uploads[0])).toContain("application/octet-stream");
  });

  it("resends the file body after a single token refresh", async () => {
    const dir = tempDir();
    const source = path.join(dir, "hello.txt");
    writeFileSync(source, "hello");
    const server = await api({
      "POST /api/v1/agents/upload/flow": sequence([
        replyJson({ detail: "expired" }, 401),
        replyJson({ flow_id: "flow", file_path: "remote.txt" }, 201),
      ]),
    });
    let token = "old-token";
    let refreshed = 0;
    const rest = clientFor(server, {
      accessToken: () => token,
      onUnauthorized: () => {
        refreshed += 1;
        token = "new-token";
      },
    });
    const uploaded = await new FileClient(rest).upload("flow", "session", source);
    expect(uploaded.filePath).toBe("remote.txt");
    expect(refreshed).toBe(1);
    expect(server.calls.map((call) => call.headers["authorization"])).toEqual([
      "Bearer old-token",
      "Bearer new-token",
    ]);
    expect(server.uploads).toHaveLength(2);
    expect(server.uploads.every((body) => new TextDecoder().decode(body).includes("hello"))).toBe(
      true,
    );
  });

  it("does not retry a second unauthorized response", async () => {
    const server = await api({ "GET /api/v1/config": replyJson({ detail: "expired" }, 401) });
    let refreshed = 0;
    const rest = clientFor(server, {
      onUnauthorized: () => {
        refreshed += 1;
      },
    });
    const error = await new ConfigClient(rest).get().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(401);
    expect(refreshed).toBe(1);
    expect(server.calls).toHaveLength(2);
  });

  it("rejects invalid files and over-limit batches before any upload", async () => {
    const dir = tempDir();
    const source = path.join(dir, "payload.bin");
    writeFileSync(source, "payload");
    const empty = path.join(dir, "empty.txt");
    writeFileSync(empty, "");
    const link = path.join(dir, "link.txt");
    symlinkSync(source, link);
    const oversized = path.join(dir, "oversized.bin");
    writeFileSync(oversized, Buffer.alloc(1024 * 1024 + 1, "x"));
    const server = await api({ default: replyJson({}) });
    const files = new FileClient(clientFor(server));
    const limits = new ServiceConfig({ max_file_size_upload: 1, once_max_file_count: 1 });

    await expect(files.upload("flow", "session", empty)).rejects.toThrow("must not be empty");
    await expect(files.upload("flow", "session", link)).rejects.toThrow("non-symbolic-link");
    await expect(
      files.upload("flow", "session", source, { allowedExtensions: ["txt"] }),
    ).rejects.toThrow("extension");
    await expect(files.upload("flow", "session", oversized, { limits })).rejects.toThrow(
      "exceeds max_file_size_upload",
    );
    await expect(files.uploadMany("flow", "session", [source, source], { limits })).rejects.toThrow(
      "count",
    );
    // The invalid second file fails the batch before the valid first file is sent.
    await expect(files.uploadMany("flow", "session", [source, empty])).rejects.toThrow(
      "must not be empty",
    );
    await expect(files.uploadMany("flow", "session", [])).rejects.toThrow(
      "At least one upload file",
    );
    expect(server.calls).toHaveLength(0);
  });

  it("uploads a validated batch in order", async () => {
    const dir = tempDir();
    const filesOnDisk = ["a.txt", "b.md"].map((name) => {
      const file = path.join(dir, name);
      writeFileSync(file, name);
      return file;
    });
    const server = await api({
      "POST /api/v1/agents/upload/flow": replyJson({ flow_id: "flow", file_path: "remote" }, 201),
    });
    const uploaded = await new FileClient(clientFor(server)).uploadMany(
      "flow",
      "session",
      filesOnDisk,
      { allowedExtensions: [".TXT", "md"] },
    );
    expect(uploaded).toHaveLength(2);
    expect(
      server.uploads.map((body) => new TextDecoder().decode(body).match(/filename="([^"]+)"/)?.[1]),
    ).toEqual(["a.txt", "b.md"]);
  });
});

describe("NotificationClient", () => {
  const delivery = {
    notification_id: "n-1",
    delivery_id: "d-1",
    sender_principal_id: "agent-1",
    target_principal_id: "user-1",
    intent: "notice",
    channel_hint: "desktop_ws",
    category: "approval",
    level: "info",
    title: "审批提醒",
    created_at: "2026-11-21T10:00:00+00:00",
    content: { text: "请审批" },
    payload: { task_id: "task-1" },
    delivery: { status: "delivered", attempt_count: 2, ack_at: null, read_at: null },
  };

  it("parses delivery payloads and enforces the limit contract", async () => {
    const server = await api({
      "GET /api/v1/client/notifications/recent": replyJson({ notifications: [delivery] }),
    });
    const notifications = new NotificationClient(clientFor(server));

    const deliveries = await notifications.recent(20);
    expect(queryOf(server.calls[0]!)).toEqual({ limit: "20" });
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({
      notificationId: "n-1",
      deliveryId: "d-1",
      senderPrincipalId: "agent-1",
      targetPrincipalId: "user-1",
      intent: "notice",
      channelHint: "desktop_ws",
      category: "approval",
      level: "info",
      title: "审批提醒",
      content: { text: "请审批" },
      payload: { task_id: "task-1" },
      createdAt: "2026-11-21T10:00:00+00:00",
      deliveryStatus: "delivered",
      attemptCount: 2,
      acknowledged: false,
      read: false,
      expiresAt: undefined,
    });
    expect(deliveries[0]!.raw["delivery_id"]).toBe("d-1");

    await notifications.recent();
    expect(queryOf(server.calls[1]!)).toEqual({ limit: "100" });
    await expect(notifications.recent(0)).rejects.toThrow(RangeError);
    await expect(notifications.recent(101)).rejects.toThrow(RangeError);
  });

  it("tolerates missing and invalid items", async () => {
    const server = await api({
      "GET /api/v1/client/notifications/recent": sequence([
        replyJson({}),
        replyJson({ notifications: ["bad", delivery] }),
      ]),
    });
    const notifications = new NotificationClient(clientFor(server));
    expect(await notifications.recent()).toEqual([]);
    const deliveries = await notifications.recent();
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.deliveryId).toBe("d-1");
  });

  it("marks read by notification_id and surfaces a missing notification", async () => {
    const server = await api({
      "POST /api/v1/client/notifications/n-1/read": replyJson({
        notification_id: "n-1",
        read_at: "2026-11-21T11:00:00+00:00",
      }),
      "POST /api/v1/client/notifications/n-2/read": replyJson({}),
      "POST /api/v1/client/notifications/missing/read": replyJson(
        { detail: "客户端通知不存在或已过期" },
        404,
      ),
    });
    const notifications = new NotificationClient(clientFor(server));

    expect(await notifications.markRead("n-1")).toEqual({
      notificationId: "n-1",
      readAt: "2026-11-21T11:00:00+00:00",
    });
    expect(server.calls[0]!.method).toBe("POST");
    expect(await notifications.markRead("n-2")).toEqual({
      notificationId: "n-2",
      readAt: undefined,
    });
    const error = await notifications.markRead("missing").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(404);
    expect((error as ApiError).detail).toBe("客户端通知不存在或已过期");
    await expect(notifications.markRead(" ")).rejects.toThrow(RangeError);
  });
});
