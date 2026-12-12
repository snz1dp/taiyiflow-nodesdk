import { domainToASCII } from "node:url";

import { ConfigurationError } from "../errors.js";
import { parseNetwork } from "./ip.js";

export const BrowserMode = {
  DISABLED: "disabled",
  HEADLESS: "headless",
  REMOTE_CDP: "remote_cdp",
} as const;

export type BrowserModeValue = (typeof BrowserMode)[keyof typeof BrowserMode];
export type BrowserMode = BrowserModeValue;

export interface BrowserSettingsInit {
  readonly mode?: BrowserMode | string;
  /** Chromium executable for `headless`; unset uses the one supplied by the caller's setup. */
  readonly executablePath?: string;
  readonly launchArguments?: readonly string[];
  readonly actionTimeoutMs?: number;
  readonly maxPagesPerSession?: number;
  readonly maxReadTextCharacters?: number;
  readonly maxConsoleMessages?: number;
  readonly maxScreenshotBytes?: number;
  /** Independent switch for `execute_js`; off by default. */
  readonly executeJsEnabled?: boolean;
  /** Hosts that skip the private-address check entirely. */
  readonly allowedHosts?: readonly string[];
  /** Networks a navigation may target although they are private or local. */
  readonly allowedCidrs?: readonly string[];
  /** `remote_cdp` only: the CDP endpoint. */
  readonly remoteEndpoint?: string;
  /** `remote_cdp` only: extra handshake headers, such as an Authorization value. */
  readonly remoteHeaders?: Readonly<Record<string, string>>;
  readonly loginGateDetection?: boolean;
  readonly loginPathPatterns?: readonly string[];
  /** Absolute, or relative to the platform base URL; read from `/config` when unset. */
  readonly ssoLoginUrl?: string;
}

export type BrowserSettingsInput = BrowserSettings | BrowserSettingsInit;

/** Immutable browser configuration; values are validated and normalized on construction. */
export class BrowserSettings {
  readonly mode: BrowserMode;
  readonly executablePath: string | undefined;
  readonly launchArguments: readonly string[];
  readonly actionTimeoutMs: number;
  readonly maxPagesPerSession: number;
  readonly maxReadTextCharacters: number;
  readonly maxConsoleMessages: number;
  readonly maxScreenshotBytes: number;
  readonly executeJsEnabled: boolean;
  readonly allowedHosts: ReadonlySet<string>;
  readonly allowedCidrs: readonly string[];
  // Hidden from serialization and inspection: both may carry credentials.
  declare readonly remoteEndpoint: string | undefined;
  declare readonly remoteHeaders: Readonly<Record<string, string>>;
  readonly loginGateDetection: boolean;
  readonly loginPathPatterns: readonly string[];
  readonly ssoLoginUrl: string | undefined;

  constructor(init: BrowserSettingsInit = {}) {
    this.mode = modeOf(init.mode);
    this.executablePath = blankToUndefined(init.executablePath);
    this.launchArguments = [...(init.launchArguments ?? [])];
    this.actionTimeoutMs = init.actionTimeoutMs ?? 15_000;
    this.maxPagesPerSession = init.maxPagesPerSession ?? 10;
    this.maxReadTextCharacters = init.maxReadTextCharacters ?? 8000;
    this.maxConsoleMessages = init.maxConsoleMessages ?? 200;
    this.maxScreenshotBytes = init.maxScreenshotBytes ?? 10 * 1024 * 1024;
    this.executeJsEnabled = init.executeJsEnabled ?? false;
    this.allowedCidrs = [...new Set(init.allowedCidrs ?? [])];
    Object.defineProperty(this, "remoteEndpoint", {
      value: blankToUndefined(init.remoteEndpoint),
      enumerable: false,
    });
    this.loginGateDetection = init.loginGateDetection ?? true;
    this.loginPathPatterns = [...(init.loginPathPatterns ?? [])].map((pattern) => String(pattern));
    this.ssoLoginUrl = blankToUndefined(init.ssoLoginUrl);

    const hosts = new Set<string>();
    for (const host of init.allowedHosts ?? []) {
      const ascii = domainToASCII(host).toLowerCase();
      if (!ascii) {
        throw new ConfigurationError("Invalid allowed browser host");
      }
      hosts.add(ascii);
    }
    this.allowedHosts = hosts;
    if (this.allowedCidrs.some((cidr) => !parseNetwork(cidr))) {
      throw new ConfigurationError("Invalid CIDR allowlist entry");
    }

    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(init.remoteHeaders ?? {})) {
      if (!name.trim() || /[\r\n]/.test(name) || /[\r\n]/.test(value)) {
        throw new ConfigurationError("Invalid remote header name or value");
      }
      headers[name] = value;
    }
    Object.defineProperty(this, "remoteHeaders", { value: headers, enumerable: false });

    if (!(this.actionTimeoutMs > 0 && this.actionTimeoutMs <= 120_000)) {
      throw new ConfigurationError("Browser action timeout must be between 1ms and 2 minutes");
    }
    if (!within(this.maxPagesPerSession, 1, 50)) {
      throw new ConfigurationError("Browser resource limits are outside supported bounds");
    }
    if (!within(this.maxReadTextCharacters, 1, 100_000)) {
      throw new ConfigurationError("Browser resource limits are outside supported bounds");
    }
    if (!within(this.maxConsoleMessages, 1, 200)) {
      throw new ConfigurationError("Browser resource limits are outside supported bounds");
    }
    if (!within(this.maxScreenshotBytes, 1024, 20 * 1024 * 1024)) {
      throw new ConfigurationError("Browser resource limits are outside supported bounds");
    }
    if (this.mode === BrowserMode.REMOTE_CDP) {
      this.validateRemoteEndpoint();
    } else if (this.remoteEndpoint !== undefined || Object.keys(this.remoteHeaders).length > 0) {
      throw new ConfigurationError("Remote CDP settings require REMOTE_CDP mode");
    }
  }

  static disabled(): BrowserSettings {
    return new BrowserSettings();
  }

  static of(value: BrowserSettingsInput): BrowserSettings {
    return value instanceof BrowserSettings ? value : new BrowserSettings(value);
  }

  get enabled(): boolean {
    return this.mode !== BrowserMode.DISABLED;
  }

  /** Scheme, host and port only: the path and query may carry credentials. */
  redactedRemoteHost(): string {
    if (this.remoteEndpoint === undefined) {
      return "";
    }
    try {
      const url = new URL(this.remoteEndpoint);
      return `${url.protocol}//${url.host}`;
    } catch {
      return "invalid";
    }
  }

  private validateRemoteEndpoint(): void {
    const endpoint = this.remoteEndpoint;
    if (endpoint === undefined || !endpoint.trim()) {
      throw new ConfigurationError("A remote CDP endpoint is required");
    }
    let url: URL;
    try {
      url = new URL(endpoint);
    } catch {
      throw new ConfigurationError("Remote CDP endpoint must be HTTP(S)/WS(S) without userinfo");
    }
    if (
      !["http:", "https:", "ws:", "wss:"].includes(url.protocol) ||
      !url.hostname ||
      url.username ||
      url.password
    ) {
      throw new ConfigurationError("Remote CDP endpoint must be HTTP(S)/WS(S) without userinfo");
    }
  }
}

function modeOf(value: string | undefined): BrowserMode {
  const normalized = (value ?? BrowserMode.DISABLED).trim().toLowerCase().replace(/-/g, "_");
  for (const mode of Object.values(BrowserMode)) {
    if (mode === normalized) {
      return mode;
    }
  }
  throw new ConfigurationError("Browser mode must be one of disabled, headless, remote_cdp");
}

function within(value: number, minimum: number, maximum: number): boolean {
  return Number.isInteger(value) && minimum <= value && value <= maximum;
}

function blankToUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}
