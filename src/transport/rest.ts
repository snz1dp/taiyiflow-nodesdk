import { randomUUID } from "node:crypto";
import { ApiError, ConfigurationError, RequestTimeoutError, TransportError } from "../errors.js";
import type { MaybePromise } from "../hooks.js";

export type TokenProvider = () => MaybePromise<string>;
export type UnauthorizedHandler = () => MaybePromise<void>;

const LOGIN_HINT = "，请更新凭证或检查 persistentToken 换牌配置";
export const LOGIN_PAGE_DETAIL = "凭证已失效（网关返回登录页）" + LOGIN_HINT;
export const LOGIN_REDIRECT_DETAIL = "凭证已失效（网关重定向至登录页）" + LOGIN_HINT;
export const DEFAULT_LOGIN_PATH_PATTERNS: readonly string[] = ["/login"];
const LOGIN_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DETAIL_LIMIT = 64 * 1024;
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

export type QueryParams = Readonly<Record<string, unknown>>;
export type JsonBody = unknown;

export interface RequestOptions {
  readonly params?: QueryParams;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface RawRequestOptions extends RequestOptions {
  readonly raiseForStatus?: boolean;
}

export interface StreamRequestOptions extends RequestOptions {
  readonly json?: JsonBody;
}

export interface MultipartUpload {
  readonly fields: Readonly<Record<string, string | Uint8Array>>;
  readonly fieldName: string;
  readonly filename: string;
  readonly content: Uint8Array | AsyncIterable<Uint8Array>;
  readonly contentType?: string;
}

export interface RestClientInit {
  readonly apiKey?: string;
  readonly accessToken?: TokenProvider;
  readonly timeoutMs?: number;
  readonly credentialHeaders?: Readonly<Record<string, string>>;
  readonly onUnauthorized?: UnauthorizedHandler;
  readonly loginPathPatterns?: readonly string[];
  readonly fetch?: typeof fetch;
}

interface SentResponse {
  readonly response: Response;
  readonly text: string | null;
}

interface SignalScope {
  readonly signal: AbortSignal | undefined;
  timedOut(): boolean;
  stopTimeout(): void;
  dispose(): void;
}

function requestSignal(signal: AbortSignal | undefined, timeoutMs: number): SignalScope {
  const controller = new AbortController();
  let timedOut = false;
  // A relayed caller abort is the caller's own cancellation, not an SDK timeout.
  const relay = () => controller.abort(signal?.reason);
  if (signal?.aborted) {
    relay();
  } else {
    signal?.addEventListener("abort", relay, { once: true });
  }
  // The timer never keeps the process alive on its own.
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs).unref();
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    stopTimeout: () => clearTimeout(timer),
    dispose: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", relay);
    },
  };
}

export function normalizeLoginPathPatterns(patterns?: readonly string[]): readonly string[] {
  if (patterns === undefined) {
    return DEFAULT_LOGIN_PATH_PATTERNS;
  }
  const normalized = patterns
    .filter((item) => item.trim())
    .map((item) => item.trim().toLowerCase());
  return normalized.length > 0 ? normalized : DEFAULT_LOGIN_PATH_PATTERNS;
}

export function isLoginRedirect(
  status: number,
  location: string | null,
  baseUrl = "",
  loginPathPatterns = DEFAULT_LOGIN_PATH_PATTERNS,
): boolean {
  if (!LOGIN_REDIRECT_STATUSES.has(status) || !location || !location.trim()) {
    return false;
  }
  let path: string;
  try {
    path = new URL(location, baseUrl || undefined).pathname.toLowerCase();
  } catch {
    // Without a base URL a relative Location still carries a usable path.
    if (baseUrl) {
      return false;
    }
    path = (location.split(/[?#]/, 1)[0] ?? "").toLowerCase();
  }
  return normalizeLoginPathPatterns(loginPathPatterns).some((pattern) => path.includes(pattern));
}

function isJsonPayload(text: string): boolean {
  const head = text.trimStart()[0];
  if (head !== "{" && head !== "[") {
    return false;
  }
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** Only JSON calls treat a non-JSON 2xx body as a login page: a raw download may be HTML. */
function isLoginPage(
  sent: SentResponse,
  jsonExpected: boolean,
  redirect: boolean,
  baseUrl: string,
  loginPathPatterns: readonly string[],
): string | undefined {
  const { response } = sent;
  const location = response.headers.get("location");
  if (
    redirect &&
    location !== null &&
    isLoginRedirect(response.status, location, baseUrl, loginPathPatterns)
  ) {
    return LOGIN_REDIRECT_DETAIL;
  }
  if (!jsonExpected || response.status < 200 || response.status >= 300) {
    return undefined;
  }
  const body = sent.text ?? "";
  if (!body.trim()) {
    return undefined;
  }
  return isJsonPayload(body) ? undefined : LOGIN_PAGE_DETAIL;
}

export function pathSegment(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => {
    return `%${char.charCodeAt(0).toString(16).toUpperCase()}`;
  });
}

export function appendQuery(path: string, params?: QueryParams): string {
  if (!params) {
    return path;
  }
  const items: [string, string][] = [];
  for (const key of Object.keys(params).sort()) {
    const value = params[key];
    if (value === undefined || value === null) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== undefined && item !== null) {
          items.push([key, String(item)]);
        }
      }
    } else {
      items.push([key, String(value)]);
    }
  }
  if (items.length === 0) {
    return path;
  }
  const query = new URLSearchParams(items).toString();
  return `${path}${path.includes("?") ? "&" : "?"}${query}`;
}

/** The error a non-2xx raw response raises; for callers that opted out of raiseForStatus. */
export async function apiErrorFromResponse(
  method: string,
  path: string,
  response: Response,
): Promise<ApiError> {
  return new ApiError(response.status, parseDetail(await response.text()), {
    method,
    path,
    headers: response.headers,
  });
}

function parseDetail(body: string): unknown {
  if (!body.trim()) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return "detail" in parsed ? (parsed as Record<string, unknown>)["detail"] : parsed;
    }
    return parsed;
  } catch {
    return body.slice(0, 4096);
  }
}

async function readLimited(response: Response, limit = DETAIL_LIMIT): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared <= limit) {
    return response.text();
  }
  const reader = response.body?.getReader();
  if (!reader) {
    return "";
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      chunks.push(size + value.byteLength > limit ? value.subarray(0, limit - size) : value);
      size += value.byteLength;
      if (size >= limit) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

function multipartText(value: string): string {
  return value
    .replaceAll("\\", "_")
    .replaceAll('"', "_")
    .replaceAll("\r", "_")
    .replaceAll("\n", "_");
}

async function* multipartBody(
  boundary: string,
  upload: MultipartUpload,
): AsyncGenerator<Uint8Array, void, undefined> {
  const delimiter = `--${boundary}\r\n`;
  for (const [name, value] of Object.entries(upload.fields)) {
    yield new TextEncoder().encode(
      `${delimiter}Content-Disposition: form-data; name="${multipartText(name)}"\r\n\r\n`,
    );
    yield typeof value === "string" ? new TextEncoder().encode(value) : value;
    yield new TextEncoder().encode("\r\n");
  }
  yield new TextEncoder().encode(delimiter);
  yield new TextEncoder().encode(
    `Content-Disposition: form-data; name="${multipartText(upload.fieldName)}"; filename="${multipartText(upload.filename)}"\r\n` +
      `Content-Type: ${(upload.contentType ?? "application/octet-stream").replaceAll(/[\r\n]/g, "")}\r\n\r\n`,
  );
  if (Symbol.asyncIterator in upload.content) {
    for await (const chunk of upload.content) {
      yield chunk;
    }
  } else {
    yield upload.content;
  }
  yield new TextEncoder().encode(`\r\n--${boundary}--\r\n`);
}

export class RestClient {
  readonly baseUrl: string;
  private readonly accessToken: TokenProvider;
  private readonly credentialHeaders: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly onUnauthorized: UnauthorizedHandler | undefined;
  private readonly loginPathPatterns: readonly string[];
  private readonly fetchImpl: typeof fetch;
  private closed = false;

  constructor(baseUrl: string, init: RestClientInit = {}) {
    if (!baseUrl || !baseUrl.trim()) {
      throw new ConfigurationError("baseUrl is required");
    }
    if (init.accessToken === undefined && init.apiKey === undefined) {
      throw new ConfigurationError("apiKey or accessToken is required");
    }
    const timeoutMs = init.timeoutMs ?? 30_000;
    if (!(timeoutMs > 0)) {
      throw new ConfigurationError("timeoutMs must be positive");
    }
    this.baseUrl = baseUrl.trim().replace(/\/+$/, "");
    this.accessToken = init.accessToken ?? (() => init.apiKey ?? "");
    this.credentialHeaders = { ...init.credentialHeaders };
    this.timeoutMs = timeoutMs;
    this.onUnauthorized = init.onUnauthorized;
    this.loginPathPatterns = normalizeLoginPathPatterns(init.loginPathPatterns);
    this.fetchImpl = init.fetch ?? fetch;
  }

  private async headers(): Promise<Record<string, string>> {
    const headers: Record<string, string> = { Accept: "application/json" };
    const token = (await this.accessToken()).trim();
    if (token) {
      headers["Authorization"] = `Bearer ${token}`;
    }
    return { ...headers, ...this.credentialHeaders };
  }

  get(path: string, options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", path, options);
  }

  getAnonymous(path: string, options: RequestOptions = {}): Promise<unknown> {
    return this.request("GET", path, { ...options, anonymous: true });
  }

  async getBytes(path: string, options: RequestOptions = {}): Promise<Uint8Array> {
    const { response } = await this.send("GET", path, { ...options, redirectCheck: true });
    return new Uint8Array(await response.arrayBuffer());
  }

  post(path: string, body?: JsonBody, options: RequestOptions = {}): Promise<unknown> {
    return this.request("POST", path, { ...options, json: body });
  }

  postForm(path: string, form: Readonly<Record<string, string>>, options: RequestOptions = {}) {
    return this.request("POST", path, { ...options, form });
  }

  patch(path: string, body?: JsonBody, options: RequestOptions = {}): Promise<unknown> {
    return this.request("PATCH", path, { ...options, json: body });
  }

  delete(path: string, options: RequestOptions = {}): Promise<unknown> {
    return this.request("DELETE", path, options);
  }

  postMultipart(path: string, upload: MultipartUpload, options: RequestOptions = {}) {
    const boundary = `taiyiflow-sdk-${randomUUID().replaceAll("-", "")}`;
    return this.request("POST", path, {
      ...options,
      headers: {
        ...options.headers,
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
      },
      // Rebuilt on every attempt: a consumed stream cannot be resent after a token refresh.
      body: () => multipartBody(boundary, upload) as unknown as RequestInit["body"],
    });
  }

  async request(
    method: string,
    path: string,
    options: RequestOptions & {
      json?: JsonBody;
      form?: Readonly<Record<string, string>>;
      body?: RequestInit["body"] | (() => RequestInit["body"]);
      anonymous?: boolean;
    } = {},
  ): Promise<unknown> {
    const { response } = await this.send(method, path, { ...options, loginPageCheck: true });
    if (!response.body) {
      return {};
    }
    const text = await response.text();
    if (!text.trim()) {
      return {};
    }
    try {
      return JSON.parse(text) as unknown;
    } catch (cause) {
      throw new TransportError(`Expected JSON response for ${method} ${path}`, { cause });
    }
  }

  async requestRaw(
    method: string,
    path: string,
    options: RawRequestOptions & { json?: JsonBody } = {},
  ): Promise<Response> {
    const { response } = await this.send(method, path, {
      ...options,
      redirectCheck: true,
      raiseForStatus: options.raiseForStatus ?? true,
    });
    return response;
  }

  /** The timeout covers the handshake only; the caller owns the returned body. */
  async stream(method: string, path: string, options: StreamRequestOptions = {}) {
    const { response } = await this.send(method, path, {
      ...options,
      redirectCheck: true,
      keepBodyOpen: true,
    });
    return response;
  }

  /** Idempotent; a closed client refuses further requests. */
  close(): void {
    this.closed = true;
  }

  private failure(
    cause: unknown,
    scope: SignalScope,
    signal: AbortSignal | undefined,
    method: string,
    path: string,
  ): Error {
    // A caller's cancellation stays the runtime's AbortError; it is never an SDK error.
    if (signal?.aborted) {
      return cause as Error;
    }
    if (scope.timedOut()) {
      return new RequestTimeoutError(`REST request timed out: ${method} ${path}`, { cause });
    }
    return new TransportError(`REST request failed: ${method} ${path}`, { cause });
  }

  private url(path: string): string {
    return /^https?:\/\//.test(path) ? path : this.baseUrl + path;
  }

  private async send(method: string, path: string, options: SendOptions): Promise<SentResponse> {
    if (this.closed) {
      throw new TransportError("REST client is closed");
    }
    const extraHeaders = options.headers ?? {};
    const raiseForStatus = options.raiseForStatus ?? true;
    const anonymous = options.anonymous ?? false;
    const loginPageCheck = options.loginPageCheck ?? false;
    const redirect = loginPageCheck || (options.redirectCheck ?? false);
    for (let attempt = 0; ; attempt++) {
      const baseHeaders = anonymous ? { Accept: "application/json" } : await this.headers();
      const headers: Record<string, string> = { ...baseHeaders, ...extraHeaders };
      const init: RequestInit = { method, headers, redirect: "manual" };
      if (options.json !== undefined) {
        init.body = JSON.stringify(options.json);
        if (!Object.keys(extraHeaders).some((name) => name.toLowerCase() === "content-type")) {
          headers["Content-Type"] = "application/json";
        }
      } else if (options.form !== undefined) {
        init.body = new URLSearchParams(options.form);
        headers["Content-Type"] = "application/x-www-form-urlencoded";
      } else if (options.body !== undefined) {
        init.body = typeof options.body === "function" ? options.body() : options.body;
        init.duplex = "half";
      }
      const scope = requestSignal(options.signal, options.timeoutMs ?? this.timeoutMs);
      init.signal = scope.signal;
      let response: Response;
      try {
        response = await this.fetchImpl(this.url(appendQuery(path, options.params)), init);
      } catch (cause) {
        scope.dispose();
        throw this.failure(cause, scope, options.signal, method, path);
      }
      const ok = response.status >= 200 && response.status < 300;
      if (ok && options.keepBodyOpen) {
        scope.stopTimeout();
        return { response, text: null };
      }
      try {
        let text: string | null = null;
        let bytes: Uint8Array | undefined;
        if (loginPageCheck) {
          text = await response.text();
        } else if (!ok && raiseForStatus) {
          text = await readLimited(response);
        } else {
          bytes = new Uint8Array(await response.arrayBuffer());
          text = new TextDecoder().decode(bytes);
        }
        const sent: SentResponse = {
          // 204 and friends must stay bodiless, or the Response constructor rejects them.
          response: new Response(NULL_BODY_STATUSES.has(response.status) ? null : (bytes ?? text), {
            status: response.status,
            headers: response.headers,
          }),
          text,
        };
        const detail = isLoginPage(
          sent,
          loginPageCheck,
          redirect,
          this.baseUrl,
          this.loginPathPatterns,
        );
        if (detail === undefined && response.status !== 401) {
          if (raiseForStatus && !ok) {
            throw new ApiError(response.status, parseDetail(text ?? ""), {
              method,
              path,
              headers: response.headers,
            });
          }
          return sent;
        }
        if (anonymous || this.onUnauthorized === undefined || attempt > 0) {
          throw new ApiError(401, detail === undefined ? parseDetail(text ?? "") : { detail }, {
            method,
            path,
            headers: response.headers,
          });
        }
        await this.onUnauthorized();
      } finally {
        scope.dispose();
      }
    }
  }
}

interface SendOptions extends RawRequestOptions {
  readonly json?: JsonBody;
  readonly form?: Readonly<Record<string, string>>;
  readonly body?: RequestInit["body"] | (() => RequestInit["body"]);
  readonly anonymous?: boolean;
  readonly loginPageCheck?: boolean;
  readonly redirectCheck?: boolean;
  readonly raiseForStatus?: boolean;
  readonly keepBodyOpen?: boolean;
}
