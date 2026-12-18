import { createHash, createPrivateKey, createSign, randomBytes, type KeyObject } from "node:crypto";

import { ApiError, AuthenticationError, ConfigurationError, TransportError } from "../errors.js";
import {
  DEFAULT_LOGIN_PATH_PATTERNS,
  LOGIN_PAGE_DETAIL,
  isLoginRedirect,
} from "../transport/rest.js";
import { PersistentCredentials, type CredentialStore } from "./credentials.js";

export const PRINCIPAL_CREDENTIAL_PREFIX = "tyac-";
export const PRINCIPAL_CREDENTIAL_HEADER = "X-Taiyi-Principal-Credential";
const REJECTED_STATUSES = new Set([400, 401, 403, 410]);
const EXCHANGE_TIMEOUT_MS = 10_000;
/** Lifetime of a self-signed gateway token; the same as the backend's own gateway tokens. */
export const PRIVATE_KEY_JWT_LIFETIME_SECONDS = 300;
/** A token with less than this left is re-signed on use so it cannot expire in flight. */
export const PRIVATE_KEY_JWT_REFRESH_MARGIN_SECONDS = 60;
export const PRIVATE_KEY_ERROR =
  "Invalid private key for rs256_private_key: expected an RSA private key in PEM form";
export const BOOTSTRAP_REJECTED_DETAIL = "部署票据无效或已过期，请在桌面端重新导出部署配置";
/** A ticket-bootstrapped worker has no usable ticket any more once its own token is rejected. */
export const STORED_CREDENTIAL_REJECTED_DETAIL = "助理登录凭证已失效，请在桌面端重新导出部署配置";

export interface PersistentWorkerAuthInit {
  readonly fetch?: typeof fetch;
}

/** Gateway credential of a worker. A generation counter tells callers whether a token was replaced. */
export abstract class WorkerAuth {
  private generationValue = 0;
  private tail: Promise<void> = Promise.resolve();
  private lastSourceGeneration: number | undefined;
  private lastRefreshError: AuthenticationError | undefined;
  private principal: string | undefined;

  static apiKey(apiKey: string): WorkerAuth {
    return new StaticWorkerAuth(apiKey);
  }

  static jwt(token: string): WorkerAuth {
    return new StaticWorkerAuth(token);
  }

  /**
   * Signs short-lived RS256 gateway tokens with an RSA private key, the same claims as the
   * gateway's ApiHelper tokens (`iss` = the application token, `exp`). The token is signed once
   * and reused; it is re-signed on use when its remaining lifetime falls below
   * {@link PRIVATE_KEY_JWT_REFRESH_MARGIN_SECONDS}, and immediately after a 401.
   *
   * @param privateKey PKCS#8 or PKCS#1 PEM, a PEM with literal `\n` line breaks, or the bare
   * base64 body of a PKCS#8 key
   */
  static rs256PrivateKey(token: string, privateKey: string): WorkerAuth {
    return new PrivateKeyWorkerAuth(token, privateKey);
  }

  static persistentToken(
    token: string,
    deviceId: string,
    store: CredentialStore,
    init: PersistentWorkerAuthInit = {},
  ): WorkerAuth {
    return new PersistentWorkerAuth(token, deviceId, store, init);
  }

  /**
   * Bootstraps from a one-time deploy ticket: the worker trades it for a persistent token of its
   * own and keeps that in the store. A stored credential wins over the ticket, so the ticket is
   * only used on first start.
   */
  static ssoTicket(
    ticket: string,
    store: CredentialStore,
    deviceId = "",
    init: PersistentWorkerAuthInit = {},
  ): WorkerAuth {
    return new PersistentWorkerAuth(ticket, deviceId, store, init, true);
  }

  /** Increases whenever the access token may have changed. */
  get generation(): number {
    return this.generationValue;
  }

  get deviceId(): string | undefined {
    return undefined;
  }

  get supportsRefresh(): boolean {
    return false;
  }

  /** A human-account credential (persistent token); false for service forms. */
  get humanAccount(): boolean {
    return false;
  }

  /** Overlays a `tyac-` principal credential on the gateway credential; it travels only in its own header. */
  withPrincipalCredential(credential: string): this {
    const value = credential.trim();
    if (
      !value.toLowerCase().startsWith(PRINCIPAL_CREDENTIAL_PREFIX) ||
      value.length <= PRINCIPAL_CREDENTIAL_PREFIX.length
    ) {
      throw new ConfigurationError(
        `Principal credential must start with '${PRINCIPAL_CREDENTIAL_PREFIX}'`,
      );
    }
    this.principal = value;
    return this;
  }

  get principalCredential(): string | undefined {
    return this.principal;
  }

  principalCredentialHeaders(): Record<string, string> {
    return this.principal === undefined ? {} : { [PRINCIPAL_CREDENTIAL_HEADER]: this.principal };
  }

  abstract accessToken(): string;

  protected abstract authenticateToken(
    baseUrl: string,
    authBaseUrl: string | undefined,
  ): Promise<void>;

  async authenticate(baseUrl: string, authBaseUrl?: string): Promise<void> {
    if (!baseUrl.trim()) {
      throw new ConfigurationError("base_url is required");
    }
    const exchangeBase = authBaseUrl?.trim() || undefined;
    if (!this.supportsRefresh) {
      await this.authenticateToken(baseUrl, exchangeBase);
      return;
    }
    await this.withRefreshLock(async () => {
      try {
        await this.authenticateToken(baseUrl, exchangeBase);
      } finally {
        this.generationValue += 1;
        this.lastSourceGeneration = undefined;
        this.lastRefreshError = undefined;
      }
    });
  }

  async refresh(): Promise<boolean> {
    return this.refreshAfterUnauthorized(this.generation);
  }

  /**
   * Refreshes at most once per generation: callers that saw the same rejected token share the outcome
   * instead of each re-exchanging the persistent token.
   */
  async refreshAfterUnauthorized(observedGeneration: number): Promise<boolean> {
    if (!this.supportsRefresh) {
      return false;
    }
    return this.withRefreshLock(async () => {
      if (observedGeneration !== this.generationValue) {
        if (this.lastSourceGeneration === observedGeneration) {
          if (this.lastRefreshError !== undefined) {
            throw this.lastRefreshError;
          }
          return Boolean(this.accessToken());
        }
        return Boolean(this.accessToken());
      }
      this.lastSourceGeneration = observedGeneration;
      this.lastRefreshError = undefined;
      try {
        await this.refreshToken();
        return true;
      } catch (error) {
        if (error instanceof AuthenticationError) {
          this.lastRefreshError = error;
        }
        throw error;
      } finally {
        this.generationValue += 1;
      }
    });
  }

  /** Runs `operation`; a 401 triggers one refresh and one retry. */
  async executeWithRetry<T>(operation: () => Promise<T>): Promise<T> {
    const observedGeneration = this.generation;
    try {
      return await operation();
    } catch (error) {
      if (
        !(error instanceof ApiError) ||
        error.status !== 401 ||
        !(await this.refreshAfterUnauthorized(observedGeneration))
      ) {
        throw error;
      }
      return operation();
    }
  }

  async close(): Promise<void> {}

  protected abstract refreshToken(): Promise<void>;

  /** Serializes refreshes; the generation counter is only changed while holding it. */
  private async withRefreshLock<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await task();
    } finally {
      release();
    }
  }
}

/** API key or JWT: nothing to exchange, so a 401 is final. */
export class StaticWorkerAuth extends WorkerAuth {
  private readonly token: string;

  constructor(token: string) {
    super();
    if (!token.trim()) {
      throw new ConfigurationError("Authentication token is required");
    }
    this.token = token;
  }

  accessToken(): string {
    return this.token;
  }

  protected async authenticateToken(): Promise<void> {}

  protected async refreshToken(): Promise<void> {}
}

/** Self-signing gateway credential: there is nothing to exchange, so signing replaces refreshing. */
export class PrivateKeyWorkerAuth extends WorkerAuth {
  private readonly token: string;
  private readonly key: KeyObject;
  private signed: { token: string; expiresAt: number } | undefined;

  constructor(token: string, privateKey: string) {
    super();
    if (!token.trim()) {
      throw new ConfigurationError("Authentication token is required");
    }
    this.token = token;
    this.key = parsePrivateKey(privateKey);
  }

  override get supportsRefresh(): boolean {
    return true;
  }

  accessToken(): string {
    if (
      this.signed === undefined ||
      this.signed.expiresAt - this.now() < PRIVATE_KEY_JWT_REFRESH_MARGIN_SECONDS
    ) {
      this.signed = this.sign();
    }
    return this.signed.token;
  }

  protected async authenticateToken(): Promise<void> {
    this.accessToken();
  }

  /** The next `accessToken()` signs a new token instead of reusing the rejected one. */
  protected async refreshToken(): Promise<void> {
    this.signed = undefined;
  }

  protected now(): number {
    return Math.floor(Date.now() / 1000);
  }

  private sign(): { token: string; expiresAt: number } {
    const now = this.now();
    const expiresAt = now + PRIVATE_KEY_JWT_LIFETIME_SECONDS;
    const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = base64Url(JSON.stringify({ iss: this.token, exp: expiresAt }));
    const signer = createSign("RSA-SHA256");
    signer.update(`${header}.${claims}`);
    return { token: `${header}.${claims}.${base64Url(signer.sign(this.key))}`, expiresAt };
  }
}

/** Accepts every PEM form a deployment may carry; the message never echoes the key material. */
function parsePrivateKey(value: string): KeyObject {
  const text = value.replace(/\\n/g, "\n").trim();
  const pem =
    text && !text.includes("-----BEGIN")
      ? `-----BEGIN PRIVATE KEY-----\n${text}\n-----END PRIVATE KEY-----`
      : text;
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType === "rsa") {
      return key;
    }
  } catch {
    // Reported below without the key material.
  }
  throw new ConfigurationError(PRIVATE_KEY_ERROR);
}

function base64Url(value: string | Buffer): string {
  return Buffer.from(value).toString("base64url");
}

export class PersistentWorkerAuth extends WorkerAuth {
  private readonly store: CredentialStore;
  private readonly fetchImpl: typeof fetch;
  private persistentToken: string | undefined;
  private deviceIdentity: string | undefined;
  private token: string | undefined;
  private baseUrl: string | undefined;
  /** The one-time deploy ticket, held only until it has been traded for a persistent token. */
  private bootstrapTicket: string | undefined;

  constructor(
    token: string,
    deviceId: string,
    store: CredentialStore,
    init: PersistentWorkerAuthInit = {},
    bootstrap = false,
  ) {
    super();
    this.store = store;
    this.fetchImpl = init.fetch ?? fetch;
    this.deviceIdentity = deviceId.trim() || undefined;
    if (bootstrap) {
      this.bootstrapTicket = token.trim() || undefined;
      const stored = store.load();
      if (stored !== undefined) {
        this.persistentToken = stored.persistentToken;
        this.deviceIdentity = stored.deviceId;
        this.token = stored.accessToken;
      } else {
        this.deviceIdentity ??= randomBytes(16).toString("hex");
      }
      return;
    }
    this.persistentToken = token.trim() || undefined;
    if (this.persistentToken === undefined) {
      const stored = store.load();
      if (stored !== undefined) {
        this.persistentToken = stored.persistentToken;
        this.deviceIdentity = this.deviceIdentity ?? stored.deviceId;
        this.token = stored.accessToken;
      }
    }
  }

  override get supportsRefresh(): boolean {
    return true;
  }

  override get deviceId(): string | undefined {
    return this.deviceIdentity;
  }

  override get humanAccount(): boolean {
    return true;
  }

  accessToken(): string {
    return this.token ?? "";
  }

  protected async authenticateToken(baseUrl: string, authBaseUrl?: string): Promise<void> {
    // authBaseUrl is the xeai service's own URL (it ends with /xeai): the exchange appends only
    // the routes under it, so xeai can be mounted under any parent path. Unset means xeai sits at
    // the origin of baseUrl.
    this.baseUrl = (authBaseUrl ?? `${new URL(baseUrl).origin}/xeai`).replace(/\/+$/, "");
    await this.exchange();
  }

  protected async refreshToken(): Promise<void> {
    await this.exchange();
  }

  private async exchange(): Promise<void> {
    const token = this.persistentToken;
    const deviceId = this.deviceIdentity;
    if (this.baseUrl === undefined || !deviceId) {
      throw new AuthenticationError("Persistent token, device_id and base_url are required");
    }
    if (!token) {
      if (this.bootstrapTicket === undefined) {
        throw new AuthenticationError("A deploy ticket or stored credentials are required");
      }
      await this.bootstrap(deviceId);
      return;
    }
    try {
      const salt = await this.json(
        `${this.baseUrl}/sso/salt?${new URLSearchParams({ persistent_token: token })}`,
        { method: "GET" },
      );
      const signature = createHash("sha256")
        .update(deviceId + requiredText(salt, "value"))
        .digest("base64");
      const tokenData = await this.json(`${this.baseUrl}/sso`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          persistent_token: token,
          salt_ticket: requiredText(salt, "ticket"),
          sign: signature,
          alg: "SHA-256",
        }).toString(),
      });
      const access = requiredText(tokenData, "access_token");
      const rotated = tokenData["persistent_token"];
      const persistent = typeof rotated === "string" && rotated.trim() ? rotated : token;
      this.store.save(new PersistentCredentials(persistent, deviceId, access));
      this.persistentToken = persistent;
      this.token = access;
    } catch (error) {
      const rejectedDetail = this.rejectedDetail();
      if (error instanceof ExchangeRejected) {
        this.clearRejected();
        throw new AuthenticationError(`${rejectedDetail}${rejectionSuffix(error.reason, token)}`);
      }
      if (error instanceof ExchangeLogin) {
        throw new AuthenticationError(LOGIN_PAGE_DETAIL);
      }
      if (error instanceof ExchangeStatus) {
        if (REJECTED_STATUSES.has(error.status)) {
          this.clearRejected();
          throw new AuthenticationError(`${rejectedDetail}${rejectionSuffix(error.reason, token)}`);
        }
        throw new AuthenticationError(
          `Persistent credential exchange failed (HTTP ${error.status})`,
        );
      }
      throw new AuthenticationError(
        `Persistent credential exchange failed (${error instanceof Error ? error.name : "Error"})`,
      );
    }
  }

  /**
   * Trades the one-time deploy ticket for a session token and then for a persistent token of this
   * worker's own, and stores it. A rejected ticket leaves the store untouched: the only way
   * forward is exporting the deploy configuration again.
   */
  private async bootstrap(deviceId: string): Promise<void> {
    const form = { "Content-Type": "application/x-www-form-urlencoded" };
    try {
      const session = await this.json(`${this.baseUrl}/sso`, {
        method: "POST",
        headers: form,
        body: new URLSearchParams({ websso_token: this.bootstrapTicket ?? "" }).toString(),
      });
      const sessionToken = requiredText(session, "access_token");
      const issued = await this.json(`${this.baseUrl}/logged/persistent_token`, {
        method: "POST",
        headers: { ...form, Authorization: `Bearer ${sessionToken}` },
        body: new URLSearchParams({ device_id: deviceId }).toString(),
      });
      const persistent = requiredText(issued, "ticket");
      this.store.save(new PersistentCredentials(persistent, deviceId, sessionToken));
      this.persistentToken = persistent;
      this.token = sessionToken;
    } catch (error) {
      const ticket = this.bootstrapTicket ?? "";
      if (error instanceof ExchangeRejected) {
        throw new AuthenticationError(
          `${BOOTSTRAP_REJECTED_DETAIL}${rejectionSuffix(error.reason, ticket)}`,
        );
      }
      if (error instanceof ExchangeLogin) {
        throw new AuthenticationError(LOGIN_PAGE_DETAIL);
      }
      if (error instanceof ExchangeStatus) {
        if (REJECTED_STATUSES.has(error.status)) {
          throw new AuthenticationError(
            `${BOOTSTRAP_REJECTED_DETAIL}${rejectionSuffix(error.reason, ticket)}`,
          );
        }
        throw new AuthenticationError(`SSO ticket exchange failed (HTTP ${error.status})`);
      }
      throw new AuthenticationError(
        `SSO ticket exchange failed (${error instanceof Error ? error.name : "Error"})`,
      );
    }
  }

  /** Returns the `data` object of a successful envelope; never carries the request URL or token. */
  private async json(url: string, init: RequestInit): Promise<Record<string, unknown>> {
    const response = await this.fetchImpl(url, {
      method: init.method,
      headers: init.headers,
      body: init.body,
      redirect: "manual",
      signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
    });
    const location = response.headers.get("location");
    if (isLoginRedirect(response.status, location, this.baseUrl, DEFAULT_LOGIN_PATH_PATTERNS)) {
      throw new ExchangeLogin();
    }
    const ok = response.status >= 200 && response.status < 300;
    const text = await response.text();
    if (!ok) {
      throw new ExchangeStatus(response.status, rejectionReason(response.status, text));
    }
    if (!text.trim() || !isJsonPayload(text)) {
      throw new ExchangeLogin();
    }
    const value: unknown = JSON.parse(text);
    if (!isRecord(value) || value["code"] !== 0) {
      throw new ExchangeRejected(rejectionReason(response.status, text));
    }
    const data = value["data"];
    if (!isRecord(data)) {
      throw new TransportError("Authentication response did not contain data");
    }
    return data;
  }

  /** A ticket-bootstrapped worker cannot fall back to its ticket, so it must say to export again. */
  private rejectedDetail(): string {
    return this.bootstrapTicket === undefined
      ? "Persistent credentials were rejected"
      : STORED_CREDENTIAL_REJECTED_DETAIL;
  }

  private clearRejected(): void {
    this.persistentToken = undefined;
    this.token = undefined;
    this.store.clear();
  }
}

class ExchangeRejected extends Error {
  constructor(readonly reason: string) {
    super();
  }
}

class ExchangeLogin extends Error {}

class ExchangeStatus extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
  ) {
    super();
  }
}

/** The upstream status, code and message behind a rejection; never the request itself. */
function rejectionReason(status: number, text: string): string {
  const parts = status >= 300 ? [`HTTP ${status}`] : [];
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return parts.join("，");
  }
  if (isRecord(value)) {
    if (value["code"] !== undefined && value["code"] !== null && value["code"] !== 0) {
      parts.push(`code=${String(value["code"])}`);
    }
    const message = value["msg"] ?? value["message"] ?? value["data"];
    if (typeof message === "string" && message.trim()) {
      parts.push(message.trim().split(/\s+/).join(" ").slice(0, 200));
    }
  }
  return parts.join("，");
}

function rejectionSuffix(reason: string, secret: string): string {
  // xeai may echo the ticket in its message; keep it out of logs and conversations
  const detail = secret ? reason.split(secret).join("***") : reason;
  return detail ? `（拒绝原因：${detail}）` : "";
}

function requiredText(data: Record<string, unknown>, field: string): string {
  const value = data[field];
  if (typeof value !== "string" || !value.trim()) {
    throw new TransportError("Authentication response was incomplete");
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
