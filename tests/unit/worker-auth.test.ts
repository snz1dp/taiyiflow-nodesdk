import { createCipheriv, createHash, generateKeyPairSync, randomBytes, verify } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError, AuthenticationError, ConfigurationError } from "../../src/errors.js";
import {
  BOOTSTRAP_REJECTED_DETAIL,
  STORED_CREDENTIAL_REJECTED_DETAIL,
  LOGIN_PAGE_DETAIL,
  PRIVATE_KEY_ERROR,
  PRIVATE_KEY_JWT_LIFETIME_SECONDS,
  PRINCIPAL_CREDENTIAL_HEADER,
  PersistentCredentials,
  PrivateKeyWorkerAuth,
  RestClient,
  StaticWorkerAuth,
  WorkerAuth,
  EncryptedFileCredentialStore,
  type CredentialStore,
} from "../../src/index.js";

class MemoryCredentialStore implements CredentialStore {
  credentials: PersistentCredentials | undefined;
  clearCalls = 0;

  constructor(credentials?: PersistentCredentials) {
    this.credentials = credentials;
  }

  load(): PersistentCredentials | undefined {
    return this.credentials;
  }

  save(credentials: PersistentCredentials): void {
    this.credentials = credentials;
  }

  clear(): void {
    this.credentials = undefined;
    this.clearCalls += 1;
  }
}

type FetchHandler = (url: URL, init: RequestInit) => Response | Promise<Response>;

function fakeFetch(handler: FetchHandler): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? new URL(input.url) : new URL(String(input));
    return Promise.resolve(handler(url, init ?? {}));
  }) as unknown as typeof fetch;
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const loginPage = (): Response =>
  new Response("<html>系统登录 persistent-secret</html>", {
    status: 200,
    headers: { "Content-Type": "text/html" },
  });

const SALT = () => json(200, { code: 0, data: { ticket: "ticket", value: "salt" } });

function exchange(sso: () => Response): { fetch: typeof fetch; ssoCalls: () => number } {
  let calls = 0;
  return {
    ssoCalls: () => calls,
    fetch: fakeFetch((url, init) => {
      if (url.pathname === "/xeai/sso/salt") {
        return SALT();
      }
      expect(url.pathname).toBe("/xeai/sso");
      expect(init.method).toBe("POST");
      calls += 1;
      return sso();
    }),
  };
}

const temporary: string[] = [];

/** Wires a RestClient exactly as DigitalWorker does: one observed generation shared by all requests. */
function workerRestClient(auth: WorkerAuth, fetchImpl: typeof fetch): RestClient {
  const state = { observedAuthGeneration: auth.generation };
  const accessToken = (): string => {
    state.observedAuthGeneration = auth.generation;
    return auth.accessToken();
  };
  const onUnauthorized = auth.supportsRefresh
    ? async () => {
        await auth.refreshAfterUnauthorized(state.observedAuthGeneration);
      }
    : undefined;
  return new RestClient("https://example.test", {
    accessToken,
    onUnauthorized,
    fetch: fetchImpl,
  });
}

const authorizationOf = (init: RequestInit): string =>
  (init.headers as Record<string, string>)["Authorization"]!;

function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "ty-worker-auth-"));
  temporary.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporary.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("persistent worker auth", () => {
  it("exchanges, rotates the token and shares one refresh between concurrent 401s", async () => {
    const saltTokens: string[] = [];
    const forms: URLSearchParams[] = [];
    let ssoCalls = 0;
    const fetchImpl = fakeFetch((url, init) => {
      if (url.pathname === "/xeai/sso/salt") {
        saltTokens.push(url.searchParams.get("persistent_token") ?? "");
        return SALT();
      }
      ssoCalls += 1;
      forms.push(new URLSearchParams(String(init.body)));
      return json(200, {
        code: 0,
        data: {
          access_token: `access-${ssoCalls}`,
          ...(ssoCalls === 1 ? { persistent_token: "rotated" } : {}),
        },
      });
    });
    const store = new MemoryCredentialStore();
    const auth = WorkerAuth.persistentToken("persistent-/+?=初始", "device-1", store, {
      fetch: fetchImpl,
    });

    await auth.authenticate("https://example.test");

    expect(auth.accessToken()).toBe("access-1");
    expect(store.credentials).toEqual(new PersistentCredentials("rotated", "device-1", "access-1"));
    expect(saltTokens).toEqual(["persistent-/+?=初始"]);
    expect(forms[0]?.get("sign")).toBe(
      createHash("sha256").update("device-1salt").digest("base64"),
    );
    expect(forms[0]?.get("persistent_token")).toBe("persistent-/+?=初始");

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const operation = async (): Promise<string> => {
      const token = auth.accessToken();
      if (token === "access-1") {
        await gate;
        throw new ApiError(401);
      }
      return token;
    };
    const pending = Array.from({ length: 8 }, () => auth.executeWithRetry(operation));
    release();

    expect(await Promise.all(pending)).toEqual(Array.from({ length: 8 }, () => "access-2"));
    expect(ssoCalls).toBe(2);
    expect(saltTokens).toEqual(["persistent-/+?=初始", "rotated"]);
    expect(forms[1]?.get("persistent_token")).toBe("rotated");
    await auth.close();
  });

  it("clears rejected credentials but preserves them after a server error", async () => {
    const replies = [
      () => json(200, { code: 0, data: { access_token: "secret-access" } }),
      () => json(503, { message: "persistent-secret" }),
      () => json(401, { message: "persistent-secret" }),
    ];
    const gateway = exchange(() => {
      const reply = replies.shift();
      if (reply === undefined) {
        throw new Error("unexpected sso call");
      }
      return reply();
    });
    const store = new MemoryCredentialStore();
    const auth = WorkerAuth.persistentToken("persistent-secret", "device", store, {
      fetch: gateway.fetch,
    });
    await auth.authenticate("https://example.test");

    const unavailable = await auth.refresh().catch((error: unknown) => error);
    expect(unavailable).toBeInstanceOf(AuthenticationError);
    expect(String(unavailable)).not.toContain("persistent-secret");
    expect(String(unavailable)).not.toContain("secret-access");
    expect(auth.accessToken()).toBe("secret-access");
    expect(store.credentials).toBeDefined();

    const rejected = await auth.refresh().catch((error: unknown) => error);
    expect(rejected).toBeInstanceOf(AuthenticationError);
    expect(String(rejected)).not.toContain("persistent-secret");
    expect(auth.accessToken()).toBe("");
    expect(store.credentials).toBeUndefined();
    expect(store.clearCalls).toBe(1);
    expect(gateway.ssoCalls()).toBe(3);
  });

  it("uses stored credentials when no token is given", async () => {
    const persistent = WorkerAuth.persistentToken(
      "",
      "",
      new MemoryCredentialStore(
        new PersistentCredentials("persistent", "stored-device", "old-access"),
      ),
    );
    expect(persistent.deviceId).toBe("stored-device");
    expect(persistent.accessToken()).toBe("old-access");
    expect(persistent.humanAccount).toBe(true);
    expect(persistent.supportsRefresh).toBe(true);
  });

  it("requires token, device and base URL for an exchange", async () => {
    const auth = WorkerAuth.persistentToken("persistent", "", new MemoryCredentialStore());
    await expect(auth.authenticate("https://example.test")).rejects.toThrow(
      "Persistent token, device_id and base_url are required",
    );
    await expect(auth.authenticate("   ")).rejects.toThrow(ConfigurationError);
  });
});

describe("deploy ticket bootstrap", () => {
  function ticketExchange(): {
    fetch: typeof fetch;
    tickets: URLSearchParams[];
    issued: { form: URLSearchParams; authorization: string }[];
    saltTokens: string[];
    signs: string[];
  } {
    const tickets: URLSearchParams[] = [];
    const issued: { form: URLSearchParams; authorization: string }[] = [];
    const saltTokens: string[] = [];
    const signs: string[] = [];
    let ssoCalls = 0;
    const fetchImpl = fakeFetch((url, init) => {
      const form = new URLSearchParams(String(init.body));
      const headers = init.headers as Record<string, string>;
      if (url.pathname === "/xeai/sso/salt") {
        saltTokens.push(url.searchParams.get("persistent_token") ?? "");
        return SALT();
      }
      if (url.pathname === "/xeai/logged/persistent_token") {
        issued.push({ form, authorization: headers.Authorization ?? "" });
        return json(200, { code: 0, data: { ticket: "issued-persistent" } });
      }
      if (url.pathname === "/xeai/sso" && form.has("websso_token")) {
        tickets.push(form);
        return json(200, { code: 0, data: { access_token: "session-1" } });
      }
      expect(url.pathname, `${url.pathname} ${String(init.body)}`).toBe("/xeai/sso");
      ssoCalls += 1;
      signs.push(form.get("sign") ?? "");
      return json(200, { code: 0, data: { access_token: `access-${ssoCalls}` } });
    });
    return { fetch: fetchImpl, tickets, issued, saltTokens, signs };
  }

  it("trades the one-time ticket for its own persistent token, then refreshes with that token", async () => {
    const seen = ticketExchange();
    const store = new MemoryCredentialStore();
    const auth = WorkerAuth.ssoTicket("one-time-ticket", store, "", { fetch: seen.fetch });

    await auth.authenticate("https://example.test");

    expect(seen.tickets).toEqual([new URLSearchParams({ websso_token: "one-time-ticket" })]);
    expect(seen.issued).toHaveLength(1);
    const deviceId = seen.issued[0]?.form.get("device_id") ?? "";
    // 持久令牌按 (用户, device_id) 唯一，实例用自己的 device_id 才不会挤掉桌面端登录
    expect(deviceId).toMatch(/^[0-9a-f]{32}$/);
    expect(seen.issued[0]?.authorization).toBe("Bearer session-1");
    expect(auth.deviceId).toBe(deviceId);
    expect(auth.accessToken()).toBe("session-1");
    expect(store.credentials).toEqual(
      new PersistentCredentials("issued-persistent", deviceId, "session-1"),
    );

    const refreshed = await auth.refresh();

    expect(refreshed).toBe(true);
    expect(seen.tickets).toHaveLength(1);
    expect(seen.issued).toHaveLength(1);
    expect(seen.saltTokens).toEqual(["issued-persistent"]);
    expect(seen.signs).toEqual([createHash("sha256").update(`${deviceId}salt`).digest("base64")]);
  });

  it("uses its own device ID when the configuration provides one", async () => {
    const seen = ticketExchange();

    await WorkerAuth.ssoTicket("one-time-ticket", new MemoryCredentialStore(), "device-1", {
      fetch: seen.fetch,
    }).authenticate("https://example.test");

    expect(seen.issued[0]?.form.get("device_id")).toBe("device-1");
  });

  it("prefers stored credentials over the ticket", async () => {
    const seen = ticketExchange();
    const auth = WorkerAuth.ssoTicket(
      "one-time-ticket",
      new MemoryCredentialStore(
        new PersistentCredentials("stored-persistent", "stored-device", "old-access"),
      ),
      "configured-device",
      { fetch: seen.fetch },
    );
    expect(auth.deviceId).toBe("stored-device");
    expect(auth.accessToken()).toBe("old-access");

    await auth.authenticate("https://example.test");

    expect(seen.tickets).toHaveLength(0);
    expect(seen.issued).toHaveLength(0);
    expect(seen.saltTokens).toEqual(["stored-persistent"]);
  });

  it.each([
    ["a non-zero code", () => json(200, { code: 1 })],
    ["HTTP 401", () => json(401, { code: 401 })],
  ])(
    "asks to export again when its own persistent token is rejected with %s",
    async (_, response) => {
      const seen = ticketExchange();
      const exchange = fakeFetch((url, init) =>
        url.pathname === "/xeai/sso" && !new URLSearchParams(String(init.body)).has("websso_token")
          ? response()
          : seen.fetch(url, init),
      );
      const store = new MemoryCredentialStore(
        new PersistentCredentials("stored-persistent", "stored-device", "old-access"),
      );
      const auth = WorkerAuth.ssoTicket("one-time-ticket", store, "", { fetch: exchange });

      await expect(auth.authenticate("https://example.test")).rejects.toThrow(
        STORED_CREDENTIAL_REJECTED_DETAIL,
      );
      expect(store.clearCalls).toBe(1);
      expect(seen.tickets).toHaveLength(0);
    },
  );

  it("fails clearly when the ticket is empty and nothing is stored", async () => {
    const auth = WorkerAuth.ssoTicket("", new MemoryCredentialStore(), "");

    await expect(auth.authenticate("https://example.test")).rejects.toThrow(
      "A deploy ticket or stored credentials are required",
    );
  });

  it.each([
    ["a non-zero code", () => json(200, { code: 1, msg: "invalid ticket" })],
    ["HTTP 401", () => json(401, { code: 401 })],
  ])(
    "asks to export the deploy configuration again when the ticket is rejected with %s",
    async (_, response) => {
      const seen = ticketExchange();
      const sso = fakeFetch((url) =>
        url.pathname === "/xeai/sso" ? response() : seen.fetch(url, { method: "POST", body: "" }),
      );
      const store = new MemoryCredentialStore();
      const auth = WorkerAuth.ssoTicket("one-time-ticket", store, "", { fetch: sso });

      await expect(auth.authenticate("https://example.test")).rejects.toThrow(
        BOOTSTRAP_REJECTED_DETAIL,
      );
      await expect(auth.authenticate("https://example.test")).rejects.not.toThrow(
        /one-time-ticket/,
      );
      expect(store.clearCalls).toBe(0);
      expect(seen.issued).toHaveLength(0);
    },
  );

  it.each([
    [
      "a non-zero code",
      () => json(200, { code: 500, data: "无效的Web单点登录令牌(ticket=one-time-ticket)" }),
      "code=500，无效的Web单点登录令牌(ticket=***)",
    ],
    [
      "HTTP 403",
      () => json(403, { code: 403, message: "forbidden" }),
      "HTTP 403，code=403，forbidden",
    ],
    ["HTTP 401 without JSON", () => new Response("denied", { status: 401 }), "HTTP 401"],
  ])(
    "reports the upstream rejection reason with %s and keeps the ticket masked",
    async (_, response, reason) => {
      const seen = ticketExchange();
      const sso = fakeFetch((url) =>
        url.pathname === "/xeai/sso" ? response() : seen.fetch(url, { method: "POST", body: "" }),
      );
      const auth = WorkerAuth.ssoTicket("one-time-ticket", new MemoryCredentialStore(), "", {
        fetch: sso,
      });

      const error = await auth.authenticate("https://example.test").catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AuthenticationError);
      expect((error as Error).message).toBe(`${BOOTSTRAP_REJECTED_DETAIL}（拒绝原因：${reason}）`);
    },
  );
});

describe("static worker auth", () => {
  it("does not refresh and retries nothing", async () => {
    const auth = WorkerAuth.apiKey("static-secret");
    let attempts = 0;
    const unauthorized = async (): Promise<never> => {
      attempts += 1;
      throw new ApiError(401);
    };

    expect(await auth.refresh()).toBe(false);
    expect(auth.supportsRefresh).toBe(false);
    expect(auth.humanAccount).toBe(false);
    expect(auth.deviceId).toBeUndefined();
    await expect(auth.executeWithRetry(unauthorized)).rejects.toThrow(ApiError);
    expect(attempts).toBe(1);
    await auth.authenticate("https://example.test", "https://sso.example.test");
    expect(auth.accessToken()).toBe("static-secret");
  });

  it("rejects a blank token", () => {
    expect(() => WorkerAuth.jwt("  ")).toThrow(ConfigurationError);
    expect(new StaticWorkerAuth("jwt").accessToken()).toBe("jwt");
  });

  it("retries a non-401 failure zero times", async () => {
    const auth = WorkerAuth.apiKey("static-secret");
    let attempts = 0;
    await expect(
      auth.executeWithRetry(async () => {
        attempts += 1;
        throw new ApiError(500);
      }),
    ).rejects.toThrow(ApiError);
    expect(attempts).toBe(1);
  });
});

describe("private key worker auth", () => {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const privateKey = pair.privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  const decode = (token: string, index: number): Record<string, unknown> =>
    JSON.parse(Buffer.from(token.split(".")[index]!, "base64url").toString("utf8"));
  const signatureOf = (token: string): boolean => {
    const [header, claims, signature] = token.split(".");
    return verify(
      "RSA-SHA256",
      Buffer.from(`${header}.${claims}`),
      pair.publicKey,
      Buffer.from(signature!, "base64url"),
    );
  };
  const at = (iso: string): void => {
    vi.setSystemTime(new Date(iso));
  };

  it("signs five-minute RS256 tokens with the application token as issuer and reuses them", async () => {
    const auth = WorkerAuth.rs256PrivateKey("app-token-1", privateKey);
    expect(auth).toBeInstanceOf(PrivateKeyWorkerAuth);
    expect(auth.supportsRefresh).toBe(true);
    expect(auth.humanAccount).toBe(false);
    await auth.authenticate("https://example.test");
    const token = auth.accessToken();

    expect(decode(token, 0)).toEqual({ alg: "RS256", typ: "JWT" });
    expect(decode(token, 1)).toEqual({ iss: "app-token-1", exp: expect.any(Number) });
    const remaining = (decode(token, 1)["exp"] as number) - Math.floor(Date.now() / 1000);
    expect(remaining).toBeGreaterThan(0);
    expect(remaining).toBeLessThanOrEqual(PRIVATE_KEY_JWT_LIFETIME_SECONDS);
    expect(signatureOf(token)).toBe(true);
    expect(auth.accessToken()).toBe(token);
  });

  it("re-signs only when less than a minute remains", () => {
    vi.useFakeTimers();
    try {
      at("2026-12-18T00:00:00Z");
      const auth = WorkerAuth.rs256PrivateKey("app-token-1", privateKey);
      const before = auth.accessToken();
      at("2026-12-18T00:04:00Z");
      expect(auth.accessToken()).toBe(before);
      at("2026-12-18T00:04:01Z");
      const after = auth.accessToken();
      expect(after).not.toBe(before);
      expect(decode(after, 1)["exp"]).toBe(Date.parse("2026-12-18T00:09:01Z") / 1000);
      expect(signatureOf(after)).toBe(true);
      expect(auth.accessToken()).toBe(after);
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-signs once and retries after a 401", async () => {
    vi.useFakeTimers();
    try {
      at("2026-12-18T00:00:00Z");
      const auth = WorkerAuth.rs256PrivateKey("app-token-1", privateKey);
      const stale = auth.accessToken();
      // The re-signed token differs only once the clock has moved on.
      at("2026-12-18T00:00:01Z");
      const rejected: string[] = [];
      const accepted: string[] = [];

      const result = await auth.executeWithRetry(async () => {
        const token = auth.accessToken();
        if (token === stale) {
          rejected.push(token);
          throw new ApiError(401);
        }
        accepted.push(token);
        return token;
      });

      expect(result).toBe(accepted[0]);
      expect(rejected).toEqual([stale]);
      expect(accepted).toHaveLength(1);
      expect(accepted[0]).not.toBe(stale);
      expect(auth.generation).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shares one signed token between concurrent callers", async () => {
    const auth = WorkerAuth.rs256PrivateKey("app-token-1", privateKey);
    const tokens = new Set(
      await Promise.all(
        Array.from({ length: 32 }, () => Promise.resolve().then(() => auth.accessToken())),
      ),
    );
    expect(tokens.size).toBe(1);
  });

  it("shares one re-sign between eight concurrent 401s through executeWithRetry", async () => {
    vi.useFakeTimers();
    try {
      at("2026-12-18T00:00:00Z");
      const auth = WorkerAuth.rs256PrivateKey("app-token-1", privateKey);
      const stale = auth.accessToken();
      const rejected: string[] = [];
      const accepted: string[] = [];
      const operation = (): Promise<string> =>
        auth.executeWithRetry(async () => {
          const token = auth.accessToken();
          if (token === stale) {
            // The re-signed token differs only once the clock has moved on.
            at("2026-12-18T00:00:01Z");
            rejected.push(token);
            throw new ApiError(401);
          }
          accepted.push(token);
          return token;
        });

      const results = await Promise.all(Array.from({ length: 8 }, operation));

      expect(results).toHaveLength(8);
      expect(rejected).toEqual(Array.from({ length: 8 }, () => stale));
      expect(accepted).toHaveLength(8);
      expect(new Set(accepted).size).toBe(1);
      expect(accepted[0]).not.toBe(stale);
      expect(auth.generation).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries one transient 401 through the worker's REST wiring with exactly two requests", async () => {
    const auth = WorkerAuth.rs256PrivateKey("app-token-1", privateKey);
    const tokens: string[] = [];
    const rest = workerRestClient(
      auth,
      fakeFetch((_url, init) => {
        tokens.push(authorizationOf(init));
        return tokens.length === 1 ? json(401, { detail: "expired" }) : json(200, { ok: true });
      }),
    );

    expect(await rest.get("/api/v1/ping")).toEqual({ ok: true });
    expect(tokens).toHaveLength(2);
    expect(auth.generation).toBe(1);
  });

  it("fails after one retry when the re-signed token is rejected too", async () => {
    const auth = WorkerAuth.rs256PrivateKey("app-token-1", privateKey);
    const tokens: string[] = [];
    const rest = workerRestClient(
      auth,
      fakeFetch((_url, init) => {
        tokens.push(authorizationOf(init));
        return json(401, { detail: "rejected" });
      }),
    );

    await expect(rest.get("/api/v1/ping")).rejects.toMatchObject({ status: 401 });
    expect(tokens).toHaveLength(2);
    expect(auth.generation).toBe(1);
  });

  it("re-signs a bounded number of times for eight concurrent 401s through the worker's REST wiring", async () => {
    vi.useFakeTimers();
    try {
      at("2026-12-18T00:00:00Z");
      const auth = WorkerAuth.rs256PrivateKey("app-token-1", privateKey);
      const stale = `Bearer ${auth.accessToken()}`;
      const tokens: string[] = [];
      const rest = workerRestClient(
        auth,
        fakeFetch((_url, init) => {
          const token = (init.headers as Record<string, string>)["Authorization"]!;
          tokens.push(token);
          if (token === stale) {
            // The re-signed token differs only once the clock has moved on.
            at(new Date(Date.now() + 1000).toISOString());
            return json(401, { detail: "token rejected" });
          }
          return json(200, { ok: true });
        }),
      );

      const results = await Promise.all(
        Array.from({ length: 8 }, (_value, index) => rest.get(`/api/v1/ping/${index}`)),
      );

      expect(results).toEqual(Array.from({ length: 8 }, () => ({ ok: true })));
      expect(tokens).toHaveLength(16);
      expect(tokens.filter((token) => token === stale)).toHaveLength(8);
      expect(new Set(tokens).size).toBe(2);
      // Eight rejections of one token cost one re-sign; the retries share it.
      expect(auth.generation).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("accepts every supported private key form", () => {
    const pkcs1 = pair.privateKey.export({ type: "pkcs1", format: "pem" }) as string;
    const body = privateKey
      .replace("-----BEGIN PRIVATE KEY-----", "")
      .replace("-----END PRIVATE KEY-----", "")
      .replace(/\n/g, "");
    for (const form of [privateKey, privateKey.replace(/\n/g, "\\n"), body, pkcs1]) {
      expect(signatureOf(WorkerAuth.rs256PrivateKey("app-token-1", form).accessToken()), form).toBe(
        true,
      );
    }
  });

  it("rejects unusable keys and blank tokens without echoing them", () => {
    const ed25519 = generateKeyPairSync("ed25519").privateKey.export({
      type: "pkcs8",
      format: "pem",
    }) as string;
    for (const key of ["", "not a key", ed25519]) {
      let message = "";
      try {
        WorkerAuth.rs256PrivateKey("app-token-1", key);
      } catch (caught) {
        message = (caught as Error).message;
      }
      expect(message).toBe(PRIVATE_KEY_ERROR);
    }
    expect(() => WorkerAuth.rs256PrivateKey("  ", "unused")).toThrow(ConfigurationError);
  });
});

describe("gateway login page", () => {
  it("refreshes persistent credentials once through the 401 path", async () => {
    let ssoCalls = 0;
    let calls = 0;
    const fetchImpl = fakeFetch((url) => {
      if (url.pathname === "/xeai/sso/salt") {
        return SALT();
      }
      if (url.pathname === "/xeai/sso") {
        ssoCalls += 1;
        return json(200, { code: 0, data: { access_token: "access-2" } });
      }
      calls += 1;
      return calls === 1 ? loginPage() : json(200, { ok: true });
    });
    const auth = WorkerAuth.persistentToken(
      "persistent-secret",
      "device",
      new MemoryCredentialStore(),
      { fetch: fetchImpl },
    );
    await auth.authenticate("https://example.test");
    const client = new RestClient("https://example.test", {
      accessToken: () => auth.accessToken(),
      onUnauthorized: async () => {
        await auth.refresh();
      },
      fetch: fetchImpl,
    });

    expect(await auth.executeWithRetry(() => client.get("/api/v1/thing"))).toEqual({ ok: true });
    expect(ssoCalls).toBe(2);
    expect(calls).toBe(2);
    expect(auth.accessToken()).toBe("access-2");
    await client.close();
  });

  it("is a 401 for credentials that cannot refresh", async () => {
    const auth = WorkerAuth.apiKey("token-secret");
    let calls = 0;
    const client = new RestClient("https://example.test", {
      accessToken: () => auth.accessToken(),
      fetch: fakeFetch(() => {
        calls += 1;
        return loginPage();
      }),
    });

    const error = await auth
      .executeWithRetry(() => client.get("/api/v1/thing"))
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(401);
    expect((error as ApiError).detail).toEqual({ detail: LOGIN_PAGE_DETAIL });
    expect(calls).toBe(1);
    await client.close();
  });
});

describe("abnormal exchange responses", () => {
  const abnormal: [string, () => Response][] = [
    ["login page", loginPage],
    ["non-JSON 2xx", () => new Response("not json", { status: 200 })],
    [
      "broken JSON 2xx",
      () =>
        new Response('{"broken"', {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    ],
    [
      "redirect to login",
      () => new Response(null, { status: 302, headers: { Location: "/login" } }),
    ],
  ];

  for (const [name, reply] of abnormal) {
    it(`reports ${name} as a login page without touching the store`, async () => {
      let saltCalls = 0;
      const store = new MemoryCredentialStore();
      const auth = WorkerAuth.persistentToken("persistent-secret", "device", store, {
        fetch: fakeFetch(() => {
          saltCalls += 1;
          return reply();
        }),
      });

      const error = await auth
        .authenticate("https://example.test")
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(AuthenticationError);
      expect((error as Error).message).toBe(LOGIN_PAGE_DETAIL);
      expect(saltCalls).toBe(1);
      expect(store.clearCalls).toBe(0);
    });
  }

  it("does not clear the store on an incomplete response", async () => {
    const store = new MemoryCredentialStore();
    const auth = WorkerAuth.persistentToken("persistent-secret", "device", store, {
      fetch: fakeFetch((url) =>
        url.pathname.endsWith("/salt")
          ? json(200, { code: 0, data: { ticket: "ticket" } })
          : SALT(),
      ),
    });
    await expect(auth.authenticate("https://example.test")).rejects.toThrow(
      "Persistent credential exchange failed (TransportError)",
    );
    expect(store.clearCalls).toBe(0);
  });
});

describe("principal credential", () => {
  it("overlays the credential in its own header", () => {
    const auth = WorkerAuth.apiKey("secret").withPrincipalCredential("  TYAC-abc123  ");
    expect(auth.principalCredential).toBe("TYAC-abc123");
    expect(auth.principalCredentialHeaders()).toEqual({
      [PRINCIPAL_CREDENTIAL_HEADER]: "TYAC-abc123",
    });
    expect(auth.humanAccount).toBe(false);
    expect(WorkerAuth.apiKey("secret").principalCredentialHeaders()).toEqual({});
    expect(WorkerAuth.apiKey("secret").principalCredential).toBeUndefined();
  });

  for (const value of ["abc", "bearer xyz", "token-value"]) {
    it(`rejects ${JSON.stringify(value)} without echoing it`, () => {
      const auth = WorkerAuth.apiKey("secret");
      let raised: unknown;
      try {
        auth.withPrincipalCredential(value);
      } catch (error) {
        raised = error;
      }
      expect(raised).toBeInstanceOf(ConfigurationError);
      expect((raised as Error).message).toContain("tyac-");
      expect((raised as Error).message).not.toContain(value);
      expect(auth.principalCredential).toBeUndefined();
    });
  }

  it("rejects a credential that is only the prefix", () => {
    const auth = WorkerAuth.apiKey("secret");
    expect(() => auth.withPrincipalCredential("tyac-")).toThrow(ConfigurationError);
    expect(auth.principalCredentialHeaders()).toEqual({});
  });

  it("exchanges and refreshes at the auth base URL", async () => {
    const seen: string[] = [];
    const auth = WorkerAuth.persistentToken("pt-1", "device-1", new MemoryCredentialStore(), {
      fetch: fakeFetch((url, init) => {
        seen.push(url.host + url.pathname);
        if (url.pathname.endsWith("/salt")) {
          return json(200, { code: 0, data: { ticket: "t", value: "salt" } });
        }
        expect(new URLSearchParams(String(init.body)).get("sign")).toBe(
          createHash("sha256").update("device-1salt").digest("base64"),
        );
        return json(200, { code: 0, data: { access_token: "jwt-1" } });
      }),
    });

    await auth.authenticate(
      "https://business.example.test/api/",
      "https://sso.example.test/prefix/xeai/",
    );
    expect(auth.accessToken()).toBe("jwt-1");
    expect(await auth.refresh()).toBe(true);
    expect(seen).toEqual([
      "sso.example.test/prefix/xeai/sso/salt",
      "sso.example.test/prefix/xeai/sso",
      "sso.example.test/prefix/xeai/sso/salt",
      "sso.example.test/prefix/xeai/sso",
    ]);
  });

  it("without an auth base URL, exchanges where xeai sits at the origin of the base URL", async () => {
    const seen: string[] = [];
    const auth = WorkerAuth.persistentToken("pt-1", "device-1", new MemoryCredentialStore(), {
      fetch: fakeFetch((url) => {
        seen.push(url.pathname);
        if (url.pathname.endsWith("/salt")) {
          return json(200, { code: 0, data: { ticket: "t", value: "salt" } });
        }
        return json(200, { code: 0, data: { access_token: "jwt-1" } });
      }),
    });

    await auth.authenticate("https://business.example.test/taiyi/composer");
    expect(auth.accessToken()).toBe("jwt-1");
    expect(seen).toEqual(["/xeai/sso/salt", "/xeai/sso"]);
  });
});

describe("encrypted file credential store", () => {
  const fields = (value: PersistentCredentials | undefined): string[] | undefined =>
    value === undefined ? undefined : [value.persistentToken, value.deviceId, value.accessToken];

  it("round trips with owner-only files and a new ciphertext per save", () => {
    const root = temporaryDirectory();
    const workspace = path.join(root, "workspace");
    const credentialFile = path.join(root, "secure", "credentials.bin");
    const keyFile = path.join(root, "secure", "key.bin");
    const store = new EncryptedFileCredentialStore(credentialFile, keyFile, { workspace });
    const credentials = new PersistentCredentials("persistent-secret", "device", "access-secret");
    expect(store.load()).toBeUndefined();

    store.save(credentials);
    const firstCiphertext = readFileSync(credentialFile);
    expect(fields(store.load())).toEqual(fields(credentials));

    store.save(credentials);
    expect(readFileSync(credentialFile).equals(firstCiphertext)).toBe(false);

    expect(String(credentials)).toBe("PersistentCredentials(<redacted>)");
    expect(JSON.stringify(credentials)).not.toContain("persistent-secret");
    expect(JSON.stringify({ credentials })).not.toContain("persistent-secret");
    if (process.platform !== "win32") {
      expect(statSync(credentialFile).mode & 0o777).toBe(0o600);
      expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    }

    writeFileSync(credentialFile, Buffer.concat([readFileSync(credentialFile), Buffer.from("x")]));
    let invalid: unknown;
    try {
      store.load();
    } catch (error) {
      invalid = error;
    }
    expect(invalid).toBeInstanceOf(AuthenticationError);
    expect(String(invalid)).not.toContain("persistent-secret");

    store.clear();
    expect(store.load()).toBeUndefined();
    store.clear();
  });

  it("warns when a credential file is readable by others", () => {
    const root = temporaryDirectory();
    const warnings: string[] = [];
    const store = new EncryptedFileCredentialStore(
      path.join(root, "credentials"),
      path.join(root, "key"),
      {
        logger: {
          debug: () => {},
          info: () => {},
          error: () => {},
          warn: (message: string) => warnings.push(message),
        },
      },
    );
    store.save(new PersistentCredentials("p", "d", "a"));
    chmodSync(path.join(root, "credentials"), 0o644);

    store.load();

    expect(warnings.some((message) => message.includes("0600"))).toBe(true);
    expect(warnings.join("\n")).not.toContain(root);
  });

  it("rejects the workspace, a shared path and a key that is not 32 bytes", () => {
    const root = temporaryDirectory();
    mkdirSync(path.join(root, "workspace"));
    expect(
      () =>
        new EncryptedFileCredentialStore(
          path.join(root, "workspace", "credentials"),
          path.join(root, "key"),
          { workspace: path.join(root, "workspace") },
        ),
    ).toThrow(/outside the ordinary workspace/);
    expect(
      () => new EncryptedFileCredentialStore(path.join(root, "same"), path.join(root, "same")),
    ).toThrow(ConfigurationError);

    const store = new EncryptedFileCredentialStore(
      path.join(root, "secure", "credentials"),
      path.join(root, "secure", "key"),
    );
    store.save(new PersistentCredentials("persistent", "device", "access"));
    writeFileSync(path.join(root, "secure", "key"), Buffer.from("short-key"));
    expect(() => store.load()).toThrow("Credential encryption key is invalid");
  });

  it("rejects a payload that is not a credential object", () => {
    const root = temporaryDirectory();
    const store = new EncryptedFileCredentialStore(
      path.join(root, "credentials"),
      path.join(root, "key"),
    );
    store.save(new PersistentCredentials("p", "d", "a"));
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", readFileSync(path.join(root, "key")), nonce);
    const sealed = Buffer.concat([cipher.update("[1,2]"), cipher.final(), cipher.getAuthTag()]);
    writeFileSync(path.join(root, "credentials"), Buffer.concat([nonce, sealed]));
    expect(() => store.load()).toThrow("Encrypted worker credentials are invalid");
  });
});
