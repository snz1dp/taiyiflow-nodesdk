import { afterEach, describe, expect, it } from "vitest";
import {
  ApiError,
  CloseCode,
  CollaborationPlugin,
  LicenseExpiredError,
  LicenseTerminalLimitError,
  RecoveryPolicy,
  ROLE_COLLABORATION_WORKER,
  RestClient,
  SessionState,
  StreamClosedError,
  TaiyiAgent,
  type StreamEvent,
} from "../../src/index.js";
import {
  buildAgentOptions,
  consume,
  createWorkspace,
  removeWorkspace,
  waitUntil,
} from "./support/agent.js";
import { describeIntegration, envValue, hasEnv } from "./support/env.js";

const EXPIRED = [
  "TAIYIFLOW_IT_LICENSE_EXPIRED_BASE_URL",
  "TAIYIFLOW_IT_LICENSE_EXPIRED_API_KEY",
] as const;
const TERMINAL = [
  "TAIYIFLOW_IT_LICENSE_TERMINAL_BASE_URL",
  "TAIYIFLOW_IT_LICENSE_TERMINAL_API_KEY",
] as const;

function expiredSettings(): { baseUrl: string; apiKey: string; flowId: string | undefined } {
  return {
    baseUrl: envValue(EXPIRED[0]) ?? "",
    apiKey: envValue(EXPIRED[1]) ?? "",
    flowId: envValue("TAIYIFLOW_IT_LICENSE_EXPIRED_FLOW_ID") ?? envValue("TAIYIFLOW_FLOW_ID"),
  };
}

function isLicenseRejection(raised: unknown, events: readonly StreamEvent[]): boolean {
  if (raised instanceof LicenseExpiredError) {
    return true;
  }
  if (raised instanceof StreamClosedError && raised.code === CloseCode.AUTH_FAILED) {
    return true;
  }
  return events.some((event) => event.errorType === "license_expired");
}

// Port of Python tests/integration/test_license_rejection.py (plan 8.3 #12). The rejection
// cases need dedicated platforms; they are skipped unless their variables point at one.
describe("8.3 #12 license rejection", () => {
  describeIntegration("on the acceptance platform", () => {
    it("reads a licence summary that has not expired", async () => {
      const workspace = createWorkspace();
      const agent = new TaiyiAgent(buildAgentOptions(workspace));
      try {
        const summary = (await agent.getServiceConfig()).license;
        if (summary?.endTime) {
          expect(summary.endTime.getTime()).toBeGreaterThan(Date.now());
        }
      } finally {
        await agent.close();
        removeWorkspace(workspace);
      }
    });
  });

  describe.runIf(hasEnv(...EXPIRED))("on a platform whose licence has expired", () => {
    let workspace: string;

    afterEach(() => {
      removeWorkspace(workspace);
    });

    it("answers a REST run with 403", async () => {
      const { baseUrl, apiKey, flowId } = expiredSettings();
      const rest = new RestClient(baseUrl, { apiKey });
      try {
        const raised: unknown = await rest
          .post(`/api/v1/run/${flowId ?? ""}`, {})
          .then(undefined, (error: unknown) => error);

        expect(raised).toBeInstanceOf(ApiError);
        expect((raised as ApiError).status).toBe(403);
      } finally {
        rest.close();
      }
    });

    it("fails a chat without retry or recovery start", async () => {
      workspace = createWorkspace();
      const { baseUrl, apiKey, flowId } = expiredSettings();
      const agent = new TaiyiAgent({
        baseUrl,
        apiKey,
        flowId,
        workspace,
        recoveryPolicy: RecoveryPolicy.AUTO,
      });
      const session = agent.createSession();
      const errors: unknown[] = [];
      try {
        const events = await consume(session, session.chat("你好"), { errors });

        expect(errors.length).toBeGreaterThan(0);
        expect(isLicenseRejection(errors[0], events)).toBe(true);
        expect(session.state).toBe(SessionState.ERROR);
        expect(session.runContext.recoveryGeneration).toBeLessThanOrEqual(1);
      } finally {
        await agent.close();
      }
    });
  });

  describe.runIf(hasEnv(...TERMINAL))("on a platform at its terminal limit", () => {
    it("stops the collaboration socket instead of reconnecting", async () => {
      const errors: unknown[] = [];
      const plugin = new CollaborationPlugin(envValue(TERMINAL[0]) ?? "", {
        accessToken: () => envValue(TERMINAL[1]) ?? "",
        role: ROLE_COLLABORATION_WORKER,
        clientId: "it-license-terminal",
      });
      plugin.onConnectionError((error) => {
        errors.push(error);
      });
      await plugin.start();
      try {
        expect(await waitUntil(() => errors.length > 0)).toBe(true);
        expect(plugin.isRunning).toBe(false);
        expect(errors[0]).toBeInstanceOf(LicenseTerminalLimitError);
      } finally {
        await plugin.close();
      }
    });
  });
});
