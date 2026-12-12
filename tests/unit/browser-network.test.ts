import { describe, expect, it } from "vitest";
import { ConfigurationError } from "../../src/errors.js";
import {
  isNonPublicAddress,
  networkContains,
  parseIp,
  parseNetwork,
} from "../../src/browser/ip.js";
import { BrowserNavigationBlockedError, BrowserNetworkPolicy } from "../../src/browser/network.js";
import {
  BrowserMode,
  BrowserSettings,
  type BrowserSettingsInit,
} from "../../src/browser/settings.js";

const PUBLIC = ["93.184.216.34"];

function policy(
  init: ConstructorParameters<typeof BrowserSettings>[0] = {},
  answers: Record<string, readonly string[]> = {},
): BrowserNetworkPolicy {
  return new BrowserNetworkPolicy(new BrowserSettings({ mode: BrowserMode.HEADLESS, ...init }), {
    resolve: async (host) => answers[host] ?? (parseIp(host) ? [host] : []),
  });
}

describe("BrowserNetworkPolicy", () => {
  it("blocks non-HTTP schemes, userinfo and local targets without a DNS lookup", async () => {
    const guarded = new BrowserNetworkPolicy(new BrowserSettings({ mode: BrowserMode.HEADLESS }), {
      resolve: async () => {
        throw new Error("must not resolve");
      },
    });
    for (const url of [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "data:text/html,hello",
      "ftp://example.com/",
      "http://user:pass@example.com/",
      "http://127.0.0.1/",
      "http://169.254.169.254/latest/meta-data",
      "http://[::1]/",
      "http://[fc00::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://[64:ff9b::7f00:1]/",
    ]) {
      expect(await guarded.isAllowed(url), url).toBe(false);
    }
    expect(await guarded.isAllowed("")).toBe(false);
    expect(await guarded.isAllowed("   ")).toBe(false);
    expect(await guarded.validate("about:blank")).toBe("about:blank");
    await expect(guarded.validate("")).rejects.toThrow(RangeError);
  });

  it("blocks private answers from the resolver and never echoes the URL", async () => {
    const local = policy({}, { localhost: ["127.0.0.1", "::1"], "internal.example": ["10.0.0.1"] });
    expect(await local.isAllowed("http://localhost:8080/")).toBe(false);
    expect(await local.isAllowed("http://internal.example/")).toBe(false);
    const failure = await local
      .validate("http://internal.example/?token=top-secret")
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(BrowserNavigationBlockedError);
    expect((failure as Error).message).toBe("Navigation to a private or local address is blocked");
    expect(String(failure)).not.toMatch(/internal\.example|top-secret/);
  });

  it("allows a public target only when every resolved address is public", async () => {
    const mixed = policy({}, { "mixed.example": [...PUBLIC, "192.168.1.1"] });
    const publicTarget = policy({}, { "example.test": PUBLIC });
    expect(await publicTarget.isAllowed("https://example.test/")).toBe(true);
    expect(await publicTarget.isAllowed("https://example.test:8443/a?b=c")).toBe(true);
    expect(await mixed.isAllowed("https://mixed.example/")).toBe(false);
    for (const answers of [[], ["not-an-address"]]) {
      const broken = policy({}, { "broken.example": answers });
      expect(await broken.isAllowed("https://broken.example/")).toBe(false);
    }
    const throwing = new BrowserNetworkPolicy(new BrowserSettings({ mode: BrowserMode.HEADLESS }), {
      resolve: async () => {
        throw new Error("ENOTFOUND");
      },
    });
    await expect(throwing.validate("https://down.example/")).rejects.toThrow(
      BrowserNavigationBlockedError,
    );
  });

  it("treats an allowed host as an exact, case-insensitive match", async () => {
    const local = policy(
      { allowedHosts: ["LocalHost"] },
      { localhost: ["127.0.0.1"], "localhost.evil.example": [] },
    );
    expect(await local.isAllowed("http://localhost:8080/")).toBe(true);
    expect(await local.isAllowed("http://LOCALHOST/")).toBe(true);
    expect(await local.isAllowed("http://localhost.evil.example/")).toBe(false);
    expect(await policy({ allowedHosts: ["内网.example"] }).isAllowed("http://内网.example/")).toBe(
      true,
    );
  });

  it("allows private networks from allowed_cidrs only", async () => {
    const cidr = policy({ allowedCidrs: ["127.0.0.0/8", "fd00::/8"] });
    expect(await cidr.isAllowed("http://127.0.0.1:8080/")).toBe(true);
    expect(await cidr.isAllowed("http://[fd00::1]:8080/")).toBe(true);
    expect(await cidr.isAllowed("http://10.0.0.1/")).toBe(false);
    const literal = policy({}, { "2606:4700::1111": ["2606:4700::1111"] });
    expect(await literal.isAllowed("http://[2606:4700::1111]/")).toBe(true);
    expect(await policy({ allowedCidrs: ["::1/128"] }).isAllowed("http://[::1]:8080/")).toBe(true);
  });
});

describe("BrowserSettings", () => {
  it("redacts remote secrets and rejects injection", () => {
    const settings = new BrowserSettings({
      mode: BrowserMode.REMOTE_CDP,
      remoteEndpoint: "wss://browser.example/cdp?token=top-secret",
      remoteHeaders: { Authorization: "Bearer private" },
    });
    expect(settings.redactedRemoteHost()).toBe("wss://browser.example");
    expect(`${JSON.stringify(settings)} ${settings}`).not.toMatch(/top-secret|Bearer private/);
    expect(new BrowserSettings({ mode: BrowserMode.HEADLESS }).executeJsEnabled).toBe(false);

    const rejected: BrowserSettingsInit[] = [
      { mode: BrowserMode.REMOTE_CDP, remoteEndpoint: "wss://user:pass@example.test/cdp" },
      { remoteHeaders: { "X-Test": "safe\r\nX-Injected: true" } },
      { remoteHeaders: { "X-Test\r\nX-Other": "safe" } },
      { mode: BrowserMode.HEADLESS, remoteEndpoint: "wss://example.test/cdp" },
    ];
    for (const init of rejected) {
      expect(() => new BrowserSettings(init), JSON.stringify(init)).toThrow(ConfigurationError);
    }
    expect(
      () => new BrowserSettings({ mode: BrowserMode.REMOTE_CDP, remoteEndpoint: " " }),
    ).toThrow(/remote CDP endpoint is required/);
  });

  it("normalizes the mode and applies defaults", () => {
    expect(new BrowserSettings().mode).toBe(BrowserMode.DISABLED);
    expect(new BrowserSettings().enabled).toBe(false);
    expect(new BrowserSettings({ mode: "Remote-CDP", remoteEndpoint: "ws://h/cdp" }).mode).toBe(
      BrowserMode.REMOTE_CDP,
    );
    expect(new BrowserSettings({ mode: BrowserMode.HEADLESS }).enabled).toBe(true);
    expect(() => new BrowserSettings({ mode: "headed" })).toThrow(/Browser mode/);
    const shared = BrowserSettings.disabled();
    expect(BrowserSettings.of(shared)).toBe(shared);
    expect(BrowserSettings.of({ mode: BrowserMode.HEADLESS })).toBeInstanceOf(BrowserSettings);
    expect(new BrowserSettings({ executablePath: " ", ssoLoginUrl: " " })).toMatchObject({
      executablePath: undefined,
      ssoLoginUrl: undefined,
    });
  });

  it.each([
    ["actionTimeoutMs", 0],
    ["actionTimeoutMs", 120_001],
    ["maxPagesPerSession", 0],
    ["maxPagesPerSession", 51],
    ["maxReadTextCharacters", 100_001],
    ["maxConsoleMessages", 0],
    ["maxConsoleMessages", 201],
    ["maxScreenshotBytes", 1023],
  ])("rejects %s=%s", (key, value) => {
    expect(() => new BrowserSettings({ mode: BrowserMode.HEADLESS, [key]: value })).toThrow(
      ConfigurationError,
    );
  });

  it("rejects invalid allowlists", async () => {
    expect(() => new BrowserSettings({ allowedCidrs: ["10.0.0.0/99"] })).toThrow(/CIDR/);
    expect(() => new BrowserSettings({ allowedCidrs: ["10.0.0.0/8/1"] })).toThrow(/CIDR/);
    const single = policy({ allowedCidrs: ["127.0.0.1"] });
    expect(await single.isAllowed("http://127.0.0.1:8080/")).toBe(true);
    expect(await single.isAllowed("http://127.0.0.2/")).toBe(false);
  });
});

describe("browser address classification", () => {
  it("parses IPv4 and IPv6 addresses and networks", () => {
    expect(parseIp("not-an-ip")).toBeUndefined();
    expect(parseIp("256.1.1.1")).toBeUndefined();
    expect(parseIp("2001:db8::1::2")).toBeUndefined();
    expect(parseIp("127.0.0.1")?.version).toBe(4);
    expect(parseIp("::ffff:127.0.0.1")?.version).toBe(6);
    expect(parseNetwork("10.0.0.0/8/1")).toBeUndefined();
    expect(parseNetwork("10.0.0.0")?.prefix).toBe(32);
    expect(parseNetwork("10.0.0.0/33")).toBeUndefined();
    const network = parseNetwork("10.1.2.3/8");
    expect(networkContains(network as never, parseIp("10.9.9.9") as never)).toBe(true);
    expect(networkContains(network as never, parseIp("11.0.0.1") as never)).toBe(false);
    expect(networkContains(network as never, parseIp("::1") as never)).toBe(false);
  });

  it("classifies special-purpose ranges as non-public", () => {
    for (const value of [
      "0.0.0.0",
      "10.0.0.1",
      "100.64.0.1",
      "192.0.2.1",
      "198.18.0.1",
      "224.0.0.1",
      "::",
      "64:ff9b::7f00:1",
      "2001:db8::1",
      "fe80::1",
    ]) {
      expect(isNonPublicAddress(parseIp(value) as never), value).toBe(true);
    }
    for (const value of ["1.1.1.1", "8.8.8.8", "2606:4700::1111", "2001:1::1"]) {
      expect(isNonPublicAddress(parseIp(value) as never), value).toBe(false);
    }
  });
});
