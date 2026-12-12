import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ChatRequest } from "../../src/models/chat-request.js";
import { RestClient, TaiyiAgent, ToolCall } from "../../src/index.js";
import type { AgentOptions, ToolExecutionContext } from "../../src/index.js";
import { MediaUnderstandingPlugin } from "../../src/plugins/media.js";
import { PluginManager } from "../../src/plugins/manager.js";
import { readText, startServer, type TestServer } from "../support/server.js";

interface Reply {
  readonly status?: number;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
}

interface Recorded {
  readonly method: string;
  readonly pathname: string;
  readonly searchParams: URLSearchParams;
  readonly text: string;
}

/** Returns a reply, `"drop"` to cut the connection, or undefined when no route matches. */
type Responder = (record: Recorded, index: number) => Reply | "drop" | undefined;

const UPLOAD_PATH = "/api/v1/agents/upload/business-flow";
const MODELS_PATH = "/api/v1/agents/flows/business-flow/models";
const CATALOG = {
  available_models: [
    { model_key: "vision-model", multimodal_supported: true },
    { model_key: "text-model", multimodal_supported: false },
  ],
};

const servers: TestServer[] = [];
const clients: RestClient[] = [];
const agents: TaiyiAgent[] = [];
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(agents.splice(0).map((agent) => agent.close()));
  clients.splice(0).forEach((client) => client.close());
  await Promise.all(servers.splice(0).map((server) => server.close()));
  directories.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true }));
});

function workspace(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "taiyiflow-media-"));
  directories.push(directory);
  return realpathSync(directory);
}

/** A platform stub that offers every request to `respond` and logs it. */
async function platform(respond: Responder): Promise<{ rest: RestClient; requests: Recorded[] }> {
  const requests: Recorded[] = [];
  const server = await startServer(async (request, response) => {
    const url = new URL(request.url ?? "", "http://stub");
    const record: Recorded = {
      method: request.method ?? "",
      pathname: url.pathname,
      searchParams: url.searchParams,
      text: await readText(request),
    };
    requests.push(record);
    const reply = respond(record, requests.length - 1);
    if (reply === "drop") {
      request.socket.destroy();
      return;
    }
    response
      .writeHead(reply?.status ?? 200, {
        "Content-Type": "application/json",
        ...(reply?.headers ?? {}),
      })
      .end(JSON.stringify(reply?.body ?? {}));
  });
  servers.push(server);
  const rest = new RestClient(server.url, { apiKey: "key" });
  clients.push(rest);
  return { rest, requests };
}

function context(root: string, init: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return {
    sessionId: "session-1",
    flowId: "business-flow",
    runId: "run-1",
    workspace: root,
    ...init,
  };
}

function call(name: string, args: Record<string, unknown>): ToolCall {
  return ToolCall.fromWire({ id: "call-1", name, arguments: args });
}

function json(record: Recorded | undefined): Record<string, unknown> {
  return JSON.parse(record?.text ?? "{}") as Record<string, unknown>;
}

const uploads = (requests: readonly Recorded[]): Recorded[] =>
  requests.filter((record) => record.pathname === UPLOAD_PATH);

const submissions = (requests: readonly Recorded[]): Recorded[] =>
  requests.filter((record) => record.pathname === "/api/v1/run/image-flow");

/** Config for all four understanding flows and an upload route; `extra` is asked first. */
function imagePlatform(config: Record<string, unknown> = {}, extra: Responder = () => undefined) {
  return platform((record, index) => {
    const reply = extra(record, index);
    if (reply !== undefined) {
      return reply;
    }
    if (record.pathname === "/api/v1/config") {
      return {
        body: {
          image_flow_id: "image-flow",
          audio_flow_id: "audio-flow",
          video_flow_id: "video-flow",
          doc_unstructured_flow_id: "document-flow",
          ...config,
        },
      };
    }
    if (record.pathname === UPLOAD_PATH) {
      const name = /filename="([^"]+)"/.exec(record.text)?.[1] ?? "file";
      return { status: 201, body: { flow_id: "business-flow", file_path: `remote/${name}` } };
    }
    return undefined;
  });
}

/** A pending image task which `extra` can answer once it is polled. */
const pendingTask = (id: string): Reply => ({
  status: 202,
  body: { task_id: id, status: "pending" },
});

const successfulTask = (text: string): Reply => ({
  body: {
    task_id: "ignored",
    status: "success",
    session_id: "task-session",
    result: { outputs: [text] },
  },
});

describe("MediaUnderstandingPlugin", () => {
  it("uploads to the business flow and runs the image flow asynchronously", async () => {
    const root = workspace();
    writeFileSync(path.join(root, "image.png"), "image");
    const { rest, requests } = await imagePlatform({}, (record) => {
      if (record.pathname === "/api/v1/run/image-flow") {
        return pendingTask("flow-task-1");
      }
      return record.pathname === "/api/v1/run/tasks/flow-task-1"
        ? successfulTask("visible text")
        : undefined;
    });
    const plugin = new MediaUnderstandingPlugin(rest, { imagePollOptions: { pollIntervalMs: 5 } });
    const result = await plugin.image(
      context(root),
      call("image_understanding", { path: "image.png" }),
    );
    expect(result.success).toBe(true);
    expect(result.result).toMatchObject({
      text: "visible text",
      session_id: "task-session",
      uploaded_files: [
        {
          local_path: path.join(root, "image.png"),
          extension: "png",
          remote_path: "remote/image.png",
        },
      ],
    });
    // session_id travels as a query parameter, not a form field.
    const [upload] = uploads(requests);
    expect(upload?.searchParams.get("session_id")).toBe("session-1");
    expect(upload?.text).not.toContain('name="session_id"');
    expect(json(submissions(requests)[0])).toMatchObject({
      async: true,
      input_type: "any",
      output_type: "any",
      session_id: "session-1",
      files: ["remote/image.png"],
      tweaks: { "TextOutput-fXIUJ": { output_format: "text" } },
    });
    expect(json(submissions(requests)[0])).not.toHaveProperty("model");
    plugin.close();
  });

  it("runs the document flow synchronously and preserves structured output", async () => {
    const root = workspace();
    writeFileSync(path.join(root, "document.pdf"), "pdf");
    const { rest, requests } = await imagePlatform({}, (record) =>
      record.pathname === "/api/v1/run/document-flow"
        ? {
            body: {
              outputs: ['{"items":[{"text":"first"}],"extra":1}'],
              session_id: "document-session",
              media_type: "application/json",
            },
          }
        : undefined,
    );
    const plugin = new MediaUnderstandingPlugin(rest);
    const result = await plugin.document(
      context(root),
      call("document_unstructured", { path: "document.pdf", output_type: "json" }),
    );
    expect(result.success).toBe(true);
    expect(result.result).toMatchObject({
      count: 1,
      items: [{ text: "first" }],
      parsed_output: { extra: 1 },
      session_id: "document-session",
      uploaded_files: [{ remote_path: "remote/document.pdf" }],
    });
    const [submitted] = requests.filter(
      (record) => record.pathname === "/api/v1/run/document-flow",
    );
    expect(json(submitted)).toMatchObject({ async: false, output_type: "json" });
    plugin.close();
  });

  it.each([
    ['"plain text"', [{ text: "plain text" }], {}],
    ["not json at all", [{ text: "not json at all" }], { raw_output: "not json at all" }],
    ["[1, 2]", [1, 2], {}],
    ["[]", [], {}],
    ['{"items":[1],"extra":true}', [1], { parsed_output: { items: [1], extra: true } }],
    ['{"count":2}', [{ count: 2 }], { parsed_output: { count: 2 } }],
  ])("derives document items from output %s", async (output, items, extra) => {
    const root = workspace();
    writeFileSync(path.join(root, "document.pdf"), "pdf");
    const { rest } = await imagePlatform({}, (record) =>
      record.pathname === "/api/v1/run/document-flow" ? { body: { outputs: [output] } } : undefined,
    );
    const plugin = new MediaUnderstandingPlugin(rest);
    const result = await plugin.document(
      context(root),
      call("document_unstructured", { path: "document.pdf" }),
    );
    expect(result.success).toBe(true);
    expect(Object.keys(result.result ?? {}).sort()).toEqual(
      [
        "count",
        "items",
        "media_type",
        "session_id",
        "uploaded_files",
        ...Object.keys(extra),
      ].sort(),
    );
    expect(result.result).toMatchObject({ items, ...extra });
    plugin.close();
  });

  it("does not replay a submission whose outcome is unknown and keeps the upload receipt", async () => {
    const root = workspace();
    writeFileSync(path.join(root, "audio.mp3"), "audio");
    const { rest, requests } = await imagePlatform({}, (record) =>
      record.pathname === "/api/v1/run/audio-flow" ? "drop" : undefined,
    );
    const plugin = new MediaUnderstandingPlugin(rest);
    const result = await plugin.audio(
      context(root),
      call("audio_understanding", { path: "audio.mp3" }),
    );
    expect(result.success).toBe(false);
    expect(result.result).toMatchObject({
      failed_stage: "understanding",
      uploaded_files: [{ remote_path: "remote/audio.mp3" }],
    });
    expect(requests.filter((record) => record.pathname === "/api/v1/run/audio-flow")).toHaveLength(
      1,
    );
    plugin.close();
  });

  it("fails the whole batch during validation before the first upload", async () => {
    const root = workspace();
    writeFileSync(path.join(root, "good.png"), "image");
    writeFileSync(path.join(root, "empty.png"), "");
    const { rest, requests } = await imagePlatform();
    const plugin = new MediaUnderstandingPlugin(rest);
    const result = await plugin.image(
      context(root),
      call("image_understanding", { paths: ["good.png", "empty.png"] }),
    );
    expect(result.success).toBe(false);
    expect(result.result).toEqual({ failed_stage: "validation", uploaded_files: [] });
    expect(result.error).toContain("must not be empty");
    expect(uploads(requests)).toHaveLength(0);
    plugin.close();
  });

  it("reports an unreachable platform as a validation failure", async () => {
    const root = workspace();
    writeFileSync(path.join(root, "image.png"), "image");
    const { rest, requests } = await platform(() => "drop");
    const plugin = new MediaUnderstandingPlugin(rest);
    const result = await plugin.image(
      context(root),
      call("image_understanding", { path: "image.png" }),
    );
    expect(result.result).toEqual({ failed_stage: "validation", uploaded_files: [] });
    expect(uploads(requests)).toHaveLength(0);
    plugin.close();
  });

  it("rejects oversized and too many files before uploading", async () => {
    const cases: readonly [string, Record<string, unknown>, string[], string][] = [
      [
        "an oversized file",
        { max_file_size_upload: 1 },
        ["big.png"],
        "exceeds max_file_size_upload",
      ],
      [
        "too many files",
        { once_max_file_count: 1 },
        ["image.png", "second.png"],
        "count exceeds once_max_file_count",
      ],
      ["a directory", {}, ["folder.png"], "regular, non-symbolic-link file"],
      ["an unsupported extension", {}, ["image.txt"], "Unsupported image extension"],
    ];
    for (const [name, config, files, message] of cases) {
      const root = workspace();
      writeFileSync(path.join(root, "image.png"), "image");
      writeFileSync(path.join(root, "second.png"), "image");
      writeFileSync(path.join(root, "image.txt"), "image");
      writeFileSync(path.join(root, "big.png"), Buffer.alloc(1024 * 1024 + 1, "x"));
      mkdirSync(path.join(root, "folder.png"));
      const { rest, requests } = await imagePlatform(config);
      const plugin = new MediaUnderstandingPlugin(rest);
      const result = await plugin.image(
        context(root),
        call("image_understanding", { paths: files }),
      );
      expect(result.result, name).toEqual({ failed_stage: "validation", uploaded_files: [] });
      expect(result.error, name).toContain(message);
      expect(uploads(requests), name).toHaveLength(0);
      plugin.close();
    }
  });

  it("accepts a symlink inside the workspace and rejects one escaping it", async () => {
    const root = workspace();
    const outside = workspace();
    writeFileSync(path.join(root, "image.png"), "image");
    writeFileSync(path.join(outside, "outside.png"), "image");
    symlinkSync(path.join(root, "image.png"), path.join(root, "inside.png"));
    symlinkSync(path.join(outside, "outside.png"), path.join(root, "escape.png"));
    const { rest, requests } = await imagePlatform({}, (record) =>
      record.pathname === "/api/v1/run/image-flow" ? pendingTask("task-1") : undefined,
    );
    const plugin = new MediaUnderstandingPlugin(rest);
    const escaped = await plugin.image(
      context(root),
      call("image_understanding", { path: "escape.png" }),
    );
    expect(escaped.result).toEqual({ failed_stage: "validation", uploaded_files: [] });
    expect(escaped.error).toContain("Path escapes the configured workspace");
    const inside = await plugin.image(
      context(root),
      call("image_understanding", { path: "inside.png" }),
    );
    expect(inside.result).toMatchObject({
      failed_stage: "understanding",
      uploaded_files: [{ local_path: path.join(root, "image.png") }],
    });
    expect(uploads(requests)).toHaveLength(1);
    plugin.close();
  });

  it("confines relative paths and the working directory to the workspace", async () => {
    const parent = workspace();
    const root = path.join(parent, "work");
    mkdirSync(root);
    writeFileSync(path.join(root, "image.png"), "image");
    writeFileSync(path.join(parent, "image.png"), "image");
    const sibling = workspace();
    writeFileSync(path.join(sibling, "image.png"), "image");
    const { rest, requests } = await imagePlatform();
    const plugin = new MediaUnderstandingPlugin(rest);
    const results = [
      await plugin.image(context(root), call("image_understanding", { path: "../image.png" })),
      await plugin.image(context(root), call("image_understanding", { path: "missing.png" })),
      await plugin.image(context(root), call("image_understanding", { paths: [] })),
      await plugin.image(context(root), call("image_understanding", { paths: [" "] })),
      await plugin.image(
        context(root),
        call("image_understanding", { path: "image.png", working_directory: sibling }),
      ),
      await plugin.image(
        context(root),
        call("image_understanding", { path: "image.png", working_directory: "image.png" }),
      ),
      await plugin.image(
        { sessionId: "session-1" },
        call("image_understanding", { path: "image.png" }),
      ),
      await plugin.image(
        context(root, { flowId: " " }),
        call("image_understanding", { path: "image.png" }),
      ),
    ];
    expect(results.map((item) => item.success)).toEqual(results.map(() => false));
    expect(results.map((item) => item.result)).toEqual(
      results.map(() => ({ failed_stage: "validation", uploaded_files: [] })),
    );
    expect(results.map((item) => item.error)).toEqual([
      expect.stringContaining("Path escapes the configured workspace"),
      expect.stringContaining("ENOENT"),
      expect.stringContaining("At least one path is required"),
      expect.stringContaining("At least one path is required"),
      expect.stringContaining("Working directory is outside the workspace"),
      expect.stringContaining("Working directory is outside the workspace"),
      expect.stringContaining("requires a session workspace"),
      expect.stringContaining("requires the current business flow"),
    ]);
    expect(uploads(requests)).toHaveLength(0);
    plugin.close();
  });

  it("rejects images, unlisted and server-disabled extensions before the document upload", async () => {
    const root = workspace();
    for (const name of ["image.png", "report.xyz", "report.docx"]) {
      writeFileSync(path.join(root, name), "content");
    }
    const { rest, requests } = await imagePlatform({ doc_exts: ["pdf"] });
    const plugin = new MediaUnderstandingPlugin(rest);
    const errors: (string | undefined)[] = [];
    for (const file of ["image.png", "report.xyz", "report.docx"]) {
      const result = await plugin.document(
        context(root),
        call("document_unstructured", { path: file }),
      );
      expect(result.result).toEqual({ failed_stage: "validation", uploaded_files: [] });
      errors.push(result.error);
    }
    expect(errors).toEqual([
      expect.stringContaining("Image input must use image_understanding"),
      expect.stringContaining("Document extension is not enabled: xyz"),
      expect.stringContaining("Server does not support document extension: docx"),
    ]);
    expect(uploads(requests)).toHaveLength(0);
    plugin.close();
  });

  it("keeps the receipt of the files uploaded before an upload failure", async () => {
    const root = workspace();
    writeFileSync(path.join(root, "first.png"), "image");
    writeFileSync(path.join(root, "second.png"), "image");
    const { rest } = await imagePlatform({}, (record) => {
      if (record.pathname !== UPLOAD_PATH) {
        return undefined;
      }
      return record.text.includes('filename="first.png"')
        ? undefined
        : { status: 500, body: { detail: "upload failed" } };
    });
    const plugin = new MediaUnderstandingPlugin(rest);
    const result = await plugin.image(
      context(root),
      call("image_understanding", { paths: ["first.png", "second.png"] }),
    );
    expect(result.result).toMatchObject({
      failed_stage: "upload",
      uploaded_files: [{ remote_path: "remote/first.png" }],
    });
    expect(result.error).toContain("upload failed");
    plugin.close();
  });

  it("adds the coordinate prompt and disables compression for screenshots", async () => {
    const root = workspace();
    writeFileSync(path.join(root, "screen.png"), "screen");
    const { rest, requests } = await imagePlatform({}, (record) => {
      if (record.pathname === "/api/v1/run/image-flow") {
        return pendingTask("task-1");
      }
      return record.pathname === "/api/v1/run/tasks/task-1"
        ? successfulTask("button at 10,20")
        : undefined;
    });
    const plugin = new MediaUnderstandingPlugin(rest, { imagePollOptions: { pollIntervalMs: 5 } });
    const text = await plugin.understandScreenshot(context(root), {
      path: "screen.png",
      input: "Where is the button?",
      screenshot_width_px: 100,
      screenshot_height_px: 80,
      display_id: "d1",
      display_index: 2,
      display_origin_x: 10,
      display_scale_factor: 2,
    });
    expect(text).toBe("button at 10,20");
    const body = json(submissions(requests)[0]);
    expect(body["input_value"]).toContain("截图坐标上下文");
    expect(body["input_value"]).toContain("100 x 80");
    expect(body["input_value"]).toContain("display_id=d1");
    expect(body["tweaks"]).toMatchObject({
      "TextOutput-fXIUJ": { output_format: "text" },
      "Prompt-d2zsV": { template: expect.stringContaining("截图理解助手") },
      "Prompt-GRXIq": { template: expect.stringContaining("{question}") },
      image_compression_strategy: "passthrough",
    });
    plugin.close();
  });

  it("sends the selected model only when the catalog marks it multimodal", async () => {
    const root = workspace();
    writeFileSync(path.join(root, "image.png"), "image");
    const { rest, requests } = await imagePlatform({}, (record, index) => {
      if (record.pathname === MODELS_PATH) {
        return { body: CATALOG };
      }
      if (record.pathname === "/api/v1/run/image-flow") {
        return pendingTask(`task-${index}`);
      }
      return record.pathname.startsWith("/api/v1/run/tasks/") ? successfulTask("text") : undefined;
    });
    const plugin = new MediaUnderstandingPlugin(rest, { imagePollOptions: { pollIntervalMs: 5 } });
    const asks: ToolExecutionContext[] = [
      context(root, { chatRequest: ChatRequest.fromWire({ model: "vision-model" }) }),
      context(root, { capabilities: { model: "vision-model" } }),
      context(root, { capabilities: { model: "text-model" } }),
      context(root, { capabilities: { model: "unknown-model" } }),
      context(root),
    ];
    for (const ask of asks) {
      const result = await plugin.image(ask, call("image_understanding", { path: "image.png" }));
      expect(result.success).toBe(true);
    }
    expect(submissions(requests).map((record) => json(record)["model"])).toEqual([
      "vision-model",
      "vision-model",
      undefined,
      undefined,
      undefined,
    ]);
    expect(requests.filter((record) => record.pathname === MODELS_PATH)).toHaveLength(1);
    plugin.close();
  });

  it("asks the catalog again after it was unavailable and then caches it", async () => {
    const root = workspace();
    writeFileSync(path.join(root, "image.png"), "image");
    let catalogs = 0;
    const { rest, requests } = await imagePlatform({}, (record, index) => {
      if (record.pathname === MODELS_PATH) {
        catalogs += 1;
        return catalogs === 1 ? { status: 500, body: { detail: "down" } } : { body: CATALOG };
      }
      if (record.pathname === "/api/v1/run/image-flow") {
        return pendingTask(`task-${index}`);
      }
      return record.pathname.startsWith("/api/v1/run/tasks/") ? successfulTask("text") : undefined;
    });
    const plugin = new MediaUnderstandingPlugin(rest, { imagePollOptions: { pollIntervalMs: 5 } });
    const ask = context(root, { capabilities: { model: "vision-model" } });
    const args = call("image_understanding", { path: "image.png" });
    expect((await plugin.image(ask, args)).success).toBe(true);
    expect((await plugin.image(ask, args)).success).toBe(true);
    expect((await plugin.image(ask, args)).success).toBe(true);
    expect(submissions(requests).map((record) => json(record)["model"])).toEqual([
      undefined,
      "vision-model",
      "vision-model",
    ]);
    expect(catalogs).toBe(2);
    plugin.close();
  });

  it("resubmits once without the model when the server rejects it", async () => {
    const root = workspace();
    writeFileSync(path.join(root, "image.png"), "image");
    const rejected = (code: string | undefined): Reply => ({
      status: 403,
      body: { detail: "model refused" },
      headers: code ? { "x-taiyiflow-error-code": code } : {},
    });
    const failedTask = (code: string): Reply => ({
      body: { task_id: "ignored", status: "failed", error: { code, message: "not in scope" } },
    });
    const cases: {
      name: string;
      submit: (count: number) => Reply;
      task: (id: string) => Reply | undefined;
      outcome: "fallback" | "failure";
      error?: string;
      submissions: number;
    }[] = [];
    for (const code of [
      "model_key_not_allowed",
      "model_not_found",
      "provider_unavailable",
      "api_key_invalid",
      "api_key_decrypt_failed",
    ]) {
      cases.push(
        {
          name: `at submission (${code})`,
          submit: (count) => (count === 0 ? rejected(code) : pendingTask("task-1")),
          task: () => successfulTask("fallback text"),
          outcome: "fallback",
          submissions: 2,
        },
        {
          name: `after the task fails (${code})`,
          submit: (count) => pendingTask(`task-${count}`),
          task: (id) => (id === "task-0" ? failedTask(code) : successfulTask("fallback text")),
          outcome: "fallback",
          submissions: 2,
        },
      );
    }
    cases.push(
      {
        name: "the fallback is rejected too",
        submit: () => rejected("model_key_not_allowed"),
        task: (): Reply | undefined => undefined,
        outcome: "failure",
        error: "REST error 403",
        submissions: 2,
      },
      {
        name: "a refusal without a model code",
        submit: () => rejected(undefined),
        task: (): Reply | undefined => undefined,
        outcome: "failure",
        error: "REST error 403",
        submissions: 1,
      },
      {
        name: "a server error",
        submit: () => ({ status: 500, body: { detail: "boom" } }),
        task: (): Reply | undefined => undefined,
        outcome: "failure",
        error: "REST error 500",
        submissions: 1,
      },
      {
        name: "a task failure with another code",
        submit: (count) => pendingTask(`task-${count}`),
        task: () => failedTask("provider_timeout"),
        outcome: "failure",
        error: "not in scope (provider_timeout)",
        submissions: 1,
      },
      {
        name: "the resubmitted task fails again",
        submit: (count) => pendingTask(`task-${count}`),
        task: () => failedTask("model_key_not_allowed"),
        outcome: "failure",
        error: "model_key_not_allowed",
        submissions: 2,
      },
    );
    for (const scenario of cases) {
      const { rest, requests } = await imagePlatform({}, (record) => {
        if (record.pathname === MODELS_PATH) {
          return { body: CATALOG };
        }
        if (record.pathname === "/api/v1/run/image-flow") {
          return scenario.submit(submissions(requests).length - 1);
        }
        return record.pathname.startsWith("/api/v1/run/tasks/")
          ? scenario.task(record.pathname.slice("/api/v1/run/tasks/".length))
          : undefined;
      });
      const plugin = new MediaUnderstandingPlugin(rest, {
        imagePollOptions: { pollIntervalMs: 5 },
      });
      const result = await plugin.image(
        context(root, { capabilities: { model: "vision-model" } }),
        call("image_understanding", { path: "image.png" }),
      );
      const bodies = submissions(requests).map(json);
      expect(bodies, scenario.name).toHaveLength(scenario.submissions);
      expect(bodies[0], scenario.name).toHaveProperty("model", "vision-model");
      expect(
        bodies.slice(1).every((body) => !("model" in body)),
        scenario.name,
      ).toBe(true);
      expect(uploads(requests), scenario.name).toHaveLength(1);
      if (scenario.outcome === "fallback") {
        expect(result.success, scenario.name).toBe(true);
        expect(result.result, scenario.name).toMatchObject({ text: "fallback text" });
      } else {
        expect(result.success, scenario.name).toBe(false);
        expect(result.error, scenario.name).toContain(scenario.error ?? "");
        expect(result.result, scenario.name).toMatchObject({ failed_stage: "understanding" });
      }
      plugin.close();
    }
  });

  it("cancels the platform task when the wait times out and reports the task id", async () => {
    const root = workspace();
    writeFileSync(path.join(root, "image.png"), "image");
    const { rest, requests } = await imagePlatform({}, (record) => {
      if (record.pathname === "/api/v1/run/image-flow") {
        return pendingTask("slow-task");
      }
      if (record.pathname === "/api/v1/run/tasks/slow-task/cancel") {
        return { status: 202, body: { task_id: "slow-task", status: "cancelled" } };
      }
      return record.pathname === "/api/v1/run/tasks/slow-task"
        ? { body: { task_id: "slow-task", status: "running" } }
        : undefined;
    });
    const plugin = new MediaUnderstandingPlugin(rest, {
      imagePollOptions: { pollIntervalMs: 5, overallTimeoutMs: 40 },
    });
    const result = await plugin.image(
      context(root),
      call("image_understanding", { path: "image.png" }),
    );
    expect(result.success).toBe(false);
    expect(result.result).toMatchObject({
      failed_stage: "understanding",
      task_id: "slow-task",
      cancellation_requested: true,
    });
    expect(requests.filter((record) => record.pathname === "/api/v1/run/image-flow")).toHaveLength(
      1,
    );
    plugin.close();
  });

  it("stops waiting when the run is cancelled and cancels the platform task", async () => {
    const root = workspace();
    writeFileSync(path.join(root, "image.png"), "image");
    const { rest, requests } = await imagePlatform({}, (record) => {
      if (record.pathname === "/api/v1/run/image-flow") {
        return pendingTask("slow-task");
      }
      return record.pathname === "/api/v1/run/tasks/slow-task/cancel"
        ? { status: 202, body: { task_id: "slow-task", status: "cancelled" } }
        : record.pathname === "/api/v1/run/tasks/slow-task"
          ? { body: { task_id: "slow-task", status: "running" } }
          : undefined;
    });
    const plugin = new MediaUnderstandingPlugin(rest, { imagePollOptions: { pollIntervalMs: 5 } });
    const controller = new AbortController();
    const waiting = plugin.image(
      context(root, { signal: controller.signal }),
      call("image_understanding", { path: "image.png" }),
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 30));
    controller.abort();
    const result = await waiting;
    expect(result.success).toBe(false);
    expect(result.result).toMatchObject({
      failed_stage: "understanding",
      uploaded_files: [{ remote_path: "remote/image.png" }],
    });
    expect(
      requests.filter((record) => record.pathname === "/api/v1/run/tasks/slow-task/cancel"),
    ).toHaveLength(1);
    const settled = requests.length;
    await new Promise<void>((resolve) => setTimeout(resolve, 30));
    expect(requests.length, "no polling after the cancel").toBe(settled);
    plugin.close();
  });

  it("registers four tools with an execution budget that covers their waits", async () => {
    const { rest } = await platform(() => undefined);
    const manager = new PluginManager();
    MediaUnderstandingPlugin.register(manager, rest, {
      synchronousTimeoutMs: 1_000,
      imagePollOptions: { overallTimeoutMs: 60_000 },
      audioVideoPollOptions: { overallTimeoutMs: 120_000 },
    });
    expect(manager.definitions.map((definition) => definition.name)).toEqual([
      "document_unstructured",
      "image_understanding",
      "audio_understanding",
      "video_understanding",
    ]);
    expect(manager.definitions.map((definition) => definition.requiredFeature)).toEqual([
      "document_understanding",
      "image_understanding",
      "audio_understanding",
      "video_understanding",
    ]);
    expect(manager.getDefinition("document_unstructured")?.toJSON()).toMatchObject({
      name: "document_unstructured",
      input_schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          path: { type: "string" },
          paths: { type: "array", items: { type: "string" } },
          input: { type: "string" },
          input_type: { type: "string" },
          working_directory: { type: "string" },
          output_type: { type: "string" },
        },
      },
    });
    expect(
      ["image_understanding", "audio_understanding"].map((name) => ({
        image: manager.getDefinition(name)?.requiredFeature,
      })),
    ).toEqual([{ image: "image_understanding" }, { image: "audio_understanding" }]);
    expect(manager.maxToolExecutionTimeMs()).toBe(120_000);
    await manager.close();
  });
});

describe("TaiyiAgent media tools", () => {
  const options = { baseUrl: "https://example.invalid", apiKey: "k" } as const;

  function agent(init: Partial<AgentOptions> = {}): TaiyiAgent {
    const instance = new TaiyiAgent({ ...options, ...init });
    agents.push(instance);
    return instance;
  }

  it("follows the builtin switch unless the media tools are switched separately", () => {
    const registered = (instance: TaiyiAgent): string[] =>
      ["image_understanding", "shell_exec"]
        .filter((name) => instance.plugins.getDefinition(name) !== undefined)
        .sort();
    expect(registered(agent())).toEqual(["image_understanding", "shell_exec"]);
    expect(registered(agent({ enableMediaTools: false }))).toEqual(["shell_exec"]);
    expect(registered(agent({ enableBuiltinTools: false, enableMediaTools: true }))).toEqual([
      "image_understanding",
    ]);
    expect(registered(agent({ enableBuiltinTools: false }))).toEqual([]);
  });
});
