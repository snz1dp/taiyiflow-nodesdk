import { lookup } from "node:dns/promises";
import { domainToASCII } from "node:url";

import { TaiyiFlowError } from "../errors.js";
import {
  isNonPublicAddress,
  networkContains,
  parseIp,
  parseNetwork,
  type IpNetwork,
} from "./ip.js";
import type { BrowserSettings } from "./settings.js";

/** A navigation target that the policy refuses; the message never echoes the URL. */
export class BrowserNavigationBlockedError extends TaiyiFlowError {}

export type HostResolver = (host: string) => Promise<readonly string[]>;

export interface BrowserNetworkPolicyInit {
  /** Replaces the system resolver; used by tests to avoid real DNS lookups. */
  readonly resolve?: HostResolver;
}

/**
 * Allows only `about:blank` and HTTP(S) URLs whose host is allowlisted or resolves
 * exclusively to public addresses. Every routed request is checked again, so the
 * browser never reaches a private or local network by redirect or subresource.
 */
export class BrowserNetworkPolicy {
  private readonly allowedHosts: ReadonlySet<string>;
  private readonly allowedNetworks: readonly IpNetwork[];
  private readonly resolve: HostResolver;

  constructor(settings: BrowserSettings, init: BrowserNetworkPolicyInit = {}) {
    this.allowedHosts = settings.allowedHosts;
    this.allowedNetworks = settings.allowedCidrs
      .map((cidr) => parseNetwork(cidr))
      .filter((network): network is IpNetwork => network !== undefined);
    this.resolve = init.resolve ?? systemResolve;
  }

  async validate(value: string): Promise<string> {
    if (!value?.trim()) {
      throw new RangeError("A navigation URL is required");
    }
    if (value === "about:blank") {
      return value;
    }
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new BrowserNavigationBlockedError(
        "Only HTTP(S) URLs without userinfo and about:blank are allowed",
      );
    }
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      !url.hostname ||
      url.username ||
      url.password
    ) {
      throw new BrowserNavigationBlockedError(
        "Only HTTP(S) URLs without userinfo and about:blank are allowed",
      );
    }
    const literal = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    // IDNA rejects the colons of an IPv6 literal, which is already in canonical form.
    const host = literal.includes(":") ? literal : domainToASCII(literal);
    if (!host) {
      throw new BrowserNavigationBlockedError("Navigation target could not be validated");
    }
    if (this.allowedHosts.has(host)) {
      return value;
    }
    let addresses: readonly string[];
    try {
      addresses = await this.resolve(host);
    } catch {
      throw new BrowserNavigationBlockedError("Navigation target could not be validated");
    }
    if (addresses.length === 0) {
      throw new BrowserNavigationBlockedError("Navigation target could not be validated");
    }
    for (const value_ of addresses) {
      const address = parseIp(value_);
      if (!address) {
        throw new BrowserNavigationBlockedError("Navigation target could not be validated");
      }
      if (isNonPublicAddress(address) && !this.allowlisted(address)) {
        throw new BrowserNavigationBlockedError(
          "Navigation to a private or local address is blocked",
        );
      }
    }
    return value;
  }

  async isAllowed(value: string): Promise<boolean> {
    try {
      await this.validate(value);
      return true;
    } catch {
      return false;
    }
  }

  private allowlisted(address: ReturnType<typeof parseIp>): boolean {
    return (
      address !== undefined &&
      this.allowedNetworks.some((network) => networkContains(network, address))
    );
  }
}

async function systemResolve(host: string): Promise<readonly string[]> {
  const entries = await lookup(host, { all: true, verbatim: true });
  return [...new Set(entries.map((entry) => entry.address))];
}
