import { afterEach, describe, expect, it } from "vitest";
import {
  ChatRequest,
  ProtocolError,
  RestClient,
  SseFrameParser,
  SseStreamClient,
  StreamProtocolResolver,
  parseSseEvent,
} from "../../src/index.js";
import { readText, startServer, type TestServer } from "../support/server.js";

const servers: TestServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function sseServer(
  payload: Buffer | Uint8Array[],
  chunked = false,
): Promise<{ rest: RestClient }> {
  const chunks = Array.isArray(payload) ? payload : [payload];
  const server = await startServer(async (request, response) => {
    await readText(request);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const chunk of chunks) {
      response.write(chunk);
      if (chunked) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }
    response.end();
  });
  servers.push(server);
  return { rest: new RestClient(server.url, { apiKey: "secret" }) };
}

async function events(rest: RestClient, flowId = "flow"): Promise<string[]> {
  const collected: string[] = [];
  for await (const event of new SseStreamClient(rest, flowId).stream(
    ChatRequest.fromWire({ input_value: "hi" }),
  )) {
    collected.push(event.messageText ?? `<${event.event}>`);
  }
  return collected;
}

describe("SSE frame parsing", () => {
  it.each([
    ["message", '{"chunk": "hello"}'],
    [null, '{"event": "message", "data": {"chunk": "hello"}}'],
    ["close", "{}"],
    ["heartbeat", '{"message": "keep-alive"}'],
    ["message", '{"chunk": "中文与 emoji 🚀"}'],
  ])("parses the frame (%j, %j)", (eventType, data) => {
    const event = parseSseEvent(eventType, data);
    expect(event.event).toBe(eventType ?? "message");
  });

  it.each([
    "",
    "not json",
    '{"event": "message"',
    "[1, 2, 3]",
    '"just a string"',
    "null",
    '{"data": {"chunk": "x"}}',
    '{"event": 42, "data": {}}',
    '\ufeff{"event": "message", "data": {}}',
  ])("rejects the payload %j without an explicit event type", (data) => {
    expect(() => parseSseEvent(null, data)).toThrow(ProtocolError);
  });

  it("parses an oversized frame without a size limit", () => {
    const chunk = "x".repeat(1024 * 1024);
    expect(parseSseEvent("message", JSON.stringify({ chunk })).messageText).toBe(chunk);
  });

  it("joins multi-line data and flushes a trailing frame", () => {
    const parser = new SseFrameParser();
    expect(parser.push('event: message\ndata: {"chunk":\n')).toEqual([]);
    expect(parser.push('data: "hello"}\n\n')).toEqual([
      { event: "message", data: '{"chunk":\n"hello"}' },
    ]);
    expect(parser.push("data: {}", true)).toEqual([{ event: null, data: "{}" }]);
  });

  it("holds a trailing CR until the next chunk decides between CR and CRLF", () => {
    const parser = new SseFrameParser();
    const frame = 'data: {"event":"message"}\n\n';
    expect(parser.push("data: {}\r")).toEqual([]);
    expect(parser.push(`\n\n${frame}`)).toEqual([
      { event: null, data: "{}" },
      { event: null, data: '{"event":"message"}' },
    ]);
  });
});

describe("SseStreamClient", () => {
  it.each(["\n", "\r\n", "\r"])("accepts the line ending %j", async (newline) => {
    const { rest } = await sseServer(
      Buffer.from(`event: message${newline}data: {"chunk": "hello"}${newline}${newline}`),
    );
    expect(await events(rest)).toEqual(["hello"]);
  });

  it("parses comments, empty frames, multi-line data and a frame without a final blank line", async () => {
    const { rest } = await sseServer(
      Buffer.from(
        ': keepalive comment\n\n\n\ndata: {"event":"message","data":{"chunk":"a"}}\n\n: c\nevent: close\ndata: {}',
      ),
    );
    expect(await events(rest)).toEqual(["a", "<close>"]);
  });

  it("sends backend wire fields and the session header back to the caller", async () => {
    let body = "";
    const server = await startServer(async (request, response) => {
      body = await readText(request);
      response.writeHead(200, {
        "Content-Type": "text/event-stream",
        "X-TaiyiFlow-Session-id": "server-session",
      });
      response.end('data: {"event":"close","data":{}}\n\n');
    });
    servers.push(server);
    const rest = new RestClient(server.url, { apiKey: "secret" });
    const seen: string[] = [];

    for await (const _event of new SseStreamClient(rest, "flow/a").stream(
      ChatRequest.fromWire({ input_value: "hello", files: ["file.txt"] }),
      { onSessionId: (value) => seen.push(value) },
    )) {
      void _event;
    }

    expect(body).toBe('{"input_value":"hello","files":["file.txt"]}');
    expect(seen).toEqual(["server-session"]);
  });

  it("reassembles a large frame split across chunks", async () => {
    const chunk = "y".repeat(2 * 1024 * 1024);
    const frame = Buffer.from(`event: message\ndata: ${JSON.stringify({ chunk })}\n\n`);
    const pieces: Uint8Array[] = [];
    for (let offset = 0; offset < frame.length; offset += 8192) {
      pieces.push(frame.subarray(offset, offset + 8192));
    }
    const { rest } = await sseServer(pieces, true);
    expect((await events(rest))[0]).toBe(chunk);
  });

  it("rejects a leading BOM instead of silently stripping it", async () => {
    const { rest } = await sseServer(
      Buffer.from('\xef\xbb\xbfevent: message\ndata: {"chunk": "hi"}\n\n'),
    );
    await expect(events(rest)).rejects.toThrow(ProtocolError);
  });

  it("replaces invalid UTF-8 inside a value but fails when it breaks the JSON structure", async () => {
    const tolerant = await sseServer(
      Buffer.from('event: message\ndata: {"chunk": "\xff\xfe"}\n\n', "latin1"),
    );
    expect(await events(tolerant.rest)).toEqual(["\ufffd\ufffd"]);

    const broken = await sseServer(Buffer.from('event: message\ndata: {"chunk": "abc\n\n'));
    await expect(events(broken.rest)).rejects.toThrow(ProtocolError);
  });

  it("keeps an empty event name as an explicit type", async () => {
    const { rest } = await sseServer(Buffer.from('event:\ndata: {"chunk": "raw"}\n\n'));
    const collected = [];
    for await (const event of new SseStreamClient(rest, "flow").stream(
      ChatRequest.fromWire({ input_value: "hi" }),
    )) {
      collected.push(event);
    }
    expect(collected).toHaveLength(1);
    expect(collected[0]!.event).toBe("");
    expect(collected[0]!.data).toEqual({ chunk: "raw" });
  });

  it("maps an error response to ApiError and releases a cancelled stream", async () => {
    const refused = await startServer((_request, response) => {
      response.writeHead(403, { "Content-Type": "application/json" }).end('{"detail":"denied"}');
    });
    servers.push(refused);
    const rest = new RestClient(refused.url, { apiKey: "secret" });
    await expect(events(rest)).rejects.toMatchObject({ status: 403, detailCode: "denied" });

    let closed = false;
    const endless = await startServer((request, response) => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write('data: {"event":"message","data":{"chunk":"first"}}\n\n');
      request.on("close", () => {
        closed = true;
      });
    });
    servers.push(endless);
    const controller = new AbortController();
    const stream = new SseStreamClient(
      new RestClient(endless.url, { apiKey: "secret" }),
      "flow",
    ).stream(ChatRequest.fromWire({ input_value: "hi" }), { signal: controller.signal });
    const first = await stream.next();
    expect(first.value?.messageText).toBe("first");
    controller.abort();
    const result = await stream.next();
    expect(result.done).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(closed).toBe(true);
  });
});

describe("StreamProtocolResolver", () => {
  it("caches the resolved protocol and re-reads it on refresh", async () => {
    let calls = 0;
    const server = await startServer((_request, response) => {
      calls += 1;
      response.end(JSON.stringify({ stream_protocol: calls === 1 ? "sse" : "websocket" }));
    });
    servers.push(server);
    const resolver = new StreamProtocolResolver(new RestClient(server.url, { apiKey: "secret" }));

    expect(await resolver.resolve()).toBe("sse");
    expect(await resolver.resolve()).toBe("sse");
    expect(calls).toBe(1);
    expect(resolver.automatic).toBe(true);
    expect(await resolver.refresh()).toBe("websocket");
    expect(calls).toBe(2);
  });

  it("never reads the config for an explicit protocol", async () => {
    let calls = 0;
    const server = await startServer((_request, response) => {
      calls += 1;
      response.end("{}");
    });
    servers.push(server);
    const resolver = new StreamProtocolResolver(
      new RestClient(server.url, { apiKey: "secret" }),
      "sse",
    );
    expect(await resolver.resolve()).toBe("sse");
    expect(await resolver.refresh()).toBe("sse");
    expect(calls).toBe(0);
  });

  it("falls back to WebSocket on an unknown value or an unreadable config", async () => {
    const warnings: unknown[] = [];
    const logger = {
      debug() {},
      info() {},
      error() {},
      warn(_message: string, context?: unknown) {
        warnings.push(context);
      },
    };
    let reply: string = '{"stream_protocol": "carrier-pigeon"}';
    const server = await startServer((_request, response) => response.end(reply));
    servers.push(server);
    const rest = new RestClient(server.url, { apiKey: "secret" });
    expect(await new StreamProtocolResolver(rest, "auto", logger).resolve()).toBe("websocket");

    reply = "not json";
    await rest.get("/api/v1/config").catch(() => undefined);
    const failing = new StreamProtocolResolver(rest, "auto", logger);
    await expect(failing.resolve()).resolves.toBe("websocket");
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatchObject({ protocol: "carrier-pigeon" });
    expect(JSON.stringify(warnings[1])).toContain("401");
  });
});
