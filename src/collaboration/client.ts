import { performance } from "node:perf_hooks";
import WebSocket from "ws";
import type { MaybePromise } from "../hooks.js";
import {
  ConfigurationError,
  LicenseTerminalLimitError,
  TransportError,
  redact,
} from "../errors.js";
import { NOOP_LOGGER, type Logger } from "../logger.js";
import { RestClient, pathSegment, type TokenProvider } from "../transport/rest.js";
import {
  ReleasePush,
  ResumeRequest,
  ScheduleCancel,
  TaskCancel,
  TaskDispatch,
  isRecord,
} from "./models.js";

export const ROLE_COLLABORATION_WORKER = "collaboration_worker";
export const ROLE_PRIMARY_CLI = "primary_cli";
export const WORKER_CAPABILITIES =
  "notification.v1,task.remote_task.v1,task.dialogue_subtask.v1,task.todo.v1," +
  "coordination.v1,agent_loop.resume.v1";
export const COLLABORATION_CLIENT_TYPES = ["text", "agentbot", "assistant"] as const;

export type CollaborationRole = typeof ROLE_COLLABORATION_WORKER | typeof ROLE_PRIMARY_CLI;
export type CollaborationClientType = (typeof COLLABORATION_CLIENT_TYPES)[number];
export type Payload = Readonly<Record<string, unknown>>;
export type PayloadHandler = (payload: Payload) => MaybePromise<void>;
export type TaskHandler = (task: TaskDispatch, signal: AbortSignal) => MaybePromise<void>;
export type TaskDispatchHandler = (task: TaskDispatch) => MaybePromise<boolean>;
export type ScheduleCancelHandler = (cancel: ScheduleCancel) => MaybePromise<void>;
export type ReleaseHandler = (push: ReleasePush) => MaybePromise<void>;
export type ResumeRequestHandler = (request: ResumeRequest) => MaybePromise<void>;
export type KickedHandler = (reason: string) => MaybePromise<void>;
export type ConnectionErrorHandler = (error: TransportError) => MaybePromise<void>;
export type ConnectionLostHandler = () => MaybePromise<void>;
export type RestPoster = (path: string, body: Payload) => MaybePromise<unknown>;

export interface CollaborationInit {
  readonly apiKey?: string;
  readonly accessToken?: TokenProvider;
  readonly role?: CollaborationRole;
  readonly clientId?: string;
  readonly deviceId?: string;
  readonly instanceId?: string;
  readonly credentialHeaders?: Readonly<Record<string, string>>;
  readonly onUnauthorized?: () => Promise<void>;
  readonly heartbeatIntervalMs?: number;
  readonly inboundSilenceTimeoutMs?: number;
  readonly reconnectDelayMs?: number;
  readonly maxReconnectDelayMs?: number;
  readonly connectTimeoutMs?: number;
  readonly maxDispatchVersions?: number;
  readonly clientType?: CollaborationClientType;
  readonly deviceName?: string;
  readonly restPoster?: RestPoster;
  readonly logger?: Logger;
}

const RECENT_PAGE_SIZE = 20;
// Java paginates without a cap; a backend that keeps returning full pages must not spin here.
const RECENT_PAGE_ROUNDS = 50;
// Recent pages arrive oldest-first, so one page would miss the newest unread deliveries.
const MAX_NOTIFICATION_PAGES = 20;
const ACK_REST_TIMEOUT_MS = 10_000;
const DEDUPE_LIMIT = 1000;
const MAX_CAUSE_DEPTH = 10;
const STATUS_PATTERN = /(?:status code|response code|HTTP\/)\s*(\d{3})/i;
const IGNORED_TUNNEL_EVENTS = new Set([
  "agent_loop.persistence_activate",
  "agent_loop.persistence_active",
  "agent_loop.event",
]);

/**
 * Reports only the outermost error class name and an HTTP status code; messages, URLs and
 * headers may carry credentials and never enter the summary.
 */
export function connectionErrorSummary(error: unknown): string {
  const name = error instanceof Error ? error.name : typeof error;
  let cause: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && cause !== undefined && cause !== null; depth++) {
    const match = STATUS_PATTERN.exec(String(cause));
    if (match) {
      return `${name} (HTTP ${match[1]})`;
    }
    const status = statusOf(cause);
    if (status !== undefined) {
      return `${name} (HTTP ${status})`;
    }
    cause = (cause as { cause?: unknown })?.cause;
  }
  return name;
}

function statusOf(value: unknown): number | undefined {
  for (const key of ["status", "statusCode", "status_code"]) {
    const status = (value as Record<string, unknown> | null | undefined)?.[key];
    if (typeof status === "number") {
      return status;
    }
  }
  return undefined;
}

/**
 * The optional collaboration link. Nothing connects until `start()` is called; the socket
 * lives at `/api/v1/agents/client/websocket` and carries `{type, event, payload}` envelopes.
 */
export class CollaborationPlugin {
  private readonly baseUrl: string;
  private readonly accessToken: TokenProvider;
  private readonly role: CollaborationRole;
  private readonly clientId: string;
  private readonly deviceId: string;
  private readonly instanceId: string;
  private readonly clientType: CollaborationClientType;
  private readonly deviceName: string;
  private readonly credentialHeaders: Record<string, string>;
  private readonly onUnauthorized?: () => Promise<void>;
  private readonly heartbeatIntervalMs: number;
  private readonly inboundSilenceTimeoutMs: number;
  private readonly reconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly connectTimeoutMs: number;
  private readonly maxDispatchVersions: number;
  private readonly restPoster: RestPoster | undefined;
  private readonly logger: Logger;
  private readonly lifetime = new AbortController();
  private link = new AbortController();
  private cleaned = false;
  private principalIdValue: string | undefined;
  private lastConnectionErrorValue: string | undefined;
  private readSyncSeen = false;
  private runningValue = false;
  private closed = false;
  private connected = false;
  private socket: WebSocket | undefined;
  private runner: Promise<void> | undefined;
  private heartbeat: Promise<void> | undefined;
  private readonly tasks = new Set<Promise<void>>();
  private inbound: Promise<void> = Promise.resolve();
  private readonly dispatchVersions = new Map<string, number>();
  private readonly seenNotifications = new Set<string>();
  private readonly seenResumeNotifications = new Set<string>();
  private readonly ackedResumeNotifications = new Set<string>();
  private readonly seenScheduleCancelRequests = new Set<string>();
  private readonly recentPages = new Map<string, number>();
  private readonly checkpointVersions = new Map<string, number>();
  private ackRest: RestClient | undefined;
  private notificationReplayLimit = 50;
  private notificationReplayCursor: string | undefined;
  private notificationReplayPages = 0;
  private sessionIdValue = "";
  private lastInbound = 0;
  private lastInboundWall = 0;
  private reconnectAttempts = 0;
  private taskHandler: TaskHandler | undefined;
  private taskDispatchHandler: TaskDispatchHandler | undefined;
  private taskCancelHandler: PayloadHandler | undefined;
  private scheduleCancelHandler: ScheduleCancelHandler | undefined;
  private taskSnapshotHandler: PayloadHandler | undefined;
  private releaseHandler: ReleaseHandler | undefined;
  private notificationHandler: PayloadHandler | undefined;
  private resumeRequestedHandler: ResumeRequestHandler | undefined;
  private checkpointStateHandler: PayloadHandler | undefined;
  private originAvailableHandler: PayloadHandler | undefined;
  private connectionReadyHandler: PayloadHandler | undefined;
  private kickedHandler: KickedHandler | undefined;
  private connectionErrorHandler: ConnectionErrorHandler | undefined;
  private connectionLostHandler: ConnectionLostHandler | undefined;

  constructor(baseUrl: string, init: CollaborationInit = {}) {
    const role = init.role ?? ROLE_COLLABORATION_WORKER;
    const clientType = init.clientType ?? "text";
    const heartbeatIntervalMs = init.heartbeatIntervalMs ?? 30_000;
    const inboundSilenceTimeoutMs = init.inboundSilenceTimeoutMs ?? 90_000;
    const reconnectDelayMs = init.reconnectDelayMs ?? 5_000;
    const maxReconnectDelayMs = init.maxReconnectDelayMs ?? 60_000;
    const connectTimeoutMs = init.connectTimeoutMs ?? 10_000;
    const maxDispatchVersions = init.maxDispatchVersions ?? 4_096;
    const clientId = init.clientId ?? "";
    const deviceId = init.deviceId ?? "";
    const instanceId = init.instanceId ?? "";
    const deviceName = init.deviceName ?? "";
    if (deviceName && !deviceName.trim()) {
      throw new ConfigurationError("device_name must not be blank when provided");
    }
    if (!COLLABORATION_CLIENT_TYPES.includes(clientType)) {
      throw new ConfigurationError("Unsupported collaboration client_type");
    }
    if (init.accessToken === undefined && init.apiKey === undefined) {
      throw new ConfigurationError("api_key or access_token is required");
    }
    if (role !== ROLE_COLLABORATION_WORKER && role !== ROLE_PRIMARY_CLI) {
      throw new ConfigurationError("Unsupported collaboration role");
    }
    if (!clientId.trim() && !deviceId.trim()) {
      throw new ConfigurationError("client_id or device_id is required");
    }
    if (role === ROLE_PRIMARY_CLI && !instanceId.trim()) {
      throw new ConfigurationError("instance_id is required for primary_cli");
    }
    if (!(heartbeatIntervalMs > 0) || !(heartbeatIntervalMs < inboundSilenceTimeoutMs)) {
      throw new ConfigurationError(
        "Inbound silence timeout must be greater than heartbeat interval",
      );
    }
    if (![reconnectDelayMs, maxReconnectDelayMs, connectTimeoutMs].every((value) => value > 0)) {
      throw new ConfigurationError("Collaboration timeouts must be positive");
    }
    if (!(maxDispatchVersions > 0)) {
      throw new ConfigurationError("max_dispatch_versions must be positive");
    }
    const apiKey = init.apiKey;
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.accessToken = init.accessToken ?? ((): string => apiKey ?? "");
    this.role = role;
    this.clientId = clientId;
    this.deviceId = deviceId;
    this.instanceId = instanceId;
    this.clientType = clientType;
    this.deviceName = deviceName;
    this.credentialHeaders = { ...init.credentialHeaders };
    this.onUnauthorized = init.onUnauthorized;
    this.heartbeatIntervalMs = heartbeatIntervalMs;
    this.inboundSilenceTimeoutMs = inboundSilenceTimeoutMs;
    this.reconnectDelayMs = reconnectDelayMs;
    this.maxReconnectDelayMs = maxReconnectDelayMs;
    this.connectTimeoutMs = connectTimeoutMs;
    this.maxDispatchVersions = maxDispatchVersions;
    this.restPoster = init.restPoster;
    this.logger = init.logger ?? NOOP_LOGGER;
  }

  /** True once the platform answered the handshake with `connection.ready`. */
  get isConnected(): boolean {
    return this.connected;
  }

  get isRunning(): boolean {
    return this.runningValue;
  }

  /** The principal the platform confirmed in `connection.ready`. */
  get principalId(): string | undefined {
    return this.principalIdValue;
  }

  get lastConnectionError(): string | undefined {
    return this.lastConnectionErrorValue;
  }

  /** UTC time of the last connect success or inbound frame; undefined before the first one. */
  get lastHeartbeatAt(): string | undefined {
    return this.lastInboundWall ? new Date(this.lastInboundWall).toISOString() : undefined;
  }

  get taskCount(): number {
    return this.tasks.size;
  }

  /** Background task handler; the signal aborts when the plugin closes. */
  onTask(handler: TaskHandler): this {
    this.taskHandler = handler;
    this.taskDispatchHandler = undefined;
    return this;
  }

  /** Replaces the background handler; return true once the task is accepted. */
  onTaskDispatch(handler: TaskDispatchHandler): this {
    this.taskDispatchHandler = handler;
    this.taskHandler = undefined;
    return this;
  }

  onTaskCancel(handler: (cancel: TaskCancel) => MaybePromise<void>): this {
    this.taskCancelHandler = (payload) => awaited(handler(TaskCancel.fromPayload(payload)));
    return this;
  }

  onScheduleCancel(handler: ScheduleCancelHandler): this {
    this.scheduleCancelHandler = handler;
    return this;
  }

  onTaskSnapshot(handler: PayloadHandler): this {
    this.taskSnapshotHandler = handler;
    return this;
  }

  onRelease(handler: ReleaseHandler): this {
    this.releaseHandler = handler;
    return this;
  }

  /** Handles notification.v1 deliveries; each delivery is acknowledged automatically. */
  onNotification(handler: PayloadHandler): this {
    this.notificationHandler = handler;
    return this;
  }

  onResumeRequested(handler: ResumeRequestHandler): this {
    this.resumeRequestedHandler = handler;
    return this;
  }

  onCheckpointState(handler: PayloadHandler): this {
    this.checkpointStateHandler = handler;
    return this;
  }

  onOriginAvailable(handler: PayloadHandler): this {
    this.originAvailableHandler = handler;
    return this;
  }

  onConnectionReady(handler: PayloadHandler): this {
    this.connectionReadyHandler = handler;
    return this;
  }

  onKicked(handler: KickedHandler): this {
    this.kickedHandler = handler;
    return this;
  }

  /** Handles `connection.error` refusals; a license terminal limit also stops reconnecting. */
  onConnectionError(handler: ConnectionErrorHandler): this {
    this.connectionErrorHandler = handler;
    return this;
  }

  /** Observes established connections dropping; fires once per lost connection. */
  onConnectionLost(handler: ConnectionLostHandler): this {
    this.connectionLostHandler = handler;
    return this;
  }

  async start(): Promise<void> {
    if (this.closed) {
      throw new ConfigurationError("Collaboration plugin is closed");
    }
    if (this.runningValue) {
      return;
    }
    this.runningValue = true;
    // Only the monotonic silence clock is seeded; no frame has arrived yet.
    this.lastInbound = performance.now();
    this.runner = this.run().catch((error: unknown) =>
      this.logger.warn("Collaboration runner failed", { error: redact(error) }),
    );
    this.heartbeat = this.heartbeatLoop().catch((error: unknown) =>
      this.logger.warn("Collaboration heartbeat failed", { error: redact(error) }),
    );
  }

  /** Stops reconnecting, closes the socket and aborts background tasks; safe to call twice. */
  async close(): Promise<void> {
    if (this.cleaned) {
      return;
    }
    this.cleaned = true;
    this.closed = true;
    this.runningValue = false;
    this.connected = false;
    const ackRest = this.ackRest;
    this.ackRest = undefined;
    ackRest?.close();
    const socket = this.socket;
    this.socket = undefined;
    if (socket) {
      closeSocket(socket);
    }
    this.lifetime.abort();
    await Promise.allSettled([this.runner, this.heartbeat]);
    this.runner = undefined;
    this.heartbeat = undefined;
    this.tasks.clear();
  }

  async sendSessionUpdate(sessionId: string | undefined): Promise<boolean> {
    this.sessionIdValue = sessionId ?? "";
    if (!this.connected) {
      return false;
    }
    return this.send("session.update", { session_id: this.sessionIdValue });
  }

  /** Requests unread recent notifications; the platform chains replies along `next_cursor`. */
  async fetchRecentNotifications(limit: number, cursor?: string): Promise<boolean> {
    if (!(limit >= 1 && limit <= 100)) {
      throw new RangeError("limit must be within 1..100");
    }
    this.notificationReplayPages = 0;
    return this.requestNotificationPage(limit, cursor);
  }

  async markNotificationRead(deliveryId: string): Promise<boolean> {
    if (!deliveryId.trim()) {
      throw new RangeError("delivery_id is required");
    }
    return this.send("notification.read", { delivery_id: deliveryId });
  }

  /**
   * Acknowledges a resume notification over REST first and over the socket as a fallback.
   * The platform redelivers the same notification until one channel settles.
   */
  async sendResumeNotificationAck(
    notificationId: string,
    checkpointId: string,
    checkpointVersion: number,
    result?: string,
  ): Promise<boolean> {
    if (!notificationId.trim() || !checkpointId.trim()) {
      throw new RangeError("notification_id and checkpoint_id are required");
    }
    let settled = await this.postResumeNotificationAck(
      notificationId,
      checkpointId,
      checkpointVersion,
    );
    if (!settled) {
      const payload: Record<string, unknown> = {
        notification_id: notificationId,
        checkpoint_id: checkpointId,
        checkpoint_version: checkpointVersion,
      };
      if (result?.trim()) {
        payload["result"] = result;
      }
      settled = await this.send("agent_loop.resume_notification_ack", payload);
    }
    if (settled) {
      this.claim(this.ackedResumeNotifications, notificationId);
    }
    return settled;
  }

  private async postResumeNotificationAck(
    notificationId: string,
    checkpointId: string,
    checkpointVersion: number,
  ): Promise<boolean> {
    const body: Record<string, unknown> = {
      notification_id: notificationId,
      checkpoint_version: checkpointVersion,
    };
    if (this.clientId.trim()) {
      body["client_id"] = this.clientId;
    }
    if (this.deviceId.trim()) {
      body["device_id"] = this.deviceId;
    }
    const path = `/api/v1/run/checkpoints/${pathSegment(checkpointId)}/resume-notification-ack`;
    try {
      if (this.restPoster) {
        await this.restPoster(path, body);
      } else {
        this.ackRest ??= new RestClient(this.baseUrl, {
          accessToken: this.accessToken,
          timeoutMs: ACK_REST_TIMEOUT_MS,
          credentialHeaders: this.credentialHeaders,
        });
        await this.ackRest.post(path, body);
      }
    } catch (error) {
      this.logger.debug("Resume notification ack REST failed; falling back to WS", {
        error: redact(error),
      });
      return false;
    }
    return true;
  }

  async sendTaskAck(taskId: string, expectedVersion?: number): Promise<boolean> {
    return this.sendTaskEnvelope("task.ack", taskId, expectedVersion);
  }

  async sendTaskResult(
    taskId: string,
    result: unknown,
    expectedVersion?: number,
  ): Promise<boolean> {
    return this.sendTaskEnvelope("task.result", taskId, expectedVersion, { result });
  }

  async sendTaskError(taskId: string, error: string, expectedVersion?: number): Promise<boolean> {
    return this.sendTaskEnvelope("task.error", taskId, expectedVersion, { error: redact(error) });
  }

  /**
   * Rejects when the socket is absent, so terminal confirmations are never dropped silently
   * and callers can enter their report-unknown compensation path.
   */
  async sendTaskStatus(
    taskId: string,
    status: string,
    expectedVersion?: number,
    statusPayload?: Payload,
  ): Promise<boolean> {
    if (!this.socket) {
      throw new TransportError("Collaboration WS not connected; task.status undeliverable");
    }
    const values: Record<string, unknown> = { status };
    if (statusPayload) {
      values["status_payload"] = statusPayload;
    }
    return this.sendTaskEnvelope("task.status", taskId, expectedVersion, values);
  }

  async sendScheduleAck(scheduleId: string, runRecordId: string): Promise<boolean> {
    return this.sendScheduleEnvelope("task.ack", scheduleId, runRecordId);
  }

  async sendScheduleStatus(
    scheduleId: string,
    runRecordId: string,
    status: string,
    init: { durationMs?: number; cancelRequestId?: string } = {},
  ): Promise<boolean> {
    const values: Record<string, unknown> = { status };
    if (init.durationMs !== undefined && init.durationMs > 0) {
      values["duration_ms"] = init.durationMs;
    }
    if (init.cancelRequestId) {
      values["cancel_request_id"] = init.cancelRequestId;
    }
    return this.sendScheduleEnvelope("task.status", scheduleId, runRecordId, values);
  }

  async sendScheduleResult(
    scheduleId: string,
    runRecordId: string,
    result: unknown,
  ): Promise<boolean> {
    return this.sendScheduleEnvelope("task.result", scheduleId, runRecordId, { result });
  }

  async sendScheduleError(
    scheduleId: string,
    runRecordId: string,
    error: string,
  ): Promise<boolean> {
    return this.sendScheduleEnvelope("task.error", scheduleId, runRecordId, {
      error: redact(error),
    });
  }

  /** The delay before the given reconnect attempt, jittered between half the ceiling and the ceiling. */
  reconnectDelay(attempt: number): number {
    const ceiling = Math.min(
      this.maxReconnectDelayMs,
      this.reconnectDelayMs * (1 << Math.min(Math.max(attempt, 0), 4)),
    );
    return ceiling / 2 + Math.random() * (ceiling / 2);
  }

  private async sendTaskEnvelope(
    event: string,
    taskId: string,
    expectedVersion: number | undefined,
    values: Record<string, unknown> = {},
  ): Promise<boolean> {
    return this.send(event, { task_id: taskId, ...values, expected_version: expectedVersion });
  }

  // The backend requires task_id on every task.* event; a schedule run has no task id,
  // so run_record_id stands in.
  private sendScheduleEnvelope(
    event: string,
    scheduleId: string,
    runRecordId: string,
    values: Record<string, unknown> = {},
  ): Promise<boolean> {
    return this.send(event, {
      schedule_id: scheduleId,
      run_record_id: runRecordId,
      task_type: "schedule",
      task_id: runRecordId,
      ...values,
    });
  }

  private send(event: string, payload: Record<string, unknown>): Promise<boolean> {
    const socket = this.socket;
    if (!socket || !this.runningValue) {
      return Promise.resolve(false);
    }
    const envelope = JSON.stringify({
      type: this.role === ROLE_PRIMARY_CLI ? ROLE_PRIMARY_CLI : "collaboration",
      event,
      payload,
    });
    return new Promise((resolve) => {
      try {
        socket.send(envelope, (error) => {
          if (error) {
            this.logger.warn("Failed to send collaboration event", {
              event,
              error: redact(error),
            });
          }
          resolve(!error);
        });
      } catch (error) {
        this.logger.warn("Failed to send collaboration event", { event, error: redact(error) });
        resolve(false);
      }
    });
  }

  private buildWebSocketUrl(): string {
    const parsed = new URL(this.baseUrl.includes("://") ? this.baseUrl : `wss://${this.baseUrl}`);
    const scheme = { "http:": "ws:", "https:": "wss:" }[parsed.protocol] ?? parsed.protocol;
    if (scheme !== "ws:" && scheme !== "wss:") {
      throw new ConfigurationError("base_url must use HTTP(S) or WS(S)");
    }
    const query: Record<string, string> = {
      "client-id": this.clientId,
      "device-id": this.deviceId,
      "connection-role": this.role,
      "device-type": "node",
      "client-type": this.clientType,
      "instance-id": this.instanceId,
      "device-name": this.deviceName,
    };
    if (this.role === ROLE_COLLABORATION_WORKER) {
      query["capabilities"] = WORKER_CAPABILITIES;
    }
    const search = new URLSearchParams(
      Object.entries(query).filter(([, value]) => value),
    ).toString();
    return `${scheme}//${parsed.host}${parsed.pathname.replace(/\/+$/, "")}/api/v1/agents/client/websocket${search ? `?${search}` : ""}`;
  }

  private async run(): Promise<void> {
    while (this.runningValue) {
      this.link = new AbortController();
      let socket: WebSocket | undefined;
      try {
        // The token is read on every connection so a reconnect never reuses a stale credential.
        const token = ((await this.accessToken()) ?? "").trim();
        const headers: Record<string, string> = { ...this.credentialHeaders };
        if (token && !hasHeader(headers, "authorization")) {
          headers["Authorization"] = `Bearer ${token}`;
        }
        socket = new WebSocket(this.buildWebSocketUrl(), {
          headers,
          handshakeTimeout: this.connectTimeoutMs,
        });
        // Frames sent with the handshake can arrive before the read loop attaches.
        const early: string[] = [];
        const onEarly = (data: WebSocket.RawData, isBinary: boolean): void => {
          if (!isBinary) {
            early.push(data.toString());
          }
        };
        socket.on("message", onEarly);
        await this.open(socket);
        socket.off("message", onEarly);
        if (!this.runningValue) {
          closeSocket(socket);
          break;
        }
        this.socket = socket;
        this.touchInbound();
        await this.read(socket, early);
      } catch (error) {
        if (this.runningValue) {
          this.logger.warn("Collaboration connection failed", { error: redact(error) });
          this.lastConnectionErrorValue = connectionErrorSummary(error);
          await this.refreshRejectedHandshake(error);
        }
      } finally {
        const wasConnected = this.connected;
        this.connected = false;
        if (this.socket === socket) {
          this.socket = undefined;
          if (socket) {
            closeSocket(socket);
          }
        }
        if (wasConnected) {
          await this.notifyConnectionLost();
        }
      }
      if (this.runningValue) {
        const delay = this.reconnectDelay(this.reconnectAttempts);
        this.reconnectAttempts += 1;
        await sleep(delay, this.lifetime.signal);
      }
    }
  }

  /** A 401 handshake means the token expired; refresh it before the next attempt. */
  private async refreshRejectedHandshake(error: unknown): Promise<void> {
    if (this.onUnauthorized === undefined || statusOf(error) !== 401) return;
    try {
      await this.onUnauthorized();
    } catch (refreshError) {
      this.logger.warn("Collaboration credential refresh failed", { error: redact(refreshError) });
    }
  }

  private open(socket: WebSocket): Promise<void> {
    return new Promise((resolve, reject) => {
      const finish = (settle: () => void) => {
        socket.off("open", onOpen);
        socket.off("error", onError);
        socket.off("close", onClose);
        socket.off("unexpected-response", onResponse);
        settle();
      };
      const onOpen = (): void => finish(resolve);
      const onError = (error: Error): void => finish(() => reject(error));
      const onClose = (): void =>
        finish(() => reject(new TransportError("Collaboration handshake was closed")));
      const onResponse = (_request: unknown, response: { statusCode?: number }): void =>
        finish(() => {
          const status = response.statusCode;
          reject(
            Object.assign(new TransportError(`Collaboration handshake failed (${status})`), {
              status,
            }),
          );
        });
      socket.once("open", onOpen);
      socket.once("error", onError);
      socket.once("close", onClose);
      socket.once("unexpected-response", onResponse);
    });
  }

  /**
   * Resolves when the socket closes, the link is dropped locally or the plugin closes;
   * inbound text frames are handled strictly in order, starting with `early`.
   */
  private async read(socket: WebSocket, early: readonly string[] = []): Promise<void> {
    let onMessage: (data: WebSocket.RawData, isBinary: boolean) => void = () => undefined;
    let onDone: () => void = () => undefined;
    try {
      const closed = new Promise<void>((resolve) => {
        onMessage = (data: WebSocket.RawData, isBinary: boolean): void => {
          if (isBinary) {
            return;
          }
          this.touchInbound();
          this.inbound = this.inbound
            .then(() => this.handleMessage(data.toString()))
            .catch((error: unknown) =>
              this.logger.warn("Failed to handle collaboration event", { error: redact(error) }),
            );
        };
        onDone = (): void => resolve();
        // An error is always followed by close; the handler only needs the end of the socket.
        socket.on("message", onMessage);
        socket.once("close", onDone);
        socket.once("error", onDone);
      });
      for (const frame of early) {
        onMessage(Buffer.from(frame), false);
      }
      await Promise.race([closed, aborted(this.link.signal), aborted(this.lifetime.signal)]);
    } finally {
      socket.off("message", onMessage);
      socket.off("close", onDone);
      socket.off("error", onDone);
    }
  }

  private async heartbeatLoop(): Promise<void> {
    while (this.runningValue) {
      await sleep(this.heartbeatIntervalMs, this.lifetime.signal);
      if (!this.connected) {
        continue;
      }
      if (performance.now() - this.lastInbound > this.inboundSilenceTimeoutMs) {
        this.connected = false;
        const socket = this.socket;
        if (socket) {
          this.socket = undefined;
          // Wakes the read loop before closeSocket() drops the socket's listeners.
          this.link.abort();
          closeSocket(socket, 1012, "inbound silence");
        }
        await this.notifyConnectionLost();
        continue;
      }
      await this.send("connection.ping", {});
    }
  }

  private async notifyConnectionLost(): Promise<void> {
    if (!this.connectionLostHandler) {
      return;
    }
    try {
      await this.connectionLostHandler();
    } catch (error) {
      this.logger.warn("Connection-lost observer failed", { error: redact(error) });
    }
  }

  private async handleMessage(message: string): Promise<void> {
    let envelope: unknown;
    try {
      envelope = JSON.parse(message);
    } catch (error) {
      this.logger.warn("Invalid collaboration message", { error: redact(error) });
      return;
    }
    const event = isRecord(envelope) ? envelope["event"] : undefined;
    const rawPayload = isRecord(envelope) ? envelope["payload"] : undefined;
    if (typeof event !== "string" || !isRecord(rawPayload)) {
      this.logger.warn("Invalid collaboration message", {
        error: "invalid collaboration envelope",
      });
      return;
    }
    const body = rawPayload;
    try {
      switch (event) {
        case "connection.ready":
          await this.connectionReady(body);
          break;
        case "task.dispatch":
          await this.taskDispatch(body);
          break;
        case "task.cancel":
          await this.taskCancelHandler?.(body);
          break;
        case "primary_task.dispatch":
          await this.submit(TaskDispatch.fromPayload(body, "primary"));
          break;
        case "schedule_task.dispatch":
          await this.scheduleDispatch(body);
          break;
        case "tasks.recent":
          await this.recentTasks(body);
          break;
        case "schedule_task.cancel":
          if (this.scheduleCancelHandler) {
            await this.scheduleTaskCancel(body, this.scheduleCancelHandler);
          }
          break;
        case "schedule_runs.recent":
          await this.recentScheduleRuns(body);
          break;
        case "connection.kicked": {
          const reason = String(body["reason"] ?? "Kicked by platform");
          this.closed = true;
          this.runningValue = false;
          this.connected = false;
          if (this.socket) {
            const socket = this.socket;
            this.socket = undefined;
            closeSocket(socket);
          }
          await this.kickedHandler?.(reason);
          break;
        }
        case "connection.error":
          await this.connectionError(body);
          break;
        case "release.push":
          await this.releaseHandler?.(new ReleasePush(String(body["version"] ?? ""), body));
          break;
        case "notification.deliver":
          await this.notificationDeliver(body);
          break;
        case "notification.recent":
          await this.notificationRecent(body);
          break;
        case "agent_loop.resume_requested":
          await this.resumeRequested(body);
          break;
        case "agent_loop.checkpoint_state":
          await this.checkpointState(body);
          break;
        case "agent_loop.origin_available":
          await this.originAvailableHandler?.(body);
          break;
        case "notification.read_sync":
          this.observeReadSync();
          break;
        case "connection.ping":
          await this.send("connection.pong", {});
          break;
        default:
          if (!IGNORED_TUNNEL_EVENTS.has(event)) {
            this.logger.debug("Unhandled collaboration event", { event });
          }
      }
    } catch (error) {
      if (this.lifetime.signal.aborted && error === this.lifetime.signal.reason) {
        return;
      }
      this.logger.warn("Failed to handle collaboration event", { error: redact(error) });
    }
  }

  private observeReadSync(): void {
    // Workers do not consume multi-terminal read-sync events.
    const context = { role: this.role, clientId: this.clientId, deviceId: this.deviceId };
    if (this.readSyncSeen) {
      this.logger.debug("Ignoring notification.read_sync", context);
      return;
    }
    this.readSyncSeen = true;
    this.logger.info(
      "Ignoring notification.read_sync; workers do not implement multi-terminal read-sync consumption",
      context,
    );
  }

  private async connectionError(payload: Payload): Promise<void> {
    const code = payload["error_code"];
    const message = String(payload["message"] ?? "Collaboration connection error");
    let error: TransportError;
    if (code === "license_terminal_limit") {
      error = new LicenseTerminalLimitError(message, payload);
      this.logger.warn("Collaboration connection refused by license terminal limit", {
        error: redact(message),
      });
      this.closed = true;
      this.runningValue = false;
      this.connected = false;
    } else {
      error = new TransportError(message);
      this.logger.warn("Collaboration connection error", { error: redact(message) });
    }
    await this.connectionErrorHandler?.(error);
  }

  private async connectionReady(payload: Payload): Promise<void> {
    if (this.closed) {
      return;
    }
    this.connected = true;
    this.reconnectAttempts = 0;
    this.touchInbound();
    // An absent principal_id keeps the previous value, as older backends omit it.
    const principalId = payload["principal_id"];
    if (typeof principalId === "string" && principalId.trim()) {
      this.principalIdValue = principalId;
    }
    if (this.sessionIdValue) {
      await this.sendSessionUpdate(this.sessionIdValue);
    }
    if (this.role === ROLE_COLLABORATION_WORKER) {
      await this.fetchRecent("tasks.fetch_recent");
      await this.fetchRecent("schedule_runs.fetch_recent");
    }
    await this.connectionReadyHandler?.(payload);
  }

  private async taskDispatch(payload: Payload): Promise<void> {
    if (!this.taskHandler && !this.taskDispatchHandler) {
      return;
    }
    if (
      !text(payload, "task_id") &&
      text(payload, "schedule_id") &&
      text(payload, "run_record_id")
    ) {
      await this.scheduleDispatch(payload);
      return;
    }
    const taskId = text(payload, "task_id");
    if (!taskId) {
      return;
    }
    const version = integer(payload["version"]);
    const previous = this.dispatchVersions.get(taskId);
    if (!this.acceptDispatch(taskId, version)) {
      return;
    }
    const accepted = await this.submit(TaskDispatch.fromPayload(payload, "task"));
    if (accepted) {
      const source = text(payload, "source_principal_type") || "user";
      await this.sendTaskAck(taskId, source === "user" ? undefined : version);
    } else {
      this.restoreDispatch(taskId, previous);
    }
  }

  private async scheduleDispatch(payload: Payload): Promise<void> {
    if (!this.taskHandler && !this.taskDispatchHandler) {
      return;
    }
    const scheduleId = text(payload, "schedule_id");
    const runRecordId = text(payload, "run_record_id");
    if (!scheduleId || !runRecordId) {
      return;
    }
    const key = `schedule:${runRecordId}`;
    const previous = this.dispatchVersions.get(key);
    if (!this.acceptDispatch(key, 0)) {
      return;
    }
    const accepted = await this.submit(TaskDispatch.fromPayload(payload, "schedule"));
    if (accepted) {
      await this.sendScheduleAck(scheduleId, runRecordId);
    } else {
      this.restoreDispatch(key, previous);
    }
  }

  private async recentTasks(payload: Payload): Promise<void> {
    const tasks = payload["tasks"];
    if (Array.isArray(tasks)) {
      for (const item of tasks) {
        if (!isRecord(item)) {
          continue;
        }
        await this.taskSnapshotHandler?.(item);
        // Only a task the platform still holds as pending and never asked to cancel is executed.
        if (
          item["status"] === "pending" &&
          (item["cancel_requested_at"] === null || item["cancel_requested_at"] === undefined)
        ) {
          await this.taskDispatch(item);
        }
      }
    }
    await this.fetchNextPage("tasks.fetch_recent", payload, "tasks");
  }

  private async scheduleTaskCancel(
    payload: Payload,
    handler: ScheduleCancelHandler,
  ): Promise<void> {
    if (!text(payload, "run_record_id")) {
      this.logger.warn("Ignoring schedule_task.cancel without run_record_id");
      return;
    }
    try {
      await handler(ScheduleCancel.fromPayload(payload));
    } catch (error) {
      this.logger.warn("Schedule cancel handler failed", { error: redact(error) });
    }
  }

  private async recentScheduleRuns(payload: Payload): Promise<void> {
    const handler = this.scheduleCancelHandler;
    const runs = payload["runs"];
    if (!handler || !Array.isArray(runs)) {
      return;
    }
    for (const item of runs) {
      if (!isRecord(item)) {
        continue;
      }
      const cancelRequestId = text(item, "cancel_request_id");
      if (!text(item, "run_record_id") || !cancelRequestId) {
        continue;
      }
      if (!this.claim(this.seenScheduleCancelRequests, cancelRequestId)) {
        continue;
      }
      await this.scheduleTaskCancel(item, handler);
    }
    await this.fetchNextPage("schedule_runs.fetch_recent", payload, "runs");
  }

  private async fetchRecent(event: string, offset = 0): Promise<void> {
    if (offset === 0) {
      this.recentPages.set(event, 0);
    }
    await this.send(event, { limit: RECENT_PAGE_SIZE, offset: Math.max(offset, 0) });
  }

  /** Stops on an empty page, once offset+size reaches total, or after a bounded number of pages. */
  private async fetchNextPage(event: string, payload: Payload, itemsField: string): Promise<void> {
    const items = payload[itemsField];
    const size = Array.isArray(items) ? items.length : 0;
    if (size === 0) {
      return;
    }
    const rounds = (this.recentPages.get(event) ?? 0) + 1;
    this.recentPages.set(event, rounds);
    const nextOffset = count(payload["offset"], 0) + size;
    const total = count(payload["total"], -1);
    const more =
      total >= 0 ? nextOffset < total : size === count(payload["limit"], RECENT_PAGE_SIZE);
    if (more && rounds < RECENT_PAGE_ROUNDS) {
      await this.fetchRecent(event, nextOffset);
    }
  }

  private async notificationDeliver(payload: Payload): Promise<void> {
    const deliveryId = text(payload, "delivery_id");
    if (!deliveryId.trim()) {
      this.logger.warn("Ignoring notification delivery without delivery_id");
      return;
    }
    await this.dispatchNotification(payload, deliveryId);
    // The platform redelivers until acknowledged; the ack is idempotent and unconditional.
    await this.send("notification.ack", { delivery_id: deliveryId });
  }

  private async notificationRecent(payload: Payload): Promise<void> {
    const items = payload["notifications"];
    if (!Array.isArray(items)) {
      return;
    }
    for (const item of items) {
      if (!isRecord(item)) {
        continue;
      }
      const deliveryId = text(item, "delivery_id");
      if (!deliveryId.trim()) {
        continue;
      }
      await this.dispatchNotification(item, deliveryId);
      const delivery = item["delivery"];
      if (!(
        isRecord(delivery) &&
        delivery["ack_at"] !== null &&
        delivery["ack_at"] !== undefined
      )) {
        await this.send("notification.ack", { delivery_id: deliveryId });
      }
    }
    const nextCursor = text(payload, "next_cursor");
    if (!nextCursor.trim() || nextCursor === (this.notificationReplayCursor ?? "")) {
      return;
    }
    this.notificationReplayPages += 1;
    if (this.notificationReplayPages < MAX_NOTIFICATION_PAGES) {
      await this.requestNotificationPage(this.notificationReplayLimit, nextCursor);
    } else {
      this.logger.warn(
        "Notification replay stopped after the page limit; the newest unread deliveries were not replayed",
        { pages: MAX_NOTIFICATION_PAGES },
      );
    }
  }

  private async requestNotificationPage(
    limit: number,
    cursor: string | undefined,
  ): Promise<boolean> {
    // Read and acknowledged are independent platform states: replay only unacknowledged ones.
    const payload: Record<string, unknown> = {
      limit,
      unread_only: true,
      unacked_only: true,
    };
    if (cursor?.trim()) {
      payload["cursor"] = cursor;
    }
    this.notificationReplayLimit = limit;
    this.notificationReplayCursor = cursor;
    return this.send("notification.fetch_recent", payload);
  }

  private async dispatchNotification(payload: Payload, deliveryId: string): Promise<void> {
    const handler = this.notificationHandler;
    if (!handler || !this.claim(this.seenNotifications, deliveryId)) {
      return;
    }
    try {
      await handler(payload);
    } catch (error) {
      this.logger.error("Notification handler failed", {
        deliveryId,
        error: redact(error),
      });
    }
  }

  private async resumeRequested(payload: Payload): Promise<void> {
    const notificationId = text(payload, "notification_id");
    const checkpointId = text(payload, "checkpoint_id");
    const checkpointVersion = integer(payload["checkpoint_version"]);
    if (!notificationId.trim() || !checkpointId.trim() || checkpointVersion <= 0) {
      this.logger.warn("Ignoring resume request with missing required fields", { checkpointId });
      return;
    }
    if (this.ackedResumeNotifications.has(notificationId)) {
      return;
    }
    if (!this.claim(this.seenResumeNotifications, notificationId)) {
      return;
    }
    try {
      await this.dispatchResume(payload, notificationId, checkpointId, checkpointVersion);
    } finally {
      // The platform redelivers until an ack settles; otherwise release the claim so the
      // next attempt reaches the handler again instead of being swallowed.
      if (!this.ackedResumeNotifications.has(notificationId)) {
        this.seenResumeNotifications.delete(notificationId);
      }
    }
  }

  private async dispatchResume(
    payload: Payload,
    notificationId: string,
    checkpointId: string,
    checkpointVersion: number,
  ): Promise<void> {
    const expiresAt = text(payload, "expires_at");
    if (isExpired(expiresAt)) {
      await this.sendResumeNotificationAck(
        notificationId,
        checkpointId,
        checkpointVersion,
        "ignored_expired",
      );
      return;
    }
    const knownVersion = this.checkpointVersions.get(checkpointId);
    if (knownVersion !== undefined && checkpointVersion < knownVersion) {
      await this.sendResumeNotificationAck(
        notificationId,
        checkpointId,
        checkpointVersion,
        "ignored_stale",
      );
      return;
    }
    this.checkpointVersions.set(checkpointId, checkpointVersion);
    const handler = this.resumeRequestedHandler;
    if (!handler) {
      await this.sendResumeNotificationAck(
        notificationId,
        checkpointId,
        checkpointVersion,
        "ignored_unsupported",
      );
      return;
    }
    try {
      await handler(ResumeRequest.fromPayload(payload));
    } catch (error) {
      this.logger.error("Resume request handler failed", {
        checkpointId,
        error: redact(error),
      });
    }
  }

  private async checkpointState(payload: Payload): Promise<void> {
    const checkpointId = text(payload, "checkpoint_id");
    const version = payload["checkpoint_version"];
    if (checkpointId.trim() && integer(version) > 0) {
      const known = this.checkpointVersions.get(checkpointId);
      this.checkpointVersions.set(
        checkpointId,
        known === undefined ? (version as number) : Math.max(known, version as number),
      );
    }
    await this.checkpointStateHandler?.(payload);
  }

  private touchInbound(): void {
    this.lastInbound = performance.now();
    this.lastInboundWall = Date.now();
  }

  /** Returns false for a key already in the bounded set; the eldest keys are evicted first. */
  private claim(store: Set<string>, key: string): boolean {
    if (store.has(key)) {
      return false;
    }
    store.add(key);
    while (store.size > DEDUPE_LIMIT) {
      const eldest = store.values().next().value;
      if (eldest === undefined) {
        break;
      }
      store.delete(eldest);
    }
    return true;
  }

  private async submit(task: TaskDispatch): Promise<boolean> {
    const dispatchHandler = this.taskDispatchHandler;
    if (dispatchHandler) {
      try {
        return Boolean(await dispatchHandler(task));
      } catch (error) {
        this.logger.warn("Task dispatch handler failed", {
          taskId: task.taskId,
          error: redact(error),
        });
        return false;
      }
    }
    const handler = this.taskHandler;
    if (!handler) {
      return false;
    }
    const running: Promise<void> = (async (): Promise<void> => {
      try {
        await handler(task, this.lifetime.signal);
      } catch (error) {
        if (this.lifetime.signal.aborted) {
          return;
        }
        this.logger.warn("Task handler failed", { taskId: task.taskId, error: redact(error) });
      }
    })();
    this.tasks.add(running);
    // Added before the removal is armed: a handler that settles at once must not linger here.
    void running.then(() => this.tasks.delete(running));
    return true;
  }

  private acceptDispatch(key: string, version: number): boolean {
    const previous = this.dispatchVersions.get(key);
    if (previous !== undefined && (version === 0 || previous >= version)) {
      return false;
    }
    this.dispatchVersions.delete(key);
    this.dispatchVersions.set(key, version);
    while (this.dispatchVersions.size > this.maxDispatchVersions) {
      const eldest = this.dispatchVersions.keys().next().value;
      if (eldest === undefined) {
        break;
      }
      this.dispatchVersions.delete(eldest);
    }
    return true;
  }

  private restoreDispatch(key: string, previous: number | undefined): void {
    if (previous === undefined) {
      this.dispatchVersions.delete(key);
    } else {
      this.dispatchVersions.set(key, previous);
    }
  }
}

function closeSocket(socket: WebSocket, code?: number, reason?: string): void {
  if (socket.readyState === WebSocket.CLOSED) {
    return;
  }
  socket.removeAllListeners();
  // Errors raised after the link is over have no consumer; a listener keeps them from crashing the process.
  socket.on("error", () => undefined);
  if (code === undefined) {
    socket.close();
  } else {
    socket.close(code, reason);
  }
  const timer = setTimeout(() => socket.terminate(), 2_000);
  timer.unref();
  socket.once("close", () => clearTimeout(timer));
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function aborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(signal.reason);
  }
  return new Promise((_, reject) =>
    signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
  );
}

function hasHeader(headers: Readonly<Record<string, string>>, name: string): boolean {
  return Object.keys(headers).some((key) => key.toLowerCase() === name);
}

function isExpired(expiresAt: string): boolean {
  if (!expiresAt || !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(expiresAt)) {
    // A time without a zone cannot be compared with the clock reliably.
    return false;
  }
  const time = Date.parse(expiresAt);
  return Number.isFinite(time) && time <= Date.now();
}

function text(payload: Payload, field: string): string {
  const value = payload[field];
  return typeof value === "string" ? value : "";
}

function integer(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) ? value : 0;
}

function count(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : fallback;
}

async function awaited(value: MaybePromise<unknown>): Promise<void> {
  await value;
}
