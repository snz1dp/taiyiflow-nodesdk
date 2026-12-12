import { ProtocolError } from "../errors.js";
import { ChatRequest } from "../models/chat-request.js";
import { StreamEvent } from "../models/stream-event.js";
import { type RestClient, type RequestOptions, pathSegment } from "./rest.js";

const SESSION_ID_HEADER = "x-taiyiflow-session-id";

export interface SseStreamOptions extends RequestOptions {
  readonly onSessionId?: (sessionId: string) => void;
}

export class SseStreamClient {
  private readonly rest: RestClient;
  private readonly flowId: string;

  constructor(rest: RestClient, flowId: string) {
    this.rest = rest;
    this.flowId = flowId;
  }

  async *stream(
    request: ChatRequest,
    options: SseStreamOptions = {},
  ): AsyncGenerator<StreamEvent, void, undefined> {
    const response = await this.rest.stream("POST", streamPath(this.flowId), {
      json: ChatRequest.toWire(request),
      headers: { Accept: "text/event-stream" },
      signal: options.signal,
    });
    const sessionId = response.headers.get(SESSION_ID_HEADER);
    if (sessionId) {
      options.onSessionId?.(sessionId);
    }
    const reader = response.body?.getReader();
    if (!reader) {
      throw new ProtocolError("SSE response has no body");
    }
    const frames = new SseFrameParser();
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
    let finished = false;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) {
          finished = true;
          break;
        }
        for (const frame of frames.push(decoder.decode(value, { stream: true }))) {
          yield parseSseEvent(frame.event, frame.data);
        }
      }
      for (const frame of frames.push(decoder.decode(), true)) {
        yield parseSseEvent(frame.event, frame.data);
      }
    } catch (cause) {
      // A caller's cancellation ends the stream; it is never surfaced as an error.
      if (options.signal?.aborted) {
        return;
      }
      throw cause;
    } finally {
      // Release the connection when the consumer stops early; a failed stream already surfaced its error.
      if (!finished) {
        await reader.cancel().catch(() => undefined);
      }
      reader.releaseLock();
    }
  }
}

export function streamPath(flowId: string): string {
  return `/api/v1/run/${pathSegment(flowId)}/stream`;
}

export interface SseFrame {
  readonly event: string | null;
  readonly data: string;
}

/** Splits a text/event-stream body into frames; accepts LF, CRLF and CR line endings. */
export class SseFrameParser {
  private buffer = "";
  private event: string | null = null;
  private dataLines: string[] = [];

  push(text: string, eof = false): SseFrame[] {
    this.buffer += text;
    const frames: SseFrame[] = [];
    for (;;) {
      const end = lineEnd(this.buffer);
      // A trailing CR may be the first half of a CRLF pair split across chunks.
      if (end === -1 || (this.buffer[end] === "\r" && end === this.buffer.length - 1 && !eof)) {
        break;
      }
      const line = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(
        end + (this.buffer[end] === "\r" && this.buffer[end + 1] === "\n" ? 2 : 1),
      );
      const frame = this.line(line);
      if (frame) {
        frames.push(frame);
      }
    }
    if (eof && this.buffer) {
      const frame = this.line(this.buffer);
      this.buffer = "";
      if (frame) {
        frames.push(frame);
      }
      // A stream may end on the last data line without a closing blank line.
      const rest = this.line("");
      if (rest) {
        frames.push(rest);
      }
    }
    return frames;
  }

  private line(line: string): SseFrame | undefined {
    if (line === "") {
      const frame =
        this.dataLines.length > 0
          ? { event: this.event, data: this.dataLines.join("\n") }
          : undefined;
      this.event = null;
      this.dataLines = [];
      return frame;
    }
    if (line.startsWith(":")) {
      return undefined;
    }
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    const rawValue = colon === -1 ? "" : line.slice(colon + 1);
    const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;
    if (field === "event") {
      this.event = value.trim();
    } else if (field === "data") {
      this.dataLines.push(value);
    }
    return undefined;
  }
}

function lineEnd(buffer: string): number {
  const lf = buffer.indexOf("\n");
  const cr = buffer.indexOf("\r");
  if (lf === -1) {
    return cr;
  }
  if (cr === -1) {
    return lf;
  }
  return Math.min(lf, cr);
}

export function parseSseEvent(eventType: string | null, data: string): StreamEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch (cause) {
    throw new ProtocolError("Failed to parse SSE stream event", { cause });
  }
  if (eventType !== null) {
    return new StreamEvent({ event: eventType, data: parsed });
  }
  try {
    return StreamEvent.fromWire(parsed);
  } catch (cause) {
    if (cause instanceof ProtocolError) {
      throw new ProtocolError("Failed to parse SSE stream event", { cause });
    }
    throw cause;
  }
}
