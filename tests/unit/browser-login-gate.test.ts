import { afterEach, describe, expect, it, vi } from "vitest";
import { RestClient } from "../../src/index.js";
import { LOGIN_GATE_HINT } from "../../src/browser/runtime.js";
import { isLoginGate } from "../../src/browser/login-gate.js";
import { BrowserMode, BrowserSettings } from "../../src/browser/settings.js";
import { PluginManager } from "../../src/plugins/manager.js";
import { replyJson, sequence, startApi, type Api } from "../support/api.js";
import { FakePage, browserContext, browserRuntime, execute } from "../support/browser.js";

const LOGIN = "https://sso.example.com/login";
const PAGE = "http://localhost/login";

const apis: Api[] = [];
const clients: RestClient[] = [];
const runtimes: { close(): Promise<void> }[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.close()));
  clients.splice(0).forEach((client) => client.close());
  await Promise.all(apis.splice(0).map((api) => api.close()));
});

async function client(baseUrl: string): Promise<RestClient> {
  const rest = new RestClient(baseUrl, { apiKey: "k" });
  clients.push(rest);
  return rest;
}

/** Registers a runtime over `rest` and opens one tab; the tab's URL is then driven by the test. */
async function openedTab(
  settings: BrowserSettings,
  rest: RestClient,
  url = "about:blank",
): Promise<{ plugins: PluginManager; page: FakePage }> {
  const { runtime, browser } = browserRuntime(settings, rest);
  runtimes.push(runtime);
  const plugins = new PluginManager();
  runtime.register(plugins);
  expect((await execute(plugins, "tabs_create", { url })).success).toBe(true);
  const page = browser.contexts[0]?.pages[0];
  if (!page) {
    throw new Error("the tab was not opened");
  }
  return { plugins, page };
}

function hintOf(result: unknown): string {
  const [serialized, hint] = String(result).split("\n\n");
  expect(JSON.parse(serialized ?? "")).toBeTypeOf("object");
  return hint ?? "";
}

describe("isLoginGate", () => {
  it.each([
    ["", false],
    ["   ", false],
    ["about:blank", false],
    ["file:///tmp/login.html", false],
    ["chrome://settings/signin", false],
    ["https://example.com/home", false],
    ["https://example.com/login", true],
    ["https://example.com/USER/SignIn", true],
    ["https://example.com/logout?next=/", true],
    ["https://example.com/login?ticket=ST-123", false],
    ["https://example.com/login?theme=ticket", true],
    ["https://example.com/login-records", true],
    ["https://[broken", false],
  ])("classifies %j as %s", (url, expected) => {
    expect(isLoginGate(url)).toBe(expected);
  });

  it("lets declared patterns win and disable the fallbacks", () => {
    const patterns = ["/auth/oauth", "#authorize"];
    expect(isLoginGate("https://example.com/a/auth/oauth2", patterns)).toBe(true);
    expect(isLoginGate("https://example.com/a#authorize", patterns)).toBe(true);
    expect(isLoginGate("https://example.com/login-records", patterns)).toBe(false);
    expect(isLoginGate("https://example.com/login", [...patterns, "", "  "])).toBe(false);
    expect(isLoginGate("https://example.com/login")).toBe(true);
  });

  it.each([
    ["https://sso.example.com/identity/entry", true],
    ["https://sso.example.com/identity/entry/", true],
    ["http://sso.example.com/identity/entry", false],
    ["https://sso.example.com:444/identity/entry", false],
    ["https://sso.example.com/identity/other", false],
    ["https://other.example.com/identity/entry", false],
  ])("matches the configured SSO login URL %j by origin and normalized path", (url, expected) => {
    expect(isLoginGate(url, [], "https://sso.example.com/identity/entry/")).toBe(expected);
    expect(isLoginGate("https://example.com/login", [], "not a url")).toBe(true);
  });

  it("normalizes login gate settings", () => {
    const settings = new BrowserSettings({
      mode: BrowserMode.HEADLESS,
      loginPathPatterns: ["/auth"],
      ssoLoginUrl: "  /xeai/login ",
    });
    expect(settings.loginGateDetection).toBe(true);
    expect(settings.loginPathPatterns).toEqual(["/auth"]);
    expect(settings.ssoLoginUrl).toBe("/xeai/login");
    expect(BrowserSettings.disabled().ssoLoginUrl).toBeUndefined();
    expect(new BrowserSettings({ mode: BrowserMode.HEADLESS, ssoLoginUrl: " " }).ssoLoginUrl).toBe(
      undefined,
    );
  });
});

describe("BrowserRuntime login gate", () => {
  it("appends the hint after the serialized result and leaves other pages unchanged", async () => {
    const rest = await client("http://127.0.0.1:1");
    const { plugins, page } = await openedTab(
      new BrowserSettings({ mode: BrowserMode.HEADLESS, ssoLoginUrl: "https://unused.example/" }),
      rest,
    );
    page.currentUrl = LOGIN;
    const hit = (await execute(plugins, "click", { selector: "#x" })).result;
    const [serialized, hint] = String(hit).split("\n\n");
    expect(JSON.parse(serialized ?? "")).toEqual({ clicked: true });
    expect(hint).toBe(LOGIN_GATE_HINT.replace("{url}", LOGIN));
    expect(hint).toMatch(/request_user_action/);
    expect(hint).toMatch(/请不要填写或猜测账号/);

    page.currentUrl = "https://example.com/登录";
    const nonAscii = (await execute(plugins, "tabs_context", {}, browserContext("session-中文")))
      .result;
    expect(String(nonAscii)).not.toMatch(/\\u/);

    page.currentUrl = "https://example.com/home";
    expect((await execute(plugins, "click", { selector: "#x" })).result).toEqual({ clicked: true });
  });

  it("never changes the result when detection is off or the page cannot be read", async () => {
    const rest = await client("http://127.0.0.1:1");
    const off = await openedTab(
      new BrowserSettings({ mode: BrowserMode.HEADLESS, loginGateDetection: false }),
      rest,
    );
    off.page.currentUrl = LOGIN;
    expect((await execute(off.plugins, "click", { selector: "#x" })).result).toEqual({
      clicked: true,
    });

    const broken = await openedTab(new BrowserSettings({ mode: BrowserMode.HEADLESS }), rest);
    broken.page.currentUrl = LOGIN;
    broken.page.broken = true;
    expect((await execute(broken.plugins, "click", { selector: "#x" })).result).toEqual({
      clicked: true,
    });
  });

  it("reads the SSO login URL from /config once and backs off after a failure", async () => {
    const api = await startApi({
      "GET /api/v1/config": sequence([
        replyJson({ detail: "down" }, 500),
        replyJson({ xeai_sso_login_url: "/xeai/sso/entry" }),
      ]),
    });
    apis.push(api);
    const { plugins, page } = await openedTab(
      new BrowserSettings({ mode: BrowserMode.HEADLESS }),
      await client(api.url),
    );
    expect(api.calls.map((call) => call.url.pathname)).toEqual(["/api/v1/config"]);

    page.currentUrl = "https://example.com/login";
    expect(hintOf((await execute(plugins, "click", { selector: "#x" })).result)).toMatch(
      /example\.com\/login/,
    );
    page.currentUrl = `${api.url}/xeai/sso/entry`;
    expect((await execute(plugins, "click", { selector: "#x" })).result).toEqual({ clicked: true });
    expect(api.calls).toHaveLength(1);

    vi.setSystemTime(Date.now() + 31_000);
    expect(hintOf((await execute(plugins, "click", { selector: "#x" })).result)).toBe(
      LOGIN_GATE_HINT.replace("{url}", `${api.url}/xeai/sso/entry`),
    );
    expect(hintOf((await execute(plugins, "click", { selector: "#x" })).result)).toMatch(
      /request_user_action/,
    );
    expect(api.calls).toHaveLength(2);

    page.currentUrl = "https://example.com/home";
    const inventory = (await execute(plugins, "tabs_context")).result;
    expect(inventory).toMatchObject({ tabs: [{ url: "https://example.com/home" }] });
  });

  it("resolves a blank /config answer once instead of asking again", async () => {
    const api = await startApi({
      "GET /api/v1/config": replyJson({ default_flow_id: "f" }),
    });
    apis.push(api);
    const { plugins, page } = await openedTab(
      new BrowserSettings({ mode: BrowserMode.HEADLESS }),
      await client(api.url),
    );
    page.currentUrl = `${api.url}/xeai/sso/entry`;
    expect((await execute(plugins, "click", { selector: "#x" })).result).toEqual({ clicked: true });
    page.currentUrl = LOGIN;
    expect(hintOf((await execute(plugins, "click", { selector: "#x" })).result)).toMatch(
      /sso\.example\.com\/login/,
    );
    expect(api.calls).toHaveLength(1);
  });

  it("prefers an explicit SSO login URL and never reads /config for it", async () => {
    const api = await startApi({ "GET /api/v1/config": replyJson({ detail: "x" }, 500) });
    apis.push(api);
    const absolute = await openedTab(
      new BrowserSettings({ mode: BrowserMode.HEADLESS, ssoLoginUrl: "https://sso.example.com/" }),
      await client(api.url),
    );
    absolute.page.currentUrl = "https://sso.example.com/";
    expect(hintOf((await execute(absolute.plugins, "click", { selector: "#x" })).result)).toBe(
      LOGIN_GATE_HINT.replace("{url}", "https://sso.example.com/"),
    );

    const relative = await openedTab(
      new BrowserSettings({ mode: BrowserMode.HEADLESS, ssoLoginUrl: "/sso/entry" }),
      await client(`${api.url}/gateway/`),
    );
    relative.page.currentUrl = `${api.url}/sso/entry`;
    expect(hintOf((await execute(relative.plugins, "click", { selector: "#x" })).result)).toMatch(
      /request_user_action/,
    );
    relative.page.currentUrl = `${api.url}/gateway/sso/entry`;
    expect((await execute(relative.plugins, "click", { selector: "#x" })).result).toEqual({
      clicked: true,
    });
    expect(api.calls).toEqual([]);
  });

  it.each(["navigate", "tabs_create"])(
    "returns the hint from %s on a login page",
    async (action) => {
      const { plugins, page } = await openedTab(
        new BrowserSettings({ mode: BrowserMode.HEADLESS, allowedHosts: ["localhost"] }),
        await client("http://127.0.0.1:1"),
        action === "navigate" ? "http://localhost/home" : PAGE,
      );
      const result = await execute(plugins, action, { url: PAGE });
      expect(result.success).toBe(true);
      expect(hintOf(result.result)).toBe(LOGIN_GATE_HINT.replace("{url}", PAGE));
      expect(page.currentUrl).toBe(PAGE);
    },
  );
});
