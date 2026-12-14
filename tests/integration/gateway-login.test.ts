// Node-original cases: the Python SDK has no real-platform test for plan 8.3 #9.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ApiError, RestClient } from "../../src/index.js";
import { envValue, hasEnv, requiredEnv, timeBudgetMs } from "./support/env.js";

const GATEWAY = ["TAIYIFLOW_BASE_URL", "TAIYIFLOW_API_KEY"] as const;
const CONFIG_PATH = "/api/v1/config";

/** Wraps the global fetch and records the Authorization header of every request. */
function recordingFetch(authorizations: (string | null)[]): typeof fetch {
  return (input, init) => {
    authorizations.push(new Headers(init?.headers).get("authorization"));
    return fetch(input, init);
  };
}

function invalidKey(): string {
  return envValue("TAIYIFLOW_IT_INVALID_API_KEY") ?? `invalid-it-key-${randomUUID()}`;
}

/** Equality as a boolean so a failed assertion never prints a credential. */
function isBearer(token: string | null | undefined, key: string): boolean {
  return token === `Bearer ${key}`;
}

function raisedBy(operation: Promise<unknown>): Promise<unknown> {
  return operation.then(
    () => undefined,
    (error: unknown) => error,
  );
}

describe("8.3 #9 gateway login page and redirect credential refresh", () => {
  describe.runIf(hasEnv(...GATEWAY))("on the gateway platform", () => {
    // Derived from Python test_worker_support_coverage.py::test_rest_redirect_without_refresh_is_a_sanitized_401
    it("rejects an invalid credential as a sanitized 401 without a refresh hook", async () => {
      const key = invalidKey();
      const authorizations: (string | null)[] = [];
      const rest = new RestClient(requiredEnv("TAIYIFLOW_BASE_URL"), {
        apiKey: key,
        fetch: recordingFetch(authorizations),
        timeoutMs: Math.min(timeBudgetMs(), 30_000),
      });
      try {
        const raised = await raisedBy(rest.get(CONFIG_PATH));

        expect(raised).toBeInstanceOf(ApiError);
        const error = raised as ApiError;
        expect(error.status, "an invalid credential must meet a login surface").toBe(401);
        expect(error.message).not.toContain(key);
        expect(JSON.stringify(error.detail) ?? "").not.toContain(key);
        expect(authorizations).toHaveLength(1);
        expect(isBearer(authorizations[0], key)).toBe(true);
      } finally {
        rest.close();
      }
    });

    // Derived from Python test_worker_support_coverage.py::test_rest_redirect_refreshes_credentials_once_on_json_raw_and_stream_calls
    it("swaps in the refreshed credential exactly once and then succeeds", async () => {
      const key = invalidKey();
      const realKey = requiredEnv("TAIYIFLOW_API_KEY");
      const authorizations: (string | null)[] = [];
      let token = key;
      let refreshes = 0;
      const rest = new RestClient(requiredEnv("TAIYIFLOW_BASE_URL"), {
        accessToken: () => token,
        onUnauthorized: () => {
          refreshes += 1;
          token = realKey;
        },
        fetch: recordingFetch(authorizations),
        timeoutMs: Math.min(timeBudgetMs(), 30_000),
      });
      try {
        const config: unknown = await rest.get(CONFIG_PATH);

        expect(refreshes).toBe(1);
        expect(authorizations).toHaveLength(2);
        expect(isBearer(authorizations[0], key)).toBe(true);
        expect(isBearer(authorizations[1], realKey)).toBe(true);
        expect(authorizations[1]).not.toContain(key);
        expect(typeof config === "object" && config !== null).toBe(true);
      } finally {
        rest.close();
      }
    });
  });
});
