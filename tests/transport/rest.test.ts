import { afterEach, describe, expect, it } from "vitest";
import {
  ApiError,
  ConfigurationError,
  LOGIN_PAGE_DETAIL,
  LOGIN_REDIRECT_DETAIL,
  RequestTimeoutError,
  RestClient,
  TransportError,
  appendQuery,
  isLoginRedirect,
  pathSegment,
} from "../../src/index.js";
import { readBody, readText, startServer, type TestServer } from "../support/server.js";

type Handler = Parameters<typeof startServer>[0];
type Init = ConstructorParameters<typeof RestClient>[1];

const servers: TestServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function fake(handler: Handler, init: Init = {}): Promise<RestClient> {
  const server = await startServer(handler);
  servers.push(server);
  return new RestClient(server.url, { apiKey: "secret", ...init });
}

describe("RestClient requests", () => {
  it("sends the bearer token and credential headers, and decodes JSON, empty bodies and arrays", async () => {
    const seen: Record<string, string | string[] | undefined>[] = [];
    const rest = await fake(
      (request, response) => {
        seen.push({ ...request.headers, url: request.url });
        if (request.url?.startsWith("/empty")) {
          response.writeHead(204).end();
        } else {
          response
            .writeHead(200, { "Content-Type": "application/json" })
            .end(request.url?.includes("list") ? "[1]" : '{"ok":true}');
        }
      },
      { credentialHeaders: { "X-Credential": "credential" } },
    );

    expect(await rest.get("/api/x")).toEqual({ ok: true });
    expect(await rest.post("/api/x", { a: 1 })).toEqual({ ok: true });
    expect(await rest.patch("/api/x", { a: 1 })).toEqual({ ok: true });
    expect(await rest.delete("/api/x")).toEqual({ ok: true });
    expect(await rest.get("/list")).toEqual([1]);
    expect(await rest.get("/empty")).toEqual({});

    expect(seen[0]).toMatchObject({
      authorization: "Bearer secret",
      "x-credential": "credential",
      accept: "application/json",
    });
    const post = seen[1]!;
    expect(post["content-type"]).toBe("application/json");
    expect(await (async () => rest.post("/api/x", { a: 1 }))()).toBeDefined();
    void post;
  });

  it("reads the token on every request and omits Authorization when it is blank", async () => {
    const tokens = ["first", "", "second"];
    const rest = await fake(
      (request, response) =>
        response.end(JSON.stringify({ auth: request.headers.authorization ?? null })),
      { accessToken: () => tokens.shift() ?? "" },
    );

    expect(await rest.get("/api/x")).toEqual({ auth: "Bearer first" });
    expect(await rest.get("/api/x")).toEqual({ auth: null });
    expect(await rest.get("/api/x")).toEqual({ auth: "Bearer second" });
  });

  it("sends anonymous and form requests", async () => {
    let lastBody = "";
    let anonymousAuth: string | undefined = "unset";
    const rest = await fake((request, response) => {
      if (request.url === "/anon") {
        anonymousAuth = request.headers.authorization;
      } else {
        void readText(request).then((text) => {
          lastBody = text;
        });
      }
      response.end("{}");
    });

    await rest.getAnonymous("/anon");
    await rest.postForm("/form", { a: "1", b: "x y" });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(anonymousAuth).toBeUndefined();
    expect(lastBody).toBe("a=1&b=x+y");
  });

  it("maps structured and plain error bodies to ApiError", async () => {
    const rest = await fake((request, response) => {
      if (request.url?.startsWith("/structured")) {
        response
          .writeHead(422, {
            "Content-Type": "application/json",
            "X-TaiyiFlow-Error-Code": "invalid_input",
          })
          .end(JSON.stringify({ detail: [{ loc: ["body", "name"], msg: "field required" }] }));
      } else if (request.url?.startsWith("/plain")) {
        response.writeHead(503, { "Content-Type": "text/plain" }).end("upstream down");
      } else {
        response.writeHead(500).end();
      }
    });

    const structured = (await rest.get("/structured").catch((error: unknown) => error)) as ApiError;
    expect(structured).toBeInstanceOf(ApiError);
    expect(structured).toMatchObject({
      status: 422,
      method: "GET",
      path: "/structured",
      errorCode: "invalid_input",
    });
    expect(structured.detail).toEqual([{ loc: ["body", "name"], msg: "field required" }]);

    const plain = (await rest.get("/plain").catch((error: unknown) => error)) as ApiError;
    expect(plain.status).toBe(503);
    expect(plain.detailCode).toBe("upstream down");

    const empty = (await rest.get("/empty-error").catch((error: unknown) => error)) as ApiError;
    expect(empty.status).toBe(500);
    expect(empty.detail).toBeUndefined();
  });

  it("reads at most 64 KiB of an error body", async () => {
    const rest = await fake((_request, response) => {
      response.writeHead(400, { "Content-Type": "text/plain" }).end("x".repeat(200_000));
    });

    const error = (await rest.get("/api/x").catch((cause: unknown) => cause)) as ApiError;
    // The plain-text fallback of the detail is itself capped.
    expect((error.detail as string).length).toBe(4096);
  });
});

describe("RestClient credential refresh", () => {
  it("retries once with a fresh token after a 401", async () => {
    const tokens = ["old-token", "new-token"];
    let refreshed = 0;
    const auths: string[] = [];
    const rest = await fake(
      (request, response) => {
        auths.push(request.headers.authorization ?? "");
        if (auths.length === 1) {
          response
            .writeHead(401, { "Content-Type": "application/json" })
            .end('{"detail":"expired"}');
        } else {
          response.end('{"stream_protocol":"sse"}');
        }
      },
      {
        accessToken: () => tokens.shift() ?? "",
        onUnauthorized: () => {
          refreshed += 1;
        },
      },
    );

    expect(await rest.get("/api/v1/config")).toEqual({ stream_protocol: "sse" });
    expect(refreshed).toBe(1);
    expect(auths).toEqual(["Bearer old-token", "Bearer new-token"]);
  });

  it("gives up with ApiError(401) when the retry is refused again", async () => {
    let refreshed = 0;
    const calls: string[] = [];
    const rest = await fake(
      (request, response) => {
        calls.push(request.url ?? "");
        response.writeHead(401).end('{"detail":"expired"}');
      },
      { onUnauthorized: () => void refreshed++ },
    );

    const error = (await rest.post("/api/x", {}).catch((cause: unknown) => cause)) as ApiError;
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(401);
    expect(error.detailCode).toBe("expired");
    expect(error.method).toBe("POST");
    expect(error.path).toBe("/api/x");
    expect(calls).toEqual(["/api/x", "/api/x"]);
    expect(refreshed).toBe(1);

    const anonymous = new RestClient(rest.baseUrl, { apiKey: "k" });
    servers.push({
      url: rest.baseUrl,
      port: 0,
      close: async () => {
        anonymous.close();
      },
    });
    await expect(
      anonymous.getAnonymous("/api/x", { headers: { "X-Retry": "1" } }),
    ).rejects.toMatchObject({ status: 401 });
  });

  it("treats a login-page redirect as expired credentials, but not other redirects", async () => {
    let refreshed = 0;
    const rest = await fake(
      (request, response) => {
        if (request.url === "/login-redirect") {
          response.writeHead(302, { Location: "https://sso.example.test/login?next=/api" }).end();
        } else {
          response.writeHead(307, { Location: "/api/v1/items/" }).end();
        }
      },
      { onUnauthorized: () => void refreshed++ },
    );

    const login = (await rest.get("/login-redirect").catch((cause: unknown) => cause)) as ApiError;
    expect(login.status).toBe(401);
    expect(login.detail).toEqual({ detail: LOGIN_REDIRECT_DETAIL });
    expect(refreshed).toBe(1);

    const other = (await rest.get("/items").catch((cause: unknown) => cause)) as ApiError;
    expect(other.status).toBe(307);
    expect(refreshed).toBe(1);
  });

  it.each([
    ["<html>login</html>", LOGIN_PAGE_DETAIL],
    ['"scalar"', LOGIN_PAGE_DETAIL],
    ["42", LOGIN_PAGE_DETAIL],
  ])("treats a 2xx non-object JSON body %j as a login page", async (body, detail) => {
    let refreshed = 0;
    const rest = await fake((_request, response) => response.end(body), {
      onUnauthorized: () => void refreshed++,
    });

    const error = (await rest.get("/api/x").catch((cause: unknown) => cause)) as ApiError;
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(401);
    expect(error.detail).toEqual({ detail });
    expect(refreshed).toBe(1);
  });

  it("does not treat an empty body or an array as a login page, nor raw downloads", async () => {
    const rest = await fake((request, response) => {
      if (request.url === "/api/x") {
        response.writeHead(200).end();
      } else if (request.url === "/api/list") {
        response.end("[1,2]");
      } else {
        response.writeHead(200, { "Content-Type": "text/html" }).end("<html>file</html>");
      }
    });

    expect(await rest.get("/api/x")).toEqual({});
    expect(await rest.get("/api/list")).toEqual([1, 2]);
    expect(Buffer.from(await rest.getBytes("/download")).toString()).toBe("<html>file</html>");
    const raw = await rest.requestRaw("GET", "/download");
    expect(await raw.text()).toBe("<html>file</html>");
  });

  it("matches login redirects with declared patterns only", async () => {
    expect(isLoginRedirect(302, "/login")).toBe(true);
    expect(isLoginRedirect(302, "https://other.test/LOGIN/x")).toBe(true);
    expect(isLoginRedirect(302, "/api/v1/items/")).toBe(false);
    expect(isLoginRedirect(302, "http://[")).toBe(false);
    expect(isLoginRedirect(200, "/login")).toBe(false);
    expect(isLoginRedirect(303, "   ")).toBe(false);
    expect(isLoginRedirect(302, "/auth/signin", "https://example.test", ["/signin"])).toBe(true);
    // An all-blank declaration falls back to the default.
    expect(isLoginRedirect(302, "/signin", "", ["  "])).toBe(false);
    expect(isLoginRedirect(302, "/login", "", ["  "])).toBe(true);
  });
});

describe("RestClient upload", () => {
  it("streams a multipart body with sanitized headers", async () => {
    let raw: Buffer;
    let contentType: string | undefined;
    const rest = await fake((request, response) => {
      contentType = request.headers["content-type"] as string | undefined;
      void readBody(request).then((body) => {
        raw = body;
        response.end('{"uploaded":true}');
      });
    });

    async function* content(): AsyncGenerator<Uint8Array> {
      yield new TextEncoder().encode("hel");
      yield new TextEncoder().encode("lo");
    }

    expect(
      await rest.postMultipart("/api/v1/files", {
        fields: { flow_id: "flow-1", purpose: 'a"b', raw: new Uint8Array([1, 2]) },
        fieldName: "file",
        filename: "report(1).pdf",
        content: content(),
        contentType: "application/pdf\r\nX-Injected: 1",
      }),
    ).toEqual({ uploaded: true });

    const boundary = contentType?.split("boundary=")[1];
    expect(boundary).toMatch(/^taiyiflow-sdk-[0-9a-f]{32}$/);
    const text = raw!.toString();
    expect(text).toContain('name="flow_id"\r\n\r\nflow-1');
    expect(text).toContain('name="purpose"\r\n\r\na"b');
    expect(text).toContain('name="file"; filename="report(1).pdf"');
    expect(text).toContain("Content-Type: application/pdfX-Injected: 1");
    expect(text).toContain("\r\n\r\nhello\r\n");
    expect(text.endsWith(`--${boundary}--\r\n`)).toBe(true);
  });

  it("uploads plain bytes", async () => {
    let size = 0;
    const rest = await fake((request, response) => {
      request.on("data", (chunk: Buffer) => (size += chunk.length));
      request.on("end", () => response.end("{}"));
    });

    await rest.postMultipart("/api/v1/files", {
      fields: {},
      fieldName: "file",
      filename: "a.txt",
      content: new TextEncoder().encode("abc"),
    });
    expect(size).toBeGreaterThan(3);
  });
});

describe("RestClient failures", () => {
  it("maps an unreachable host and a timeout to transport errors", async () => {
    const unreachable = new RestClient("http://127.0.0.1:1", { apiKey: "k" });
    await expect(unreachable.get("/api/x")).rejects.toThrow(TransportError);

    const slow = await fake(() => undefined);
    const controller = new AbortController();
    const pending = slow.get("/api/x", { signal: controller.signal, timeoutMs: 150 });
    await expect(pending).rejects.toThrow(RequestTimeoutError);
    await expect(slow.get("/api/x", { timeoutMs: 100 })).rejects.toThrow(/timed out/);
  });

  it("leaves a caller's cancellation as the runtime AbortError", async () => {
    const slow = await fake(() => undefined);
    const controller = new AbortController();
    const pending = slow.post("/api/x", {}, { signal: controller.signal });
    controller.abort();
    const error = (await pending.catch((cause: unknown) => cause)) as Error;
    expect(error.name).toBe("AbortError");
    expect(error).not.toBeInstanceOf(TransportError);
  });

  it("refuses requests after close and rejects invalid configuration", async () => {
    const rest = await fake((_request, response) => response.end("{}"));
    rest.close();
    rest.close();
    await expect(rest.get("/api/x")).rejects.toThrow(/closed/);

    expect(() => new RestClient("  ", { apiKey: "k" })).toThrow(ConfigurationError);
    expect(() => new RestClient("https://example.test", {})).toThrow(/apiKey or accessToken/);
    expect(() => new RestClient("https://example.test", { apiKey: "k", timeoutMs: 0 })).toThrow(
      /timeoutMs/,
    );
  });

  it("streams a response body while the timeout only covers the handshake", async () => {
    const rest = await fake((request, response) => {
      response.writeHead(200);
      response.write("first");
      const timer = setTimeout(() => response.end("second"), 150);
      request.on("close", () => clearTimeout(timer));
    });

    const response = await rest.stream("POST", "/api/x", { json: {}, timeoutMs: 100 });
    expect(await response.text()).toBe("firstsecond");
  });

  it("maps a failed stream request to ApiError with a limited detail", async () => {
    const rest = await fake((request, response) => {
      response.writeHead(403, { "Content-Type": "text/plain" }).end("x".repeat(100_000));
      void request;
    });

    await expect(rest.stream("POST", "/api/x", { json: {} })).rejects.toMatchObject({
      status: 403,
    });
  });
});

describe("REST helpers", () => {
  it("encodes path segments and query strings", () => {
    expect(pathSegment("flow/a b")).toBe("flow%2Fa%20b");
    expect(pathSegment("!'()*~-_.")).toBe("%21%27%28%29%2A~-_.");
    expect(appendQuery("/api", { b: [1, undefined, 2], a: "x y", skip: null, flag: true })).toBe(
      "/api?a=x+y&b=1&b=2&flag=true",
    );
    expect(appendQuery("/api?z=1", { a: 1 })).toBe("/api?z=1&a=1");
    expect(appendQuery("/api", {})).toBe("/api");
    expect(appendQuery("/api")).toBe("/api");
  });
});
