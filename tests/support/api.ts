import type { IncomingMessage, ServerResponse } from "node:http";
import { readBody, startServer, type TestServer } from "./server.js";

export interface ApiCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly text: string;
  readonly json: unknown;
}

export type ApiHandler = (call: ApiCall, response: ServerResponse) => void;

/** A recorded API call that a later handler or assertion can inspect. */
export interface Api extends TestServer {
  readonly calls: ApiCall[];
  /** Requests whose body was consumed as multipart bytes. */
  readonly uploads: Uint8Array[];
}

/** Names the recorded calls in order; a missing call fails the test like an assertion would. */
export function callsAs<T extends string>(api: Api, ...names: T[]): Record<T, ApiCall> {
  const named = {} as Record<T, ApiCall>;
  names.forEach((name, index) => {
    const call = api.calls[index];
    if (!call) {
      throw new Error(`request #${index} (${name}) was not recorded`);
    }
    named[name] = call;
  });
  return named;
}

function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Starts a local server that records every request and answers from `routes`,
 * keyed by `METHOD /path`. The optional `default` entry answers everything else;
 * unmatched paths answer 404.
 */
export async function startApi(routes: Readonly<Record<string, ApiHandler>>): Promise<Api> {
  const calls: ApiCall[] = [];
  const uploads: Uint8Array[] = [];
  const server = await startServer(async (request: IncomingMessage, response) => {
    const body = await readBody(request);
    const text = body.toString("utf8");
    const url = new URL(request.url ?? "/", "http://x");
    const call: ApiCall = {
      method: request.method ?? "",
      url,
      headers: request.headers,
      text,
      json: json(text),
    };
    calls.push(call);
    if ((request.headers["content-type"] ?? "").toString().startsWith("multipart/form-data")) {
      uploads.push(new Uint8Array(body));
    }
    const handler = routes[`${call.method} ${url.pathname}`] ?? routes["default"];
    if (!handler) {
      response.writeHead(404, { "Content-Type": "application/json" }).end('{"detail":"not found"}');
      return;
    }
    handler(call, response);
  });
  return { ...server, calls, uploads };
}

export function replyJson(value: unknown, status = 200, headers: Record<string, string> = {}) {
  return (_call: ApiCall, response: ServerResponse): void => {
    response
      .writeHead(status, { "Content-Type": "application/json", ...headers })
      .end(JSON.stringify(value));
  };
}

export function replyBytes(value: Uint8Array, status = 200, headers: Record<string, string> = {}) {
  return (_call: ApiCall, response: ServerResponse): void => {
    response.writeHead(status, headers).end(Buffer.from(value));
  };
}

/** Answers each request with the next entry; the last entry repeats. */
export function sequence(handlers: ApiHandler[]): ApiHandler {
  let index = 0;
  return (call, response) => handlers[Math.min(index++, handlers.length - 1)]?.(call, response);
}

export function queryOf(call: ApiCall): Record<string, string> {
  return Object.fromEntries(call.url.searchParams.entries());
}
