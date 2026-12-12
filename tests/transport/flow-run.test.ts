import { afterEach, describe, expect, it } from "vitest";
import {
  ApiError,
  ChatRequest,
  ConfigurationError,
  FlowMetadata,
  FlowRunClient,
  FlowRunTimeoutError,
  ProtocolError,
  RestClient,
  SubmissionUnknownError,
  resolveServiceBaseUrl,
} from "../../src/index.js";
import { replyBytes, replyJson, startApi, type Api } from "../support/api.js";

const apis: Api[] = [];
const clients: RestClient[] = [];

afterEach(async () => {
  clients.splice(0).forEach((client) => client.close());
  await Promise.all(apis.splice(0).map((api) => api.close()));
});

async function api(routes: Parameters<typeof startApi>[0] = {}): Promise<Api> {
  const server = await startApi(routes);
  apis.push(server);
  return server;
}

function clientFor(server: Api): FlowRunClient {
  const rest = new RestClient(server.url, { apiKey: "secret" });
  clients.push(rest);
  return new FlowRunClient(rest);
}

const request = (): ChatRequest => ChatRequest.fromWire({ input_value: "hello" });
const task = (status = "running"): Record<string, unknown> => ({ task_id: "task-1", status });

describe("FlowRunClient", () => {
  it("runs synchronously without the asynchronous task mode", async () => {
    const server = await api({
      "POST /api/v1/run/flow%20name": replyJson(
        { outputs: ["document"], session_id: "session-1" },
        200,
        { "x-session-id": "session-header" },
      ),
    });
    const result = await clientFor(server).run("flow name", request());
    expect(server.calls[0]!.json).toEqual({ input_value: "hello", async: false });
    expect(result).toMatchObject({
      httpStatus: 200,
      mediaType: "application/json",
      sessionId: "session-1",
      responseSessionHeader: "session-header",
      outputs: ["document"],
    });
    expect(result.json).toEqual({ outputs: ["document"], session_id: "session-1" });
  });

  it("adopts the media type the platform declares in the body", async () => {
    const server = await api({
      "POST /api/v1/run/flow": replyJson({ media_type: "text/plain", outputs: [3, "a"] }),
    });
    const result = await clientFor(server).run("flow", request());
    expect(result.mediaType).toBe("text/plain");
    expect(result.outputs).toEqual(["a"]);
  });

  it("returns a non-JSON body untouched", async () => {
    const server = await api({
      "POST /api/v1/run/flow": replyBytes(new TextEncoder().encode("plain text"), 200, {
        "Content-Type": "text/plain",
      }),
    });
    const result = await clientFor(server).run("flow", request());
    expect(result.rawBody).toBe("plain text");
    expect(result.json).toBeUndefined();
    expect(result.outputs).toEqual([]);
  });

  it("rejects an asynchronous answer to a synchronous run and invalid JSON", async () => {
    const server = await api({
      "POST /api/v1/run/flow": replyJson(task(), 202),
      "POST /api/v1/run/broken": replyBytes(new TextEncoder().encode("{not json"), 200, {
        "Content-Type": "application/json",
      }),
    });
    const client = clientFor(server);
    await expect(client.run("flow", request())).rejects.toThrow(
      "Synchronous run unexpectedly returned an asynchronous task",
    );
    await expect(client.run("broken", request())).rejects.toThrow("invalid JSON");
  });

  it("raises the API error of a failed synchronous run", async () => {
    const server = await api({
      "POST /api/v1/run/flow": replyJson({ detail: "flow disabled" }, 422),
    });
    const error = await clientFor(server)
      .run("flow", request())
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(422);
  });

  it("submits asynchronously, polls until terminal and returns the task result", async () => {
    const server = await api({
      "POST /api/v1/run/flow": replyJson(task("pending"), 202),
      "GET /api/v1/run/tasks/task-1": (_call, response) => {
        const polls = server.calls.filter((call) => call.method === "GET").length;
        response
          .writeHead(200, { "Content-Type": "application/json" })
          .end(
            JSON.stringify(
              polls < 2
                ? task()
                : { ...task("success"), result: { outputs: ["done"], media_type: "text/plain" } },
            ),
          );
      },
    });
    const client = clientFor(server);
    const submitted = await client.submitAsync("flow", request());
    expect(submitted).toMatchObject({ taskId: "task-1", status: "pending", terminal: false });
    expect(server.calls[0]!.json).toEqual({ input_value: "hello", async: true });

    const completed = await client.awaitTask("task-1", {
      options: { pollIntervalMs: 1, overallTimeoutMs: 1_000 },
    });
    expect(completed.status).toBe("success");
    expect(completed.terminal).toBe(true);
    expect(completed.result).toMatchObject({ outputs: ["done"], mediaType: "text/plain" });
    expect(server.calls.filter((call) => call.method === "GET")).toHaveLength(2);
  });

  it("treats a failed submission transport as an unknown outcome and never retries", async () => {
    const server = await api({
      "POST /api/v1/run/flow": (_call, response) => response.socket?.destroy(),
    });
    await expect(clientFor(server).submitAsync("flow", request())).rejects.toBeInstanceOf(
      SubmissionUnknownError,
    );
    expect(server.calls).toHaveLength(1);
  });

  it("requires HTTP 202 and a task_id for an asynchronous submission", async () => {
    const server = await api({
      "POST /api/v1/run/flow": replyJson(task(), 200),
      "POST /api/v1/run/notask": replyJson({ status: "pending" }, 202),
      "POST /api/v1/run/rejected": replyJson({ detail: "quota exceeded" }, 429),
      "POST /api/v1/run/unparseable": replyBytes(new TextEncoder().encode("nope"), 202),
    });
    const client = clientFor(server);
    for (const flowId of ["flow", "notask", "unparseable"]) {
      await expect(client.submitAsync(flowId, request())).rejects.toBeInstanceOf(
        SubmissionUnknownError,
      );
    }
    const error = await client
      .submitAsync("rejected", request())
      .catch((caught: unknown) => caught);
    expect((error as ApiError).status).toBe(429);
    expect((error as ApiError).detail).toBe("quota exceeded");
  });

  it("surfaces a caller's cancellation unchanged instead of an unknown submission", async () => {
    const server = await api({ "POST /api/v1/run/flow": replyJson(task(), 202) });
    const controller = new AbortController();
    controller.abort();
    const error = await clientFor(server)
      .submitAsync("flow", request(), { signal: controller.signal })
      .catch((caught: unknown) => caught);
    expect(error).toBe(controller.signal.reason);
    expect(error).not.toBeInstanceOf(SubmissionUnknownError);
  });

  it("cancels the task on the platform when the overall timeout passes", async () => {
    const server = await api({
      "GET /api/v1/run/tasks/task-1": replyJson(task()),
      "POST /api/v1/run/tasks/task-1/cancel": replyJson(task("cancelled"), 202),
    });
    const client = clientFor(server);
    const error = await client
      .awaitTask("task-1", { options: { pollIntervalMs: 1, overallTimeoutMs: 5 } })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(FlowRunTimeoutError);
    expect((error as FlowRunTimeoutError).taskId).toBe("task-1");
    expect((error as FlowRunTimeoutError).cancellationRequested).toBe(true);
    const cancel = server.calls[server.calls.length - 1]!;
    expect(`${cancel.method} ${cancel.url.pathname}`).toBe("POST /api/v1/run/tasks/task-1/cancel");
  });

  it("requests the server-side cancellation once when the caller aborts the wait", async () => {
    const server = await api({
      "GET /api/v1/run/tasks/task-1": (_call, response) =>
        response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(task())),
      "POST /api/v1/run/tasks/task-1/cancel": replyJson(task("cancelled"), 202),
    });
    const controller = new AbortController();
    const waiting = clientFor(server).awaitTask("task-1", {
      options: { pollIntervalMs: 50, overallTimeoutMs: 5_000 },
      signal: controller.signal,
    });
    while (server.calls.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    controller.abort();
    await expect(waiting).rejects.toBe(controller.signal.reason);
    expect(server.calls.filter((call) => call.url.pathname.endsWith("/cancel"))).toHaveLength(1);
  });

  it("rejects an unknown task status as a protocol error without cancelling", async () => {
    const server = await api({ "GET /api/v1/run/tasks/task-1": replyJson(task("mystery")) });
    await expect(clientFor(server).awaitTask("task-1")).rejects.toThrow(
      "Unknown flow task status: mystery",
    );
    expect(server.calls).toHaveLength(1);
  });

  it("requires a task_id and status in task responses", async () => {
    const server = await api({
      "GET /api/v1/run/tasks/task-1": replyJson({ status: "running" }),
      "GET /api/v1/run/tasks/task-2": replyJson([]),
    });
    const client = clientFor(server);
    await expect(client.poll("task-1")).rejects.toThrow("requires task_id");
    await expect(client.poll("task-2")).rejects.toThrow(ProtocolError);
  });

  it("requires HTTP 202 for a cancellation", async () => {
    const server = await api({
      "POST /api/v1/run/tasks/task-1/cancel": replyJson(task("cancelled"), 200),
    });
    await expect(clientFor(server).cancel("task-1")).rejects.toThrow(
      "Task cancellation did not return HTTP 202",
    );
  });

  it("validates identifiers, poll options and the closed state", async () => {
    const server = await api();
    const client = clientFor(server);
    await expect(client.run(" ", request())).rejects.toThrow(ConfigurationError);
    await expect(client.poll(" ")).rejects.toThrow(ConfigurationError);
    await expect(client.awaitTask("task-1", { options: { pollIntervalMs: 0 } })).rejects.toThrow(
      "must be positive",
    );
    expect(server.calls).toHaveLength(0);
    client.close();
    await expect(client.awaitTask("task-1")).rejects.toThrow("Flow run client is closed");
  });
});

describe("resolveServiceBaseUrl", () => {
  it("prefers an explicit service base URL", () => {
    expect(resolveServiceBaseUrl("https://h.test/taiyi/composer", " https://s.test///")).toBe(
      "https://s.test",
    );
    expect(resolveServiceBaseUrl("https://h.test/taiyi/composer", "   ")).toBe(
      "https://h.test/taiyi/backend",
    );
  });

  it("switches only a trailing user-channel segment to the service channel", () => {
    expect(resolveServiceBaseUrl("https://h.test/taiyi/composer/")).toBe(
      "https://h.test/taiyi/backend",
    );
    expect(resolveServiceBaseUrl("https://h.test")).toBe("https://h.test");
    expect(resolveServiceBaseUrl("https://h.test/taiyi/composer/api")).toBe(
      "https://h.test/taiyi/composer/api",
    );
    expect(resolveServiceBaseUrl("http://h.test:8080/taiyi/backend")).toBe(
      "http://h.test:8080/taiyi/backend",
    );
  });
});

describe("FlowMetadata", () => {
  it("retains unknown features and fields", () => {
    const metadata = FlowMetadata.fromWire({
      id: "flow",
      features: ["reasoning", "future_feature", 3],
      future_field: { value: 1 },
    });
    expect(metadata.supports("future_feature")).toBe(true);
    expect(metadata.supports("")).toBe(false);
    expect(metadata.features).toEqual(["reasoning", "future_feature"]);
    expect(metadata.additionalProperties).toEqual({ future_field: { value: 1 } });
    const raw = metadata.raw;
    raw["features"] = [];
    expect(metadata.features).toEqual(["reasoning", "future_feature"]);
  });

  it("maps every known field and tolerates wrong shapes", () => {
    const metadata = FlowMetadata.fromWire({
      id: 7,
      owner_appid: "app",
      name: "n",
      description: "d",
      enabled: true,
      is_chat: "yes",
      max_input_tokens: 1.5,
      welcome_message: "w",
      favicon: "f",
      logo: "l",
      avatar: "a",
      ai_name: "ai",
      questions: ["q1", "q2"],
      knowledges: [{ id: "k" }, "bad"],
      sub_head: "s",
      custom_fields: { a: [1] },
      shadow_flows: ["x"],
    });
    expect(metadata).toMatchObject({
      id: "7",
      ownerAppId: "app",
      name: "n",
      description: "d",
      enabled: true,
      isChat: undefined,
      maxInputTokens: undefined,
      welcomeMessage: "w",
      favicon: "f",
      logo: "l",
      avatar: "a",
      aiName: "ai",
      questions: ["q1", "q2"],
      knowledges: [{ id: "k" }],
      subHead: "s",
      customFields: { a: [1] },
      shadowFlows: ["x"],
    });
    expect(metadata.additionalProperties).toEqual({});
    expect(FlowMetadata.fromWire({}).features).toEqual([]);
    expect(() => FlowMetadata.fromWire("x")).toThrow(ProtocolError);
  });
});
