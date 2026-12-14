// Node-original cases: the Python SDK has no real-platform test for plan 8.3 #10.
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import {
  AgentSession,
  ApiError,
  CollaborationTaskClient,
  ConfigurationError,
  type ChatRequest,
  DigitalWorker,
  NoticeCreate,
  NotificationPolicy,
  PRINCIPAL_CREDENTIAL_HEADER,
  PrincipalClient,
  RestClient,
  TaskExecutionState,
  TaskResultReconciler,
  TodoDispatchRegistry,
  TodoCreate,
  WorkerAuth,
  WorkerIdentity,
  type DigitalWorkerInit,
  type Payload,
  type WorkerHook,
} from "../../src/index.js";
import { createWorkspace, removeWorkspace, waitUntil } from "./support/agent.js";
import { envValue, hasEnv, requiredEnv, timeBudgetMs } from "./support/env.js";

const REQUIRED = [
  "TAIYIFLOW_BASE_URL",
  "TAIYIFLOW_API_KEY",
  "TAIYIFLOW_IT_PRINCIPAL_CREDENTIAL",
] as const;
const CONFIG_PATH = "/api/v1/config";
const HANDSHAKE_PATH = "/api/v1/agents/client/websocket";
const TODO_PROMPT = "请只回复 ok。";
const LOCAL_TERMINAL: readonly string[] = [
  TaskExecutionState.SUCCESS,
  TaskExecutionState.FAILED,
  TaskExecutionState.TIMEOUT,
  TaskExecutionState.CANCELLED,
];
const PLATFORM_TERMINAL: readonly string[] = [
  "success",
  "failed",
  "timeout",
  "cancelled",
  "offline",
];
type PlatformRecord = Awaited<ReturnType<ConstructorParameters<typeof TaskResultReconciler>[0]>>;

interface SentFrame {
  readonly url: string;
  readonly body: Readonly<Record<string, unknown>> | undefined;
  readonly receivedBefore: number;
}

interface SocketTap {
  readonly sent: SentFrame[];
  readonly received: {
    readonly url: string;
    readonly body: Readonly<Record<string, unknown>> | undefined;
  }[];
  restore(): void;
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function textField(value: unknown, field: string): string | undefined {
  const item = record(value)?.[field];
  return typeof item === "string" ? item : undefined;
}

/** Observes every `ws` frame the SDK exchanges, without touching the SDK itself. */
function tapSockets(): SocketTap {
  const sent: SentFrame[] = [];
  const received: SocketTap["received"] = [];
  const tapped = new WeakSet<WebSocket>();
  const original = WebSocket.prototype.send;
  const parse = (text: string): SentFrame["body"] => {
    try {
      return record(JSON.parse(text));
    } catch {
      return undefined;
    }
  };
  const spy = vi.spyOn(WebSocket.prototype, "send").mockImplementation(function (
    this: WebSocket,
    data,
    options,
    callback,
  ) {
    if (!tapped.has(this)) {
      tapped.add(this);
      this.on("message", (raw) => {
        received.push({ url: this.url, body: parse(raw.toString()) });
      });
    }
    sent.push({ url: this.url, body: parse(String(data)), receivedBefore: received.length });
    return original.call(this, data, options, callback);
  });
  return { sent, received, restore: () => spy.mockRestore() };
}

function raisedBy(operation: Promise<unknown>): Promise<unknown> {
  return operation.then(
    () => undefined,
    (error: unknown) => error,
  );
}

function baseUrl(): string {
  return requiredEnv("TAIYIFLOW_BASE_URL");
}

function apiKey(): string {
  return requiredEnv("TAIYIFLOW_API_KEY");
}

function credential(): string {
  return requiredEnv("TAIYIFLOW_IT_PRINCIPAL_CREDENTIAL");
}

function principalAuth(): WorkerAuth {
  return WorkerAuth.apiKey(apiKey()).withPrincipalCredential(credential());
}

/** Equality as a boolean so a failed assertion never prints a credential. */
function same(actual: string | null | undefined, expected: string): boolean {
  return actual === expected;
}

describe("8.3 #10 principal credential, todo dispatch, notification callback and reconciliation", () => {
  describe.runIf(hasEnv(...REQUIRED))("with a principal credential", () => {
    const workers: DigitalWorker[] = [];
    const workspaces: string[] = [];

    afterEach(async () => {
      for (const worker of workers.splice(0)) {
        await worker.close();
      }
      for (const workspace of workspaces.splice(0)) {
        removeWorkspace(workspace);
      }
    });

    function createWorker(init: Partial<DigitalWorkerInit> = {}, hooks: WorkerHook[] = []) {
      const workspace = createWorkspace();
      workspaces.push(workspace);
      const worker = new DigitalWorker({
        baseUrl: baseUrl(),
        auth: principalAuth(),
        workspace,
        identity: new WorkerIdentity(
          envValue("TAIYIFLOW_IT_WORKER_ID") ?? "taiyiflow-it-principal",
          "taiyiflow-it-principal",
        ),
        identityValidator: { validate: () => undefined },
        clientId: `it-principal-worker-${randomUUID()}`,
        enableBuiltinTools: false,
        ...init,
        workerHooks: hooks,
      });
      workers.push(worker);
      return worker;
    }

    // Derived from Python test_worker_principal.py::test_principal_credential_header_merges_with_explicit_headers
    it("sends the principal credential only in its own header and the platform accepts it", async () => {
      const auth = principalAuth();
      const seen: { readonly authorization: string | null; readonly principal: string | null }[] =
        [];
      const rest = new RestClient(baseUrl(), {
        accessToken: () => auth.accessToken(),
        credentialHeaders: auth.principalCredentialHeaders(),
        fetch: (input, init) => {
          const headers = new Headers(init?.headers);
          seen.push({
            authorization: headers.get("authorization"),
            principal: headers.get(PRINCIPAL_CREDENTIAL_HEADER),
          });
          return fetch(input, init);
        },
        timeoutMs: Math.min(timeBudgetMs(), 30_000),
      });
      try {
        const config: unknown = await rest.get(CONFIG_PATH);

        expect(seen).toHaveLength(1);
        expect(Object.keys(auth.principalCredentialHeaders())).toEqual([
          PRINCIPAL_CREDENTIAL_HEADER,
        ]);
        expect(same(seen[0]?.principal, credential())).toBe(true);
        expect(same(seen[0]?.authorization, `Bearer ${apiKey()}`)).toBe(true);
        expect(seen[0]?.authorization?.includes(credential()) ?? false).toBe(false);
        expect(typeof config === "object" && config !== null).toBe(true);
      } finally {
        rest.close();
      }
    });

    // Derived from Python test_worker_principal.py::test_principal_credential_cannot_call_the_principals_api
    it("keeps the credential out of the error when the platform refuses a non-whitelisted path", async () => {
      const auth = principalAuth();
      const rest = new RestClient(baseUrl(), {
        accessToken: () => auth.accessToken(),
        credentialHeaders: auth.principalCredentialHeaders(),
        timeoutMs: Math.min(timeBudgetMs(), 30_000),
      });
      try {
        const raised = await raisedBy(new PrincipalClient(rest).getNotificationPolicy("self"));

        expect(raised).toBeInstanceOf(ApiError);
        const error = raised as ApiError;
        expect(error.status).toBe(403);
        expect(`${error.message}${JSON.stringify(error.detail)}`).not.toContain(credential());
      } finally {
        rest.close();
      }
    });

    // Derived from Python test_worker_principal.py::test_principal_credential_cannot_call_the_principals_api
    it("refuses the principals API locally without sending any request", async () => {
      let requests = 0;
      const worker = createWorker({
        fetch: (input, init) => {
          requests += 1;
          return fetch(input, init);
        },
      });
      const attempts = [
        worker.dispatchTodo(new TodoCreate({ targetPrincipalId: "principal-b", prompt: "hi" })),
        worker.sendNotice(new NoticeCreate({ targetPrincipalId: "principal-b", text: "hi" })),
        worker.notificationPolicy("principal-b"),
        worker.updateNotificationPolicy(
          "principal-b",
          new NotificationPolicy({ channels: ["inbox"] }),
        ),
      ];

      for (const attempt of attempts) {
        const raised = await raisedBy(attempt);
        expect(raised).toBeInstanceOf(ConfigurationError);
        expect((raised as Error).message).toContain("tyac-");
        expect((raised as Error).message).not.toContain(credential());
      }
      expect(requests).toBe(0);
    });

    // Derived from Python test_worker_principal.py::test_handshake_client_type_follows_the_auth_form
    it("connects as an assistant principal and reports the principal confirmed by the platform", async () => {
      const tap = tapSockets();
      const worker = createWorker();
      try {
        await worker.start();

        const handshake = tap.sent.find((frame) => frame.url.includes(HANDSHAKE_PATH))?.url;
        expect(handshake).toBeDefined();
        expect(new URL(handshake ?? "").searchParams.get("client-type")).toBe("assistant");
        expect(worker.isConnected).toBe(true);
        expect(worker.principalId?.trim().length ?? 0).toBeGreaterThan(0);
      } finally {
        tap.restore();
      }
    });

    // Derived from Python test_worker_principal.py::test_notification_reaches_hooks_and_a_broken_hook_is_isolated
    it("forwards a notice addressed to the principal to the WorkerHook notification callback", async (ctx) => {
      const notifications: Payload[] = [];
      const worker = createWorker({}, [
        {
          onNotification: (delivery) => {
            notifications.push(delivery);
          },
        },
      ]);
      const sender = new RestClient(baseUrl(), { apiKey: apiKey() });
      try {
        await worker.start();
        const text = `taiyiflow-it-notice-${randomUUID()}`;
        const raised = await raisedBy(
          new PrincipalClient(sender).createNotice(
            new NoticeCreate({ targetPrincipalId: worker.principalId ?? "", text, intent: "info" }),
          ),
        );
        if (raised instanceof ApiError) {
          ctx.skip(`the platform refused the notice (HTTP ${raised.status})`);
        }

        const delivered = await waitUntil(
          () => notifications.some((delivery) => JSON.stringify(delivery).includes(text)),
          timeBudgetMs(),
        );
        expect(delivered).toBe(true);
        expect(
          notifications.some((delivery) => delivery["target_principal_id"] === worker.principalId),
        ).toBe(true);
      } finally {
        sender.close();
      }
    });

    // Derived from Python test_worker_principal.py::test_dispatched_todo_status_tracks_the_platform_result
    it.runIf(hasEnv("TAIYIFLOW_FLOW_ID"))(
      "executes a dispatched todo in the platform-issued child session and reports the terminal state",
      async (ctx) => {
        const flowId = requiredEnv("TAIYIFLOW_FLOW_ID");
        // The worker follows the platform's stream protocol, so the request is observed where the
        // session receives it rather than on a transport socket.
        const chats: { readonly sessionId: string; readonly request: ChatRequest }[] = [];
        const chat = AgentSession.prototype.chat;
        const chatSpy = vi.spyOn(AgentSession.prototype, "chat").mockImplementation(function (
          this: AgentSession,
          message,
          options,
        ) {
          if (typeof message !== "string") {
            chats.push({ sessionId: this.sessionId, request: message });
          }
          return chat.call(this, message, options);
        });
        const finished: {
          readonly taskKind: string;
          readonly childSessionId: string;
          readonly taskId: string;
          readonly state: TaskExecutionState;
        }[] = [];
        const worker = createWorker({ defaultFlowId: flowId }, [
          {
            onTaskFinish: (task, state) => {
              finished.push({
                taskKind: task.taskKind,
                childSessionId: task.childSessionId,
                taskId: task.taskId,
                state,
              });
            },
          },
        ]);
        const sender = new RestClient(baseUrl(), { apiKey: apiKey() });
        const tasks = new CollaborationTaskClient(sender);
        try {
          await worker.start();
          const principalId = worker.principalId ?? "";
          const created = await new PrincipalClient(sender)
            .createTodo(
              new TodoCreate({
                targetPrincipalId: principalId,
                prompt: TODO_PROMPT,
                flowId,
                requestMode: "ask",
                idempotencyKey: randomUUID(),
              }),
            )
            .then(
              (value: unknown) => value,
              (error: unknown) => error,
            );
          if (created instanceof ApiError) {
            ctx.skip(`the platform refused the todo (HTTP ${created.status})`);
          }
          const taskId = textField(created, "id");
          expect(taskId !== undefined).toBe(true);
          if (taskId === undefined) {
            throw new Error("The platform created the todo without an id");
          }

          const executed = await waitUntil(
            () => finished.some((entry) => entry.taskId === taskId),
            timeBudgetMs() + 60_000,
          );
          expect(executed).toBe(true);
          const outcome = finished.find((entry) => entry.taskId === taskId);
          expect(outcome?.taskKind).toBe("todo");
          expect(LOCAL_TERMINAL).toContain(outcome?.state);

          const sent = chats.find((entry) => entry.request.inputValue === TODO_PROMPT);
          expect(sent).toBeDefined();
          expect(same(sent?.request.principalId, principalId)).toBe(true);
          const childSessionId = outcome?.childSessionId ?? "";
          if (childSessionId) {
            expect(sent?.sessionId === childSessionId).toBe(true);
          }

          const platformRecord: PlatformRecord = (await tasks.get(taskId)) as PlatformRecord;
          const platformStatus = textField(platformRecord, "status");
          expect(PLATFORM_TERMINAL).toContain(platformStatus);
          const mismatches: string[] = [];
          const reconciler = new TaskResultReconciler(
            async (id) => (await tasks.get(id)) as PlatformRecord,
            (id) => (id === taskId ? outcome?.state : undefined),
            (_id, platform, local) => {
              mismatches.push(`${platform}/${local}`);
            },
            { dispatchRegistry: new TodoDispatchRegistry() },
          );
          await reconciler.onDelivery({
            intent: "task_result",
            payload: { task_id: taskId, status: platformStatus ?? "" },
          });
          expect(mismatches).toHaveLength(0);
        } finally {
          chatSpy.mockRestore();
          sender.close();
        }
      },
    );
  });
});
