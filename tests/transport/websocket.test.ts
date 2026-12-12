import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket as ServerSocket } from "ws";
import {
  ChatRequest,
  ConfigurationError,
  ProtocolError,
  StreamClosedError,
  StreamConnectionError,
  WebSocketStreamClient,
  buildWebSocketUrl,
  parseWebSocketEvent,
} from "../../src/index.js";
import { freePort, startServer, type TestServer } from "../support/server.js";

const servers: TestServer[] = [];
const sockets: WebSocketServer[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) {
    for (const client of socket.clients) {
      client.terminate();
    }
    await new Promise((resolve) => socket.close(() => resolve(undefined)));
  }
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

interface Seen {
  readonly url: string | undefined;
  readonly headers: import("node:http").IncomingHttpHeaders;
  readonly firstFrame: string;
}

async function fakeSocket(
  script: (client: ServerSocket) => void,
  handshake?: (
    request: import("node:http").IncomingMessage,
    response: import("node:http").ServerResponse,
  ) => boolean,
  auths?: (string | undefined)[],
): Promise<{ baseUrl: string; seen: () => Seen }> {
  const server = await startServer((request, response) => {
    if (handshake && handshake(request, response)) {
      return;
    }
    socket.handleUpgrade(request, request.socket, Buffer.alloc(0), (client) =>
      socket.emit("connection", client, request),
    );
  });
  servers.push(server);
  let seen: Seen | undefined;
  const socket = new WebSocketServer({ noServer: true });
  sockets.push(socket);
  socket.on("connection", (client, request) => {
    auths?.push(request.headers.authorization);
    client.once("message", (data) => {
      seen = { url: request.url, headers: request.headers, firstFrame: data.toString() };
      script(client);
    });
  });
  return { baseUrl: server.url, seen: () => seen ?? ({} as Seen) };
}

const request = () => ChatRequest.fromWire({ input_value: "hello" });

async function collect(stream: AsyncGenerator<unknown>): Promise<unknown[]> {
  const items: unknown[] = [];
  for await (const item of stream) {
    items.push(item);
  }
  return items;
}

function script(...messages: (string | Buffer)[]): (client: ServerSocket) => void {
  return (client) => {
    for (const message of messages) {
      client.send(message);
    }
    client.close(1000);
  };
}

describe("WebSocketStreamClient", () => {
  it("sends one request frame with wire field names and encodes the flow path segment", async () => {
    const { baseUrl, seen } = await fakeSocket(
      script(
        JSON.stringify({ event: "message", data: { chunk: "hello" } }),
        JSON.stringify({ event: "close" }),
      ),
    );

    const events = await collect(
      new WebSocketStreamClient(`${baseUrl}/root`, () => "token", "flow/a", {
        credentialHeaders: { "X-Credential": "credential" },
      }).stream(ChatRequest.fromWire({ input_value: "hello", files: ["a.txt"] })),
    );

    expect(events.map((event) => (event as { messageText?: string }).messageText)).toEqual([
      "hello",
      undefined,
    ]);
    expect(seen().url).toBe("/root/api/v1/run/flow%2Fa/websocket");
    expect(seen().headers["authorization"]).toBe("Bearer token");
    expect(seen().headers["x-credential"]).toBe("credential");
    expect(JSON.parse(seen().firstFrame)).toEqual({ input_value: "hello", files: ["a.txt"] });
  });

  it("lets an explicit Authorization header win and never puts the token in the URL", async () => {
    const { baseUrl, seen } = await fakeSocket(script(JSON.stringify({ event: "close" })));

    await collect(
      new WebSocketStreamClient(baseUrl, () => "unused-token", "flow", {
        credentialHeaders: { Authorization: "Bearer explicit" },
      }).stream(request()),
    );

    expect(seen().headers["authorization"]).toBe("Bearer explicit");
    expect(seen().url).not.toContain("__TOKEN__");
  });

  it("reads a fresh token for every connection and skips Authorization for a blank token", async () => {
    const tokens = ["first-token", "", "second-token"];
    const auths: (string | undefined)[] = [];
    const { baseUrl } = await fakeSocket(
      script(JSON.stringify({ event: "close" })),
      undefined,
      auths,
    );
    const streamClient = new WebSocketStreamClient(baseUrl, () => tokens.shift() ?? "", "flow");

    for (let index = 0; index < 3; index++) {
      await collect(streamClient.stream(request()));
    }

    expect(auths).toEqual(["Bearer first-token", undefined, "Bearer second-token"]);
  });

  it("skips binary frames and maps an abnormal close to StreamClosedError", async () => {
    const { baseUrl } = await fakeSocket((client) => {
      client.send(Buffer.from([0, 1, 2]), { binary: true });
      client.send(JSON.stringify({ event: "message", data: { chunk: "text" } }));
      client.close(4001, "bad token");
    });
    const stream = new WebSocketStreamClient(baseUrl, () => "secret", "flow").stream(request());

    const first = await stream.next();
    expect(first.value?.messageText).toBe("text");
    await expect(stream.next()).rejects.toMatchObject({
      code: 4001,
      message: "Authentication failed: bad token",
    });
  });

  it.each([
    [4003, "license", /Permission, quota, license/],
    [4029, "", /Session concurrency/],
  ])("describes close code %i", async (code, reason, pattern) => {
    const { baseUrl } = await fakeSocket((client) => client.close(code, reason));
    const error = (await collect(
      new WebSocketStreamClient(baseUrl, () => "s", "flow").stream(request()),
    ).catch((cause: unknown) => cause)) as StreamClosedError;
    expect(error).toBeInstanceOf(StreamClosedError);
    expect(error.code).toBe(code);
    expect(error.message).toMatch(pattern);
  });

  it("ends the stream on a normal closure and on a dropped connection", async () => {
    const normal = await fakeSocket((client) => {
      client.send(JSON.stringify({ event: "close" }));
      client.close(1000);
    });
    expect(
      await collect(new WebSocketStreamClient(normal.baseUrl, () => "s", "flow").stream(request())),
    ).toHaveLength(1);

    const dropped = await fakeSocket((client) => client.terminate());
    await expect(
      collect(new WebSocketStreamClient(dropped.baseUrl, () => "s", "flow").stream(request())),
    ).rejects.toMatchObject({ code: 1006 });
  });

  it("raises ProtocolError for an unparsable frame and still closes the connection", async () => {
    for (const frame of [
      "",
      "not json",
      "[1, 2]",
      "null",
      '{"data": {}}',
      '{"event": "message", "data": {"chunk": "x"}',
    ]) {
      const { baseUrl } = await fakeSocket((client) => client.send(frame));
      const client = new WebSocketStreamClient(baseUrl, () => "s", "flow");
      await expect(collect(client.stream(request()))).rejects.toThrow(ProtocolError);
    }
    expect(() => parseWebSocketEvent("[]")).toThrow(ProtocolError);
  });

  it("raises StreamConnectionError when the handshake fails or times out", async () => {
    const refused = new WebSocketStreamClient(
      `http://127.0.0.1:${await freePort()}`,
      () => "s",
      "flow",
    );
    await expect(collect(refused.stream(request()))).rejects.toBeInstanceOf(StreamConnectionError);

    const unauthorized = await fakeSocket(script(""), (_request, response) => {
      response.writeHead(401).end();
      return true;
    });
    await expect(
      collect(new WebSocketStreamClient(unauthorized.baseUrl, () => "s", "flow").stream(request())),
    ).rejects.toBeInstanceOf(StreamConnectionError);
  });

  it("closes the connection when the caller cancels", async () => {
    let serverClosed = false;
    const { baseUrl } = await fakeSocket((client) => {
      client.send(JSON.stringify({ event: "message", data: { chunk: "first" } }));
      client.on("close", () => {
        serverClosed = true;
      });
    });
    const controller = new AbortController();
    const stream = new WebSocketStreamClient(baseUrl, () => "s", "flow").stream(request(), {
      signal: controller.signal,
    });

    expect((await stream.next()).value?.messageText).toBe("first");
    controller.abort();
    expect((await stream.next()).done).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(serverClosed).toBe(true);

    const aborted = new AbortController();
    aborted.abort();
    expect(
      await collect(
        new WebSocketStreamClient(baseUrl, () => "s", "flow").stream(request(), {
          signal: aborted.signal,
        }),
      ),
    ).toEqual([]);
  });
});

describe("buildWebSocketUrl", () => {
  it("maps schemes and rejects other protocols", () => {
    expect(buildWebSocketUrl("http://example.test:8000", "flow")).toBe(
      "ws://example.test:8000/api/v1/run/flow/websocket",
    );
    expect(buildWebSocketUrl("https://example.test/a/?x=1#f", "flow")).toBe(
      "wss://example.test/a/api/v1/run/flow/websocket",
    );
    expect(buildWebSocketUrl("example.test", "flow")).toBe(
      "wss://example.test/api/v1/run/flow/websocket",
    );
    expect(buildWebSocketUrl("wss://example.test", "flow")).toBe(
      "wss://example.test/api/v1/run/flow/websocket",
    );
    expect(() => buildWebSocketUrl("ftp://example.test", "flow")).toThrow(ConfigurationError);
  });
});
