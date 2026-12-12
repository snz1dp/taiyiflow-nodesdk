import WebSocket, { type RawData } from "ws";
import {
  ConfigurationError,
  ProtocolError,
  StreamClosedError,
  StreamConnectionError,
  redact,
} from "../errors.js";
import { ChatRequest } from "../models/chat-request.js";
import { StreamEvent } from "../models/stream-event.js";
import { describeClose } from "../models/constants.js";
import { type TokenProvider, pathSegment } from "./rest.js";

export interface WebSocketStreamOptions {
  readonly signal?: AbortSignal;
}

export interface WebSocketStreamInit {
  readonly credentialHeaders?: Readonly<Record<string, string>>;
  readonly connectTimeoutMs?: number;
}

type QueueItem =
  | { readonly kind: "event"; readonly event: StreamEvent }
  | { readonly kind: "error"; readonly error: Error }
  | { readonly kind: "close"; readonly code: number; readonly reason: string };

export function buildWebSocketUrl(baseUrl: string, flowId: string): string {
  const parsed = new URL(baseUrl.includes("://") ? baseUrl : `wss://${baseUrl}`);
  const scheme = { "http:": "ws:", "https:": "wss:" }[parsed.protocol] ?? parsed.protocol;
  if (scheme !== "ws:" && scheme !== "wss:") {
    throw new ConfigurationError("baseUrl must use http(s) or ws(s)");
  }
  return `${scheme}//${parsed.host}${parsed.pathname.replace(/\/+$/, "")}/api/v1/run/${pathSegment(flowId)}/websocket`;
}

export function parseWebSocketEvent(message: string): StreamEvent {
  let value: unknown;
  try {
    value = JSON.parse(message);
  } catch (cause) {
    throw new ProtocolError("Failed to parse WebSocket stream event", { cause });
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ProtocolError("Failed to parse WebSocket stream event");
  }
  try {
    return StreamEvent.fromWire(value);
  } catch (cause) {
    if (cause instanceof ProtocolError) {
      throw new ProtocolError("Failed to parse WebSocket stream event", { cause });
    }
    throw cause;
  }
}

function openSocket(socket: WebSocket, signal: AbortSignal | undefined): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const finish = (settle: () => void) => {
      signal?.removeEventListener("abort", onAbort);
      socket.off("open", onOpen);
      socket.off("error", onError);
      socket.off("timeout", onTimeout);
      settle();
    };
    const onOpen = () => finish(() => resolve(true));
    const onTimeout = () =>
      finish(() => reject(new StreamConnectionError("WebSocket handshake timed out")));
    const onError = (error: Error) =>
      finish(() => reject(new StreamConnectionError(redact(error.message), { cause: error })));
    const onAbort = () => finish(() => resolve(false));
    socket.once("open", onOpen);
    socket.once("error", onError);
    socket.once("timeout", onTimeout);
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function closeSocket(socket: WebSocket, timeoutMs: number): void {
  if (socket.readyState === WebSocket.CLOSED) {
    return;
  }
  socket.removeAllListeners();
  // Errors raised after the stream is over have no consumer; a listener keeps them from crashing the process.
  socket.on("error", () => undefined);
  socket.close();
  // The timer never keeps the process alive on its own.
  const timer = setTimeout(() => socket.terminate(), timeoutMs).unref();
  socket.once("close", () => clearTimeout(timer));
}

export class WebSocketStreamClient {
  private readonly url: string;
  private readonly accessToken: TokenProvider;
  private readonly credentialHeaders: Record<string, string>;
  private readonly connectTimeoutMs: number;

  constructor(
    baseUrl: string,
    accessToken: TokenProvider,
    flowId: string,
    init: WebSocketStreamInit = {},
  ) {
    this.url = buildWebSocketUrl(baseUrl, flowId);
    this.accessToken = accessToken;
    this.credentialHeaders = { ...init.credentialHeaders };
    this.connectTimeoutMs = init.connectTimeoutMs ?? 10_000;
  }

  async *stream(
    request: ChatRequest,
    options: WebSocketStreamOptions = {},
  ): AsyncGenerator<StreamEvent, void, undefined> {
    // The token is read on every connection so a reconnect never reuses a stale credential.
    const headers: Record<string, string> = { ...this.credentialHeaders };
    const token = (await this.accessToken()).trim();
    if (token && !("Authorization" in headers || "authorization" in headers)) {
      headers["Authorization"] = `Bearer ${token}`;
    }
    const socket = new WebSocket(this.url, { headers, handshakeTimeout: this.connectTimeoutMs });
    try {
      // The first frame carries the whole request; the server stops reading the dialog socket afterwards.
      if (!(await openSocket(socket, options.signal))) {
        return;
      }
      socket.send(JSON.stringify(ChatRequest.toWire(request)));
      yield* this.events(socket, options.signal);
    } finally {
      closeSocket(socket, this.connectTimeoutMs);
    }
  }

  private async *events(
    socket: WebSocket,
    signal: AbortSignal | undefined,
  ): AsyncGenerator<StreamEvent, void, undefined> {
    const queue: QueueItem[] = [];
    let wake: (() => void) | undefined;
    const push = (item: QueueItem) => {
      queue.push(item);
      const notify = wake;
      wake = undefined;
      notify?.();
    };
    const onMessage = (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        return;
      }
      try {
        push({ kind: "event", event: parseWebSocketEvent(data.toString()) });
      } catch (error) {
        push({ kind: "error", error: error as Error });
      }
    };
    const onClose = (code: number, reason: Buffer) =>
      push({ kind: "close", code, reason: reason.toString() });
    const onError = (error: Error) => push({ kind: "error", error });
    const onAbort = () => push({ kind: "close", code: 1000, reason: "" });
    socket.on("message", onMessage);
    socket.on("close", onClose);
    socket.on("error", onError);
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      for (;;) {
        while (queue.length === 0) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
        const item = queue.shift()!;
        if (item.kind === "error") {
          throw item.error;
        }
        if (signal?.aborted) {
          return;
        }
        if (item.kind === "close") {
          // A normal closure ends the stream; anything else is a protocol-level failure to surface.
          if (item.code === 1000) {
            return;
          }
          throw new StreamClosedError(
            describeClose(item.code, item.reason || undefined),
            item.code,
          );
        }
        yield item.event;
      }
    } finally {
      socket.off("message", onMessage);
      socket.off("close", onClose);
      socket.off("error", onError);
      signal?.removeEventListener("abort", onAbort);
    }
  }
}
