import { mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RestClient, ToolCall } from "../../src/index.js";
import {
  BROWSER_TOOL_PREFIX,
  BrowserRuntime,
  registerBrowserTools,
} from "../../src/browser/runtime.js";
import { BrowserMode, BrowserSettings } from "../../src/browser/settings.js";
import { TaiyiAgent } from "../../src/agent.js";
import { PluginManager } from "../../src/plugins/manager.js";
import {
  FakeRoute,
  browserContext,
  browserRuntime,
  execute,
  unusedRest,
} from "../support/browser.js";

const ACTIONS = [
  "tabs_context",
  "tabs_create",
  "navigate",
  "set_view_size",
  "wait_for",
  "click",
  "type",
  "hover",
  "scroll",
  "select_option",
  "press_key",
  "get_element_info",
  "get_element_ref",
  "screenshot",
  "read_text",
  "read_console",
  "execute_js",
  "set_browser_type",
];

const clients: RestClient[] = [];
const agents: TaiyiAgent[] = [];
const runtimes: BrowserRuntime[] = [];

afterEach(async () => {
  await Promise.all(agents.splice(0).map((agent) => agent.close()));
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.close()));
  clients.splice(0).forEach((client) => client.close());
});

function rest(): RestClient {
  const client = unusedRest();
  clients.push(client);
  return client;
}

describe("BrowserRuntime registration", () => {
  it("registers nothing for disabled settings and does not load the driver for an inventory", async () => {
    const disabled = new PluginManager();
    expect(registerBrowserTools(disabled, rest(), BrowserSettings.disabled())).toBeUndefined();
    expect(disabled.definitions).toEqual([]);

    const plugins = new PluginManager();
    let loads = 0;
    const runtime = new BrowserRuntime(
      new BrowserSettings({ mode: BrowserMode.HEADLESS }),
      rest(),
      {
        driver: async () => {
          loads += 1;
          throw new Error("must not be loaded");
        },
      },
    );
    runtime.register(plugins);
    runtimes.push(runtime);
    expect(plugins.definitions.map((definition) => definition.name).sort()).toEqual(
      ACTIONS.map((action) => BROWSER_TOOL_PREFIX + action).sort(),
    );
    const result = await execute(plugins, "tabs_context");
    expect(result).toEqual({
      toolCallId: "call-1",
      success: true,
      result: { tabs: [], browser_type: "chromium", mode: "headless" },
    });
    expect(loads).toBe(0);
  });

  it("rejects disabled settings in the constructor", () => {
    expect(() => new BrowserRuntime(BrowserSettings.disabled(), rest())).toThrow(
      /Disabled browser settings/,
    );
  });

  it("takes the session identity only from the trusted context", async () => {
    const { runtime } = browserRuntime(undefined, rest());
    runtimes.push(runtime);
    const plugins = new PluginManager();
    runtime.register(plugins);
    const result = await execute(
      plugins,
      "tabs_create",
      { flow_id: "forged" },
      {
        sessionId: "model-session",
      },
    );
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/trusted flow_id and session_id/);
  });

  it("names the missing optional dependency instead of a raw module error", async () => {
    const runtime = new BrowserRuntime(new BrowserSettings({ mode: BrowserMode.HEADLESS }), rest());
    runtimes.push(runtime);
    const plugins = new PluginManager();
    runtime.register(plugins);
    const result = await execute(plugins, "tabs_create");
    expect(result.success).toBe(false);
    // The repository deliberately does not install playwright-core; a developer setup that
    // has it reaches the real launcher instead.
    expect(result.error).toMatch(/playwright-core is not installed|Unable to start fixed local/);
  });
});

describe("BrowserRuntime sessions", () => {
  it("owns only the contexts it creates in a remote browser and never closes that browser", async () => {
    const { runtime, driver, browser } = browserRuntime(
      new BrowserSettings({
        mode: BrowserMode.REMOTE_CDP,
        remoteEndpoint: "wss://browser.example/cdp",
        remoteHeaders: { Authorization: "Bearer private" },
      }),
    );
    runtimes.push(runtime);
    const plugins = new PluginManager();
    runtime.register(plugins);
    const created = await execute(plugins, "tabs_create");
    expect(created.success).toBe(true);
    expect(driver.connections).toEqual([
      { endpoint: "wss://browser.example/cdp", headers: { Authorization: "Bearer private" } },
    ]);
    expect(browser.contexts).toHaveLength(1);
    expect(browser.contextOptions[0]).toEqual({
      viewport: { width: 1280, height: 720 },
      acceptDownloads: false,
    });
    expect(browser.contexts[0]?.routes).toEqual(["**/*"]);
    const other = await execute(plugins, "tabs_context", {}, browserContext("session-b"));
    expect(other.result).toEqual({ tabs: [], browser_type: "chromium", mode: "remote_cdp" });
    await runtime.close();
    expect(browser.contexts[0]?.closed).toBe(true);
    expect(browser.closed).toBe(false);
  });

  it("applies the network policy to every routed request", async () => {
    const { runtime, browser } = browserRuntime(
      new BrowserSettings({ mode: BrowserMode.HEADLESS, allowedHosts: ["example.test"] }),
    );
    runtimes.push(runtime);
    const plugins = new PluginManager();
    runtime.register(plugins);
    await execute(plugins, "tabs_create");
    const route = browser.contexts[0]?.routeHandlers[0];
    const allowed = new FakeRoute("https://example.test/page");
    await route?.(allowed);
    const blocked = new FakeRoute("http://127.0.0.1/admin");
    await route?.(blocked);
    const local = new FakeRoute("http://localhost/");
    await route?.(local);
    expect(allowed.actions).toEqual(["continue"]);
    expect(blocked.actions).toEqual(["abort:blockedbyclient"]);
    expect(local.actions).toEqual(["abort:blockedbyclient"]);
  });

  it("launches a local Chromium with the configured arguments in headless mode", async () => {
    const { runtime, driver } = browserRuntime(
      new BrowserSettings({
        mode: BrowserMode.HEADLESS,
        executablePath: "/opt/chromium/chrome",
        launchArguments: ["--disable-gpu"],
      }),
    );
    runtimes.push(runtime);
    const plugins = new PluginManager();
    runtime.register(plugins);
    await execute(plugins, "tabs_create");
    expect(driver.launches).toEqual([
      {
        headless: true,
        args: ["--disable-gpu"],
        executablePath: "/opt/chromium/chrome",
      },
    ]);
    await runtime.close();
    expect(driver.browser.closed).toBe(true);
    await runtime.close();
  });

  it("backs off for 30 seconds after a failed connection and never echoes the endpoint", async () => {
    const { runtime, driver } = browserRuntime(
      new BrowserSettings({
        mode: BrowserMode.REMOTE_CDP,
        remoteEndpoint: "wss://user-host/browser.example/cdp?token=top-secret",
        remoteHeaders: { Authorization: "Bearer private" },
      }),
    );
    driver.failure =
      "connect ECONNREFUSED wss://user-host/browser.example/cdp?token=top-secret Bearer private";
    runtimes.push(runtime);
    const plugins = new PluginManager();
    runtime.register(plugins);
    const failed = await execute(plugins, "tabs_create");
    expect(failed.success).toBe(false);
    expect(failed.error).toMatch(/^Unable to connect to remote Chromium at wss\S*user-host: /);
    expect(failed.error).not.toMatch(/top-secret|Bearer private/);
    driver.failure = undefined;
    const backed = await execute(plugins, "tabs_create");
    expect(backed.error).toMatch(/^Browser connection backoff is active, retry in about \d+s; last failure: /);
    expect(backed.error).not.toMatch(/top-secret|Bearer private/);
  });

  it("invalidates every session when the browser disconnects", async () => {
    const { runtime, browser } = browserRuntime();
    runtimes.push(runtime);
    const plugins = new PluginManager();
    runtime.register(plugins);
    await execute(plugins, "tabs_create");
    browser.disconnect();
    const after = await execute(plugins, "tabs_context");
    expect(after.result).toEqual({ tabs: [], browser_type: "chromium", mode: "headless" });
    expect(browser.contexts[0]?.closed).toBe(true);
    const recreated = await execute(plugins, "tabs_create");
    expect(recreated.error).toMatch(
      /^Browser connection backoff is active, retry in about \d+s; last failure: browser disconnected$/,
    );
  });

  it("enforces the per-session page limit", async () => {
    const { runtime } = browserRuntime(
      new BrowserSettings({ mode: BrowserMode.HEADLESS, maxPagesPerSession: 2 }),
    );
    runtimes.push(runtime);
    const plugins = new PluginManager();
    runtime.register(plugins);
    expect((await execute(plugins, "tabs_create")).success).toBe(true);
    expect((await execute(plugins, "tabs_create")).success).toBe(true);
    const third = await execute(plugins, "tabs_create");
    expect(third.error).toBe("Maximum pages per session reached");
    const other = await execute(plugins, "tabs_create", {}, browserContext("session-b"));
    expect(other.success).toBe(true);
  });

  it("closes a session's contexts on session cleanup and is idempotent on close", async () => {
    const { runtime, browser } = browserRuntime();
    runtimes.push(runtime);
    const plugins = new PluginManager();
    runtime.register(plugins);
    await execute(plugins, "tabs_create", {}, browserContext("session-a"));
    await execute(plugins, "tabs_create", {}, browserContext("session-b"));
    await plugins.closeSession("session-a");
    expect(browser.contexts.map((context) => context.closed)).toEqual([true, false]);
    expect((await execute(plugins, "tabs_context", {}, browserContext("session-b"))).success).toBe(
      true,
    );
    await runtime.close();
    expect(browser.contexts.map((context) => context.closed)).toEqual([true, true]);
    expect(browser.closed).toBe(true);
    const closed = await execute(plugins, "tabs_context");
    expect(closed.error).toBe("Browser runtime is closed");
  });
});

describe("BrowserRuntime element references, console and actions", () => {
  it("binds element references to the tab's DOM generation", async () => {
    const { runtime, browser } = browserRuntime(
      new BrowserSettings({ mode: BrowserMode.HEADLESS, maxConsoleMessages: 1 }),
    );
    runtimes.push(runtime);
    const plugins = new PluginManager();
    runtime.register(plugins);
    await execute(plugins, "tabs_create");
    const reference = await execute(plugins, "get_element_ref", { selector: "#action" });
    expect(reference.success).toBe(true);
    const elementRef = (reference.result as Record<string, unknown>)["element_ref_id"];
    expect(String(elementRef)).toMatch(/^el-[0-9a-f-]{36}$/);
    expect((await execute(plugins, "click", { element_ref_id: elementRef })).success).toBe(true);

    const page = browser.contexts[0]?.pages[0];
    if (page) {
      page.generation += 1;
    }
    const stale = await execute(plugins, "click", { element_ref_id: elementRef });
    expect(stale.success).toBe(false);
    expect(stale.error).toMatch(/stale/);
    const foreign = await execute(plugins, "click", { element_ref_id: "el-unknown" });
    expect(foreign.success).toBe(false);
  });

  it("keeps a bounded console buffer and marks overflow", async () => {
    const { runtime, browser } = browserRuntime(
      new BrowserSettings({ mode: BrowserMode.HEADLESS, maxConsoleMessages: 1 }),
    );
    runtimes.push(runtime);
    const plugins = new PluginManager();
    runtime.register(plugins);
    await execute(plugins, "tabs_create");
    const page = browser.contexts[0]?.pages[0];
    page?.emit("console", { type: "log", text: "first" });
    page?.emit("console", { type: "error", text: "second" });
    const consoleResult = await execute(plugins, "read_console");
    expect(consoleResult.result).toEqual({
      messages: [{ type: "error", text: "second" }],
      truncated: true,
    });
    const other = await execute(plugins, "read_console", {}, browserContext("session-b"));
    expect(other.success).toBe(false);
  });

  it("drops a tab that was closed and refuses tabs from another session", async () => {
    const { runtime, browser } = browserRuntime();
    runtimes.push(runtime);
    const plugins = new PluginManager();
    runtime.register(plugins);
    const created = await execute(plugins, "tabs_create");
    const tabId = (created.result as Record<string, unknown>)["tab_id"];
    const page = browser.contexts[0]?.pages[0];
    if (page) {
      page.closed = true;
    }
    page?.emit("close");
    expect((await execute(plugins, "tabs_context")).result).toEqual({
      tabs: [],
      browser_type: "chromium",
      mode: "headless",
    });
    expect((await execute(plugins, "read_text")).error).toMatch(/no longer valid/);
    expect((await execute(plugins, "read_text", {}, browserContext("session-b"))).error).toMatch(
      /call tabs_create first/,
    );
    await execute(plugins, "tabs_create", {}, browserContext("session-b"));
    const foreign = await execute(
      plugins,
      "read_text",
      { tab_id: tabId },
      browserContext("session-b"),
    );
    expect(foreign.error).toMatch(/not owned by this session/);
  });

  it("drives page actions through the Electron parameter aliases", async () => {
    const { runtime, browser } = browserRuntime();
    runtimes.push(runtime);
    const plugins = new PluginManager();
    runtime.register(plugins);
    await execute(plugins, "tabs_create");
    const page = browser.contexts[0]?.pages[0];

    if (page) {
      page.value = "base";
    }
    const typed = await execute(plugins, "type", {
      selector: "#x",
      text: "more",
      append: true,
      press_enter: true,
    });
    expect(typed.success).toBe(true);
    expect(page?.value).toBe("basemore");
    expect(page?.keyboard.pressed).toBe("Enter");

    if (page) {
      page.value = "base";
    }
    await execute(plugins, "type", {
      selector: "#x",
      text: "new",
      append: true,
      clear: true,
    });
    expect(page?.value).toBe("new");

    if (page) {
      page.keyboard.pressed = "";
    }
    await execute(plugins, "type", {
      selector: "#x",
      text: "t",
      press_enter: true,
      submit: false,
    });
    expect(page?.keyboard.pressed).toBe("");

    expect((await execute(plugins, "type", { selector: "#x" })).error).toMatch(/requires text/);

    const selected = await execute(plugins, "select_option", { selector: "#s", text: "Two" });
    expect(selected.success).toBe(true);
    expect(page?.selectedOption).toEqual({ label: "Two", timeout: 15_000 });
    const conflict = await execute(plugins, "select_option", {
      selector: "#s",
      label: "",
      text: "Two",
    });
    expect(conflict.error).toMatch(/exactly one/);

    const text = await execute(plugins, "read_text", { max_chars: 4 });
    expect(text.result).toEqual({ text: "page...", truncated: true });
    const full = await execute(plugins, "read_text", { max_chars: 4, max_characters: 8000 });
    expect(full.result).toEqual({ text: "page text", truncated: false });

    const info = await execute(plugins, "get_element_info", { selector: "#x" });
    expect(info.result).toMatchObject({
      selector: "#x",
      visible: true,
      text: "element text",
      outer_html: "<button>element text</button>",
      attributes: { id: "action" },
      bounds: { x: 1, y: 2, width: 3, height: 4 },
    });

    const pressed = await execute(plugins, "press_key", {
      key: "ArrowDown",
      modifiers: ["Shift", "ctrl"],
    });
    expect(pressed.result).toEqual({ pressed: true });
    expect(page?.keyboard.pressed).toBe("Shift+Control+ArrowDown");
    expect((await execute(plugins, "press_key", { key: "a", modifiers: ["hyper"] })).error).toMatch(
      /Unsupported key modifier/,
    );

    const sized = await execute(plugins, "set_view_size", {
      mode: "custom",
      width: 800,
      height: 600,
    });
    expect(sized.result).toMatchObject({ width: 800, height: 600 });
    expect(
      (await execute(plugins, "set_view_size", { mode: "custom", width: 10, height: 600 })).error,
    ).toMatch(/between 200 and 4096/);
    expect((await execute(plugins, "set_view_size", { mode: "tablet" })).error).toMatch(
      /Unknown viewport mode/,
    );

    const scrolled = await execute(plugins, "scroll", { delta_x: 5, delta_y: 10 });
    expect(scrolled.result).toEqual({ delta_x: 5, delta_y: 10 });
    expect((await execute(plugins, "wait_for", {})).error).toMatch(
      /requires selector, text, or network_idle/,
    );
    expect((await execute(plugins, "hover", { selector: "#x" })).result).toEqual({ hovered: true });
    expect((await execute(plugins, "click", { selector: "#x" })).result).toEqual({ clicked: true });
    expect(page?.clicked).toBe(true);
  });
});

describe("BrowserRuntime screenshot, scripts and timeouts", () => {
  it("saves screenshots only inside the session workspace", async () => {
    const { runtime } = browserRuntime();
    runtimes.push(runtime);
    const plugins = new PluginManager();
    runtime.register(plugins);
    await execute(plugins, "tabs_create");
    const directory = await mkdtemp(path.join(tmpdir(), "taiyiflow-browser-"));
    try {
      const workspace = await realpath(directory);
      const shot = await execute(
        plugins,
        "screenshot",
        {},
        browserContext("session-a", { workspace }),
      );
      expect(shot.success).toBe(true);
      const result = shot.result as Record<string, unknown>;
      expect(String(result["path"])).toMatch(/^\.snz1dp\/browser\/[0-9a-f-]{36}\.png$/);
      expect(result).toMatchObject({
        bytes: 8,
        format: "png",
        viewport_width: 1280,
        viewport_height: 720,
      });
      const content = await readFile(path.join(workspace, String(result["path"])));
      expect(content.subarray(0, 8)).toEqual(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      );
      const listed = await readdir(path.join(workspace, ".snz1dp", "browser"));
      expect(listed).toHaveLength(1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
    expect((await execute(plugins, "screenshot")).error).toMatch(/requires a session workspace/);
  });

  it("rejects a custom screenshot path and stubs set_browser_type", async () => {
    const { runtime, browser } = browserRuntime();
    runtimes.push(runtime);
    const plugins = new PluginManager();
    runtime.register(plugins);
    await execute(plugins, "tabs_create");
    const rejected = await execute(plugins, "screenshot", { path: "custom.png" });
    expect(rejected.success).toBe(false);
    expect(rejected.error).toMatch(/does not accept a custom path/);
    expect(rejected.error).toMatch(/\.snz1dp\/browser\//);
    const stub = await execute(plugins, "set_browser_type", { os: "windows", browser: "firefox" });
    expect(stub.success).toBe(false);
    expect(stub.error).toMatch(/not supported \(Chromium-only\)/);
    expect(stub.error).toMatch(/Do not retry/);
    expect(browser.contexts[0]?.closed).toBe(false);
  });

  it("runs scripts only behind the independent switch and bounds the result", async () => {
    const { runtime, browser } = browserRuntime(
      new BrowserSettings({ mode: BrowserMode.HEADLESS, executeJsEnabled: true }),
    );
    runtimes.push(runtime);
    const plugins = new PluginManager();
    runtime.register(plugins);
    await execute(plugins, "tabs_create");
    const result = await execute(plugins, "execute_js", { code: "() => 1" });
    expect(result.result).toEqual({ value: "" });
    const page = browser.contexts[0]?.pages[0];
    const original = page?.evaluate.bind(page);
    if (page) {
      page.evaluate = async (script: string) =>
        script.length > 100_000 ? undefined : "x".repeat(100_001);
    }
    expect((await execute(plugins, "execute_js", { code: "x".repeat(100_001) })).error).toMatch(
      /bounded JavaScript expression/,
    );
    expect((await execute(plugins, "execute_js", { code: "() => 1" })).error).toMatch(/size limit/);
    if (page && original) {
      page.evaluate = original;
    }
  });

  it("invalidates the owned session after an action timeout", async () => {
    const { runtime, browser } = browserRuntime(
      new BrowserSettings({ mode: BrowserMode.HEADLESS, actionTimeoutMs: 40 }),
    );
    runtimes.push(runtime);
    const plugins = new PluginManager();
    runtime.register(plugins);
    await execute(plugins, "tabs_create");
    const page = browser.contexts[0]?.pages[0];
    if (page) {
      page.blockWait = true;
    }
    const denied = await execute(plugins, "execute_js", { code: "() => 1" });
    expect(denied.error).toMatch(/executeJsEnabled=true/);
    const timedOut = await execute(plugins, "wait_for", { selector: "#never" });
    expect(timedOut.success).toBe(false);
    expect(timedOut.error).toBe("Browser operation timed out");
    expect(browser.contexts[0]?.closed).toBe(false);
    if (page) {
      page.blockWait = false;
    }
    const recreated = await execute(plugins, "tabs_create");
    expect(recreated.success).toBe(true);
    expect(browser.contexts).toHaveLength(2);
    expect(browser.contexts[0]?.closed).toBe(true);
  });

  it("invalidates the owned session when the caller cancels", async () => {
    const { runtime, browser } = browserRuntime();
    runtimes.push(runtime);
    const plugins = new PluginManager();
    runtime.register(plugins);
    await execute(plugins, "tabs_create");
    const page = browser.contexts[0]?.pages[0];
    if (page) {
      page.blockWait = true;
    }
    const controller = new AbortController();
    const cancelled = plugins.execute(
      browserContext("session-a", { signal: controller.signal }),
      ToolCall.fromWire({
        id: "call-2",
        name: "taiyiflow-in-chrome__wait_for",
        arguments: { selector: "#never" },
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    expect((await cancelled).error).toBe("Browser operation cancelled");
    // The abandoned context is closed the next time the session is touched.
    expect(browser.contexts[0]?.closed).toBe(false);
    expect((await execute(plugins, "tabs_context")).success).toBe(true);
    expect(browser.contexts[0]?.closed).toBe(true);
  });

  it("refuses to start an action that is already cancelled", async () => {
    const { runtime, browser } = browserRuntime();
    runtimes.push(runtime);
    const plugins = new PluginManager();
    runtime.register(plugins);
    const result = await execute(
      plugins,
      "tabs_create",
      {},
      browserContext("session-a", { cancellationRequested: () => true }),
    );
    expect(result.error).toBe("Browser operation cancelled before execution");
    expect(browser.contexts).toHaveLength(0);
  });
});

describe("TaiyiAgent browser option", () => {
  it("registers no browser tool unless browser settings are given", async () => {
    const plain = new TaiyiAgent({
      baseUrl: "https://example.test",
      apiKey: "secret",
      enableBuiltinTools: false,
    });
    agents.push(plain);
    expect(plain.browserRuntime).toBeUndefined();
    expect(
      [...plain.plugins.toolNames].filter((name) => name.startsWith(BROWSER_TOOL_PREFIX)),
    ).toEqual([]);

    const disabled = new TaiyiAgent({
      baseUrl: "https://example.test",
      apiKey: "secret",
      enableBuiltinTools: false,
      browser: BrowserSettings.disabled(),
    });
    agents.push(disabled);
    expect(disabled.browserRuntime).toBeUndefined();

    const enabled = new TaiyiAgent({
      baseUrl: "https://example.test",
      apiKey: "secret",
      enableBuiltinTools: false,
      browser: { mode: "headless" },
    });
    agents.push(enabled);
    expect(enabled.browserRuntime).toBeInstanceOf(BrowserRuntime);
    expect(enabled.options.browser?.mode).toBe("headless");
    expect(
      [...enabled.plugins.toolNames].filter((name) => name.startsWith(BROWSER_TOOL_PREFIX)),
    ).toHaveLength(ACTIONS.length);
    const click = enabled.plugins.getDefinition("taiyiflow-in-chrome__click");
    expect(click?.inputSchema).toEqual({
      type: "object",
      properties: {
        selector: { type: "string" },
        element_ref_id: { type: "string" },
        tab_id: { type: "string" },
      },
      additionalProperties: false,
    });
    expect(
      enabled.plugins.getDefinition("taiyiflow-in-chrome__type")?.inputSchema["required"],
    ).toEqual(["text"]);
  });
});
