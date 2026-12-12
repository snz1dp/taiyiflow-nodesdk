import { createHash } from "node:crypto";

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

  static persistentToken(
    token: string,
    deviceId: string,
    store: CredentialStore,
    init: PersistentWorkerAuthInit = {},
  ): WorkerAuth {
    return new PersistentWorkerAuth(token, deviceId, store, init);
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

export class PersistentWorkerAuth extends WorkerAuth {
  private readonly store: CredentialStore;
  private readonly fetchImpl: typeof fetch;
  private persistentToken: string | undefined;
  private deviceIdentity: string | undefined;
  private token: string | undefined;
  private baseUrl: string | undefined;

  constructor(
    token: string,
    deviceId: string,
    store: CredentialStore,
    init: PersistentWorkerAuthInit = {},
  ) {
    super();
    this.store = store;
    this.fetchImpl = init.fetch ?? fetch;
    this.persistentToken = token.trim() || undefined;
    this.deviceIdentity = deviceId.trim() || undefined;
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
    // The SSO exchange lives at the gateway root, not under the business channel.
    this.baseUrl = (authBaseUrl ?? baseUrl).replace(/\/+$/, "");
    await this.exchange();
  }

  protected async refreshToken(): Promise<void> {
    await this.exchange();
  }

  private async exchange(): Promise<void> {
    const token = this.persistentToken;
    const deviceId = this.deviceIdentity;
    if (!token || !deviceId || this.baseUrl === undefined) {
      throw new AuthenticationError("Persistent token, device_id and base_url are required");
    }
    try {
      const salt = await this.json(
        `${this.baseUrl}/xeai/sso/salt?${new URLSearchParams({ persistent_token: token })}`,
        { method: "GET" },
      );
      const signature = createHash("sha256")
        .update(deviceId + requiredText(salt, "value"))
        .digest("base64");
      const tokenData = await this.json(`${this.baseUrl}/xeai/sso`, {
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
      if (error instanceof ExchangeRejected) {
        this.clearRejected();
        throw new AuthenticationError("Persistent credentials were rejected");
      }
      if (error instanceof ExchangeLogin) {
        throw new AuthenticationError(LOGIN_PAGE_DETAIL);
      }
      if (error instanceof ExchangeStatus) {
        if (REJECTED_STATUSES.has(error.status)) {
          this.clearRejected();
          throw new AuthenticationError(
            `Persistent credentials were rejected (HTTP ${error.status})`,
          );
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
      throw new ExchangeStatus(response.status);
    }
    if (!text.trim() || !isJsonPayload(text)) {
      throw new ExchangeLogin();
    }
    const value: unknown = JSON.parse(text);
    if (!isRecord(value) || value["code"] !== 0) {
      throw new ExchangeRejected();
    }
    const data = value["data"];
    if (!isRecord(data)) {
      throw new TransportError("Authentication response did not contain data");
    }
    return data;
  }

  private clearRejected(): void {
    this.persistentToken = undefined;
    this.token = undefined;
    this.store.clear();
  }
}

class ExchangeRejected extends Error {}

class ExchangeLogin extends Error {}

class ExchangeStatus extends Error {
  constructor(readonly status: number) {
    super();
  }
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
