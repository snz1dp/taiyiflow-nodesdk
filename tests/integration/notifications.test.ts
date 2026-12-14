// Node-original cases: the Python SDK has no real-platform test for plan 8.3 #13.
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import {
  DigitalWorker,
  WorkerAuth,
  WorkerIdentity,
  type DigitalWorkerInit,
  type WorkerHook,
} from "../../src/index.js";
import { createWorkspace, removeWorkspace, waitUntil, workerSettings } from "./support/agent.js";
import { envValue, hasEnv, timeBudgetMs } from "./support/env.js";

const REQUIRED = ["TAIYIFLOW_BASE_URL", "TAIYIFLOW_API_KEY"] as const;
const HANDSHAKE_PATH = "/api/v1/agents/client/websocket";
const FETCH_EVENT = "notification.fetch_recent";
const RECENT_EVENT = "notification.recent";
const ERROR_EVENT = "connection.error";
const ACK_EVENT = "notification.ack";

interface Frame {
  readonly url: string;
  readonly body: Readonly<Record<string, unknown>> | undefined;
}

interface SentFrame extends Frame {
  readonly receivedBefore: number;
}

interface SocketTap {
  readonly sent: SentFrame[];
  readonly received: Frame[];
  readonly sockets: WebSocket[];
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

function isEvent(frame: Frame, event: string): boolean {
  return frame.body?.["event"] === event;
}

/** Mirrors the plugin's own rule: a delivery without `ack_at` is still unacknowledged. */
function isUnacked(item: Readonly<Record<string, unknown>>): boolean {
  return (
    textField(item, "delivery_id") !== undefined &&
    textField(item["delivery"], "ack_at") === undefined
  );
}

/** Observes every `ws` frame the SDK exchanges, without touching the SDK itself. */
function tapSockets(): SocketTap {
  const sent: SentFrame[] = [];
  const received: Frame[] = [];
  const sockets: WebSocket[] = [];
  const tapped = new WeakSet<WebSocket>();
  const original = WebSocket.prototype.send;
  const parse = (text: string): Frame["body"] => {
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
      sockets.push(this);
      this.on("message", (raw) => {
        received.push({ url: this.url, body: parse(raw.toString()) });
      });
    }
    sent.push({ url: this.url, body: parse(String(data)), receivedBefore: received.length });
    return original.call(this, data, options, callback);
  });
  return { sent, received, sockets, restore: () => spy.mockRestore() };
}

function fetchRequests(tap: SocketTap): SentFrame[] {
  return tap.sent.filter((frame) => isEvent(frame, FETCH_EVENT));
}

function after(tap: SocketTap, request: SentFrame, event: string): Frame[] {
  return tap.received.slice(request.receivedBefore).filter((frame) => isEvent(frame, event));
}

function itemsOf(reply: Frame | undefined): Readonly<Record<string, unknown>>[] {
  const items = record(reply?.body?.["payload"])?.["notifications"];
  return Array.isArray(items) ? items.map((item) => record(item) ?? {}) : [];
}

function unackedDeliveries(reply: Frame): number {
  return itemsOf(reply).filter((item) => isUnacked(item)).length;
}

function acksAfter(tap: SocketTap, request: SentFrame): number {
  return tap.sent.slice(tap.sent.indexOf(request)).filter((frame) => isEvent(frame, ACK_EVENT))
    .length;
}

// The worker joins with the agentbot credential, and the inbox it replays belongs to that principal.
function baseUrl(): string {
  return workerSettings().baseUrl;
}

function apiKey(): string {
  return workerSettings().apiKey;
}

describe("8.3 #13 reconnect notification replay returns only unacknowledged notifications", () => {
  describe.runIf(hasEnv(...REQUIRED))("on the acceptance platform", () => {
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
        auth: WorkerAuth.apiKey(apiKey()),
        workspace,
        identity: new WorkerIdentity(
          envValue("TAIYIFLOW_IT_WORKER_ID") ?? "taiyiflow-it-notifications",
          "taiyiflow-it-notifications",
        ),
        identityValidator: { validate: () => undefined },
        clientId: `it-notifications-${randomUUID()}`,
        enableBuiltinTools: false,
        ...init,
        workerHooks: hooks,
      });
      workers.push(worker);
      return worker;
    }

    /** Waits until every request so far has its reply, so no page chain is still in flight. */
    async function settled(tap: SocketTap): Promise<boolean> {
      return waitUntil(
        () =>
          fetchRequests(tap).length > 0 &&
          fetchRequests(tap).every((request) => after(tap, request, RECENT_EVENT).length >= 1),
        timeBudgetMs(),
      );
    }

    // Derived from Python test_collaboration.py::test_notification_recent_acks_only_unacked_and_dedups
    it("requests only unacknowledged unread notifications on reconnect and the platform accepts the request", async () => {
      const tap = tapSockets();
      const worker = createWorker();
      try {
        await worker.start();
        expect(await settled(tap)).toBe(true);
        const requestsBeforeDrop = fetchRequests(tap).length;

        // A dropped link: the client side terminates the socket, as a network loss would.
        tap.sockets.find((socket) => socket.url.includes(HANDSHAKE_PATH))?.terminate();

        const reconnected = await waitUntil(() => {
          const request = fetchRequests(tap)[requestsBeforeDrop];
          return (
            worker.isConnected &&
            request !== undefined &&
            after(tap, request, RECENT_EVENT).length >= 1
          );
        }, timeBudgetMs());
        expect(reconnected).toBe(true);

        const request = fetchRequests(tap)[requestsBeforeDrop] as SentFrame;
        expect(request.body?.["type"]).toBe("collaboration");
        const payload = record(request.body?.["payload"]);
        expect(payload?.["unacked_only"]).toBe(true);
        expect(payload?.["unread_only"]).toBe(true);
        expect(payload?.["limit"]).toBe(50);
        expect(payload === undefined || !("cursor" in payload)).toBe(true);
        expect(after(tap, request, ERROR_EVENT)).toHaveLength(0);
        const reply = after(tap, request, RECENT_EVENT)[0];
        expect(Array.isArray(record(reply?.body?.["payload"])?.["notifications"])).toBe(true);
      } finally {
        tap.restore();
      }
    });

    // Derived from Python test_collaboration.py::test_notification_recent_acks_only_unacked_and_dedups.
    // An agentbot credential is admitted to REST only on a path whitelist that excludes the
    // notification inbox, so the evidence is read from the replay frames themselves.
    it("does not hand an acknowledged notification to onNotification again after a reconnect", async (ctx) => {
      const clientId = `it-notifications-${randomUUID()}`;
      const tap = tapSockets();
      const firstSeen: string[] = [];
      const first = createWorker({ clientId }, [
        {
          onNotification: (delivery) => {
            firstSeen.push(textField(delivery, "delivery_id") ?? "");
          },
        },
      ]);
      try {
        await first.start();
        const answered = await waitUntil(
          () => after(tap, fetchRequests(tap)[0] as SentFrame, RECENT_EVENT)[0] !== undefined,
          Math.min(timeBudgetMs(), 30_000),
        );
        await first.close();
        const firstReply = answered
          ? (after(tap, fetchRequests(tap)[0] as SentFrame, RECENT_EVENT)[0] as Frame)
          : undefined;
        if (firstReply === undefined || unackedDeliveries(firstReply) === 0) {
          ctx.skip("needs a pre-existing unacknowledged notification for this principal");
        }
        // The first connection replays the unacknowledged deliveries and acknowledges each one
        // without marking it read.
        const acknowledgedId = firstSeen[0] ?? "";

        // Unacknowledged deliveries arrive oldest first, in the platform's cursor order.
        const expectedOrder = itemsOf(firstReply)
          .filter(
            (item) => isUnacked(item) && firstSeen.includes(textField(item, "delivery_id") ?? ""),
          )
          .sort((left, right) =>
            (textField(left, "created_at") ?? "").localeCompare(
              textField(right, "created_at") ?? "",
            ),
          )
          .map((item) => textField(item, "delivery_id") ?? "");
        if (expectedOrder.length >= 2) {
          expect(firstSeen.filter((id) => expectedOrder.includes(id))).toEqual(expectedOrder);
        }

        // A fresh instance: the first connection's in-memory dedupe must not mask a redelivery.
        const requestsBeforeRestart = fetchRequests(tap).length;
        const secondSeen: string[] = [];
        const second = createWorker({ clientId }, [
          {
            onNotification: (delivery) => {
              secondSeen.push(textField(delivery, "delivery_id") ?? "");
            },
          },
        ]);
        await second.start();
        const replayDone = await waitUntil(() => {
          const request = fetchRequests(tap)[requestsBeforeRestart];
          if (request === undefined) {
            return false;
          }
          const reply = after(tap, request, RECENT_EVENT)[0];
          return reply !== undefined && acksAfter(tap, request) >= unackedDeliveries(reply);
        }, timeBudgetMs());
        expect(replayDone).toBe(true);

        const reply = after(
          tap,
          fetchRequests(tap)[requestsBeforeRestart] as SentFrame,
          RECENT_EVENT,
        )[0];
        expect(itemsOf(reply).map((item) => textField(item, "delivery_id"))).not.toContain(
          acknowledgedId,
        );
        expect(secondSeen).not.toContain(acknowledgedId);
      } finally {
        tap.restore();
      }
    });
  });
});
