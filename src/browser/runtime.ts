import { randomUUID } from "node:crypto";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";

import { redact } from "../errors.js";
import { type ToolCall, ToolResult, toolCallArguments } from "../models/tool.js";
import { ImageUnderstandingService } from "../plugins/media.js";
import {
  type PluginManager,
  type ToolExecutionContext,
  type ToolHandler,
  toolDefinition,
} from "../plugins/manager.js";
import { ConfigClient } from "../transport/capabilities.js";
import type { RestClient } from "../transport/rest.js";
import { isLoginGate } from "./login-gate.js";
import { BrowserNetworkPolicy } from "./network.js";
import { BrowserMode, type BrowserSettings } from "./settings.js";

export const BROWSER_TOOL_PREFIX = "taiyiflow-in-chrome__";
export const LOGIN_GATE_HINT =
  "[系统提示] 当前页面（{url}）看起来是登录或授权页面，" +
  "需要用户本人完成登录、授权或扫码。" +
  "请不要填写或猜测账号、密码、验证码；" +
  "如果后续操作依赖登录状态，请调用 request_user_action 工具，" +
  "说明原因并附上该页面地址，等用户完成后再继续。";

const SSO_LOGIN_URL_RETRY_MS = 30_000;
const CONNECTION_BACKOFF_MS = 30_000;
const CANCELLATION_POLL_MS = 50;
const SCREENSHOT_DIRECTORY = ".snz1dp/browser";
const MAX_ERROR_CHARS = 8192;
const MAX_JS_CHARS = 100_000;
const FULL_PAGE_PIXEL_LIMIT = 16_777_216;

const DOM_GENERATION_SCRIPT =
  "(()=>{if(!window.__taiyiflowDomGeneration){" +
  "window.__taiyiflowDomGeneration=1;const root=document.documentElement||document;" +
  "new MutationObserver(()=>window.__taiyiflowDomGeneration++).observe(root," +
  "{subtree:true,childList:true,attributes:true,characterData:true});}" +
  "return window.__taiyiflowDomGeneration;})()";

type Arguments = Readonly<Record<string, unknown>>;
type Action = (context: ToolExecutionContext, args: Arguments) => Promise<unknown>;

interface Route {
  request(): { url(): string };
  continue(): Promise<void>;
  abort(code: string): Promise<void>;
}

interface Locator {
  click(options: { timeout: number }): Promise<void>;
  fill(value: string, options: { timeout: number }): Promise<void>;
  pressSequentially(value: string, options: { timeout: number }): Promise<void>;
  press(key: string): Promise<void>;
  hover(options: { timeout: number }): Promise<void>;
  selectOption(options: { value?: string; label?: string; timeout: number }): Promise<string[]>;
  isVisible(): Promise<boolean>;
  textContent(): Promise<string | null>;
  innerText(): Promise<string>;
  evaluate(script: string, arg?: unknown): Promise<unknown>;
  boundingBox(): Promise<{ x: number; y: number; width: number; height: number } | null>;
}

interface Page {
  on(event: string, handler: (payload?: unknown) => void): void;
  setDefaultTimeout(timeoutMs: number): void;
  url(): string;
  isClosed(): boolean;
  title(): Promise<string>;
  goto(url: string, options: { timeout: number }): Promise<unknown>;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  viewportSize(): { width: number; height: number } | null;
  waitForSelector(selector: string, options: { timeout: number }): Promise<unknown>;
  waitForFunction(
    pageFunction: string,
    arg: unknown,
    options: { timeout: number },
  ): Promise<unknown>;
  waitForLoadState(state: string, options: { timeout: number }): Promise<unknown>;
  evaluate(pageFunction: string, arg?: unknown): Promise<unknown>;
  screenshot(options: { fullPage: boolean; timeout: number }): Promise<Uint8Array>;
  locator(selector: string): Locator;
  readonly keyboard: { press(key: string): Promise<void> };
}

interface BrowserContext {
  newPage(): Promise<Page>;
  route(pattern: string, handler: (route: Route) => Promise<void>): Promise<void>;
  setDefaultTimeout(timeoutMs: number): void;
  close(): Promise<void>;
}

interface Browser {
  isConnected(): boolean;
  on(event: "disconnected", handler: () => void): void;
  newContext(options: {
    viewport: { width: number; height: number };
    acceptDownloads: boolean;
  }): Promise<BrowserContext>;
  close(): Promise<void>;
}

/** The part of `playwright-core` the runtime calls; the real module satisfies it as is. */
export interface BrowserDriver {
  readonly chromium: {
    launch(options: {
      headless: boolean;
      args: readonly string[];
      executablePath?: string;
    }): Promise<Browser>;
    connectOverCdp(
      endpoint: string,
      options: {
        headers: Readonly<Record<string, string>>;
        timeout: number;
      },
    ): Promise<Browser>;
  };
}

export interface BrowserRuntimeInit {
  /** Replaces the `playwright-core` driver; used by tests and alternative Chromium hosts. */
  readonly driver?: () => Promise<BrowserDriver>;
}

interface ElementRef {
  readonly selector: string;
  readonly generation: number;
}

interface Tab {
  readonly id: string;
  readonly page: Page;
  readonly session: SessionPages;
  readonly refs: Map<string, ElementRef>;
  readonly console: { type: string; text: string }[];
  consoleOverflow: boolean;
}

interface SessionPages {
  readonly context: BrowserContext;
  readonly tabs: Map<string, Tab>;
  activeTabId: string | undefined;
  valid: boolean;
}

class BrowserOperationTimeout extends Error {}

class BrowserOperationCancelled extends Error {}

class BrowserDriverUnavailable extends Error {}

/**
 * Chromium tools for one `TaiyiAgent`. Each flow/session pair owns its own browser
 * context; tabs, element references and console buffers never cross sessions.
 * `playwright-core` is loaded only when the first browser context is needed.
 */
export class BrowserRuntime {
  readonly settings: BrowserSettings;
  readonly networkPolicy: BrowserNetworkPolicy;

  private readonly rest: RestClient;
  private readonly driverLoader: () => Promise<BrowserDriver>;
  private readonly imageUnderstanding: ImageUnderstandingService;
  private readonly sessions = new Map<string, SessionPages>();
  private readonly lock = new Mutex();
  private readonly ssoLock = new Mutex();
  private browser: Browser | undefined;
  private closed = false;
  private nextConnectionAttempt = 0;
  private lastConnectionError: string | undefined;
  private configSsoLoginUrl: string | undefined;
  private configSsoLoginUrlResolved = false;
  private configSsoLoginUrlRetryAt = 0;

  constructor(settings: BrowserSettings, rest: RestClient, init: BrowserRuntimeInit = {}) {
    if (!settings.enabled) {
      throw new RangeError("Disabled browser settings cannot create a runtime");
    }
    this.settings = settings;
    this.rest = rest;
    this.driverLoader = init.driver ?? loadDriver;
    this.networkPolicy = new BrowserNetworkPolicy(settings);
    this.imageUnderstanding = new ImageUnderstandingService(rest);
  }

  register(plugins: PluginManager): void {
    type Specification = readonly [
      string,
      string,
      Readonly<Record<string, unknown>>,
      readonly string[],
      Action,
    ];
    const selectorProperties = {
      selector: stringProperty(),
      element_ref_id: stringProperty(),
      tab_id: stringProperty(),
    };
    const specifications: readonly Specification[] = [
      [
        "tabs_context",
        "List tabs owned by the current SDK session.",
        {},
        [],
        (context) => this.tabs(context),
      ],
      [
        "tabs_create",
        "Create a tab owned by the current SDK session.",
        { url: stringProperty(), activate: booleanProperty() },
        [],
        this.createTabAction,
      ],
      [
        "navigate",
        "Navigate an SDK-owned tab to an allowed HTTP(S) URL.",
        { url: stringProperty(), tab_id: stringProperty() },
        ["url"],
        this.navigateAction,
      ],
      [
        "set_view_size",
        "Set the current tab viewport size.",
        {
          mode: stringProperty(),
          width: integerProperty(),
          height: integerProperty(),
          tab_id: stringProperty(),
        },
        [],
        this.setViewSizeAction,
      ],
      [
        "wait_for",
        "Wait for an element, page text, or network idle.",
        {
          selector: stringProperty(),
          text: stringProperty(),
          network_idle: booleanProperty(),
          timeout_ms: integerProperty(),
          tab_id: stringProperty(),
        },
        [],
        this.waitForAction,
      ],
      ["click", "Click an element in an SDK-owned tab.", selectorProperties, [], this.clickAction],
      [
        "type",
        "Type text into an element in an SDK-owned tab.",
        {
          ...selectorProperties,
          text: stringProperty(),
          clear: booleanProperty(),
          submit: booleanProperty(),
          append: booleanProperty(),
          press_enter: booleanProperty(),
        },
        ["text"],
        this.typeAction,
      ],
      ["hover", "Hover over an element.", selectorProperties, [], this.hoverAction],
      [
        "scroll",
        "Scroll the page or an element.",
        {
          selector: stringProperty(),
          tab_id: stringProperty(),
          delta_x: integerProperty(),
          delta_y: integerProperty(),
        },
        [],
        this.scrollAction,
      ],
      [
        "select_option",
        "Select an option by value or label.",
        {
          ...selectorProperties,
          value: stringProperty(),
          label: stringProperty(),
          text: stringProperty(),
        },
        [],
        this.selectOptionAction,
      ],
      [
        "press_key",
        "Press a key or supported modifier combination.",
        {
          key: stringProperty(),
          modifiers: { type: "array", items: stringProperty() },
          tab_id: stringProperty(),
        },
        ["key"],
        this.pressKeyAction,
      ],
      [
        "get_element_info",
        "Read structured element information.",
        selectorProperties,
        [],
        this.elementInfoAction,
      ],
      [
        "get_element_ref",
        "Create a navigation and DOM-generation-bound element reference.",
        { selector: stringProperty(), tab_id: stringProperty() },
        ["selector"],
        this.elementRefAction,
      ],
      [
        "read_text",
        "Read bounded page or element text.",
        {
          selector: stringProperty(),
          tab_id: stringProperty(),
          max_characters: integerProperty(),
          max_chars: integerProperty(),
        },
        [],
        this.readTextAction,
      ],
      [
        "read_console",
        "Read bounded console messages from an SDK-owned tab.",
        { limit: integerProperty(), tab_id: stringProperty() },
        [],
        this.readConsoleAction,
      ],
      [
        "execute_js",
        "Execute JavaScript only when the independent script switch is enabled.",
        { code: stringProperty(), tab_id: stringProperty() },
        ["code"],
        this.executeJsAction,
      ],
    ];
    for (const [action, description, properties, required, handler] of specifications) {
      const name = BROWSER_TOOL_PREFIX + action;
      plugins.register(name, this.toolHandler(handler.bind(this)), {
        definition: toolDefinition(name, description, properties, { required }),
      });
    }
    const screenshot = BROWSER_TOOL_PREFIX + "screenshot";
    plugins.register(screenshot, (context, call) => this.screenshotTool(context, call), {
      definition: toolDefinition(
        screenshot,
        "Save a bounded PNG screenshot in the session workspace.",
        {
          full_page: booleanProperty(),
          understand: booleanProperty(),
          input: stringProperty(),
          input_value: stringProperty(),
          tab_id: stringProperty(),
        },
      ),
    });
    const setBrowserType = BROWSER_TOOL_PREFIX + "set_browser_type";
    plugins.register(
      setBrowserType,
      (context, call) =>
        Promise.resolve(
          ToolResult.fail(
            call.id,
            "set_browser_type is not supported (Chromium-only): the Node SDK browser runtime " +
              "cannot switch browser type or UserAgent presets. Do not retry this tool; continue " +
              "with the default Chromium browser.",
          ),
        ),
      {
        definition: toolDefinition(
          setBrowserType,
          "Not supported: the SDK browser runtime is Chromium-only.",
          { os: stringProperty(), browser: stringProperty() },
          { required: ["os", "browser"] },
        ),
      },
    );
    plugins.registerCloseable(this);
    plugins.registerSessionCleanup((sessionId) => this.closeSession(sessionId));
  }

  /** Closes every context of one session; a remote browser itself stays connected. */
  async closeSession(sessionId: string): Promise<void> {
    if (this.closed) {
      return;
    }
    await this.lock.run(async () => {
      const suffix = `\0${sessionId}`;
      for (const [key, session] of [...this.sessions]) {
        if (key.endsWith(suffix)) {
          this.sessions.delete(key);
          await closeQuietly(session.context);
        }
      }
    });
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    await this.lock.run(async () => {
      for (const session of this.sessions.values()) {
        await closeQuietly(session.context);
      }
      this.sessions.clear();
      if (this.browser && this.settings.mode === BrowserMode.HEADLESS) {
        await closeQuietly(this.browser);
      }
      this.browser = undefined;
    });
    this.imageUnderstanding.close();
  }

  private toolHandler(handler: Action): ToolHandler {
    return async (context, call) => {
      try {
        return ToolResult.ok(
          call.id,
          await this.run(context, () => handler(context, toolCallArguments(call))),
        );
      } catch (error) {
        return ToolResult.fail(call.id, this.safeError(error));
      }
    };
  }

  private async screenshotTool(context: ToolExecutionContext, call: ToolCall): Promise<ToolResult> {
    const args = toolCallArguments(call);
    try {
      if (typeof args["path"] === "string" && args["path"].trim()) {
        return ToolResult.fail(
          call.id,
          "screenshot does not accept a custom path: screenshots are always saved to the " +
            `session workspace (${SCREENSHOT_DIRECTORY}/). Remove the path argument and use the ` +
            "returned path instead.",
        );
      }
      const result = (await this.run(context, () => this.screenshot(context, args))) as Record<
        string,
        unknown
      >;
      if (booleanValue(args, "understand", false)) {
        await this.addImageUnderstanding(context, result, args);
      }
      return ToolResult.ok(call.id, result);
    } catch (error) {
      return ToolResult.fail(call.id, this.safeError(error));
    }
  }

  /** Serializes browser actions and enforces the action timeout and the caller's cancellation. */
  private run<T>(context: ToolExecutionContext, operation: () => Promise<T>): Promise<T> {
    return this.lock.run(() => this.execute(context, operation));
  }

  private async execute<T>(context: ToolExecutionContext, operation: () => Promise<T>): Promise<T> {
    if (this.closed) {
      throw new Error("Browser runtime is closed");
    }
    this.key(context);
    if (isCancelled(context)) {
      throw new Error("Browser operation cancelled before execution");
    }
    const running = operation();
    // A late failure of an abandoned operation must not surface as an unhandled rejection.
    running.catch(() => undefined);
    const cancellation = watchCancellation(context);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new BrowserOperationTimeout()),
        this.settings.actionTimeoutMs,
      );
      timer.unref?.();
    });
    try {
      return await Promise.race([running, timeout, cancellation.promise]);
    } catch (error) {
      if (error instanceof BrowserOperationTimeout || error instanceof BrowserOperationCancelled) {
        this.invalidate(this.key(context));
        throw error instanceof BrowserOperationTimeout
          ? new Error("Browser operation timed out")
          : new Error("Browser operation cancelled");
      }
      throw error;
    } finally {
      clearTimeout(timer);
      cancellation.stop();
    }
  }

  private async tabs(context: ToolExecutionContext): Promise<Record<string, unknown>> {
    const session = this.session(context);
    const result: Record<string, unknown> = { tabs: [] };
    if (session) {
      result["tabs"] = await Promise.all(
        [...session.tabs.values()].map(async (tab) => this.tabJson(tab, session)),
      );
      if (session.activeTabId) {
        result["active_tab_id"] = session.activeTabId;
      }
    }
    result["browser_type"] = "chromium";
    result["mode"] = this.settings.mode;
    return result;
  }

  private async createTabAction(context: ToolExecutionContext, args: Arguments) {
    const session = await this.openSession(context);
    if (session.tabs.size >= this.settings.maxPagesPerSession) {
      throw new Error("Maximum pages per session reached");
    }
    const tab = await this.createTab(session);
    await this.navigateTab(tab, text(args, "url", "about:blank"));
    if (!booleanValue(args, "activate", true)) {
      session.activeTabId = undefined;
    }
    return this.withLoginGateHint(tab, await this.tabJson(tab, session));
  }

  private async navigateAction(context: ToolExecutionContext, args: Arguments) {
    const tab = await this.tab(context, args, true);
    await this.navigateTab(tab, text(args, "url", ""));
    return this.withLoginGateHint(tab, await this.tabJson(tab, tab.session));
  }

  private async setViewSizeAction(context: ToolExecutionContext, args: Arguments) {
    const tab = await this.tab(context, args, true);
    const mode = text(args, "mode", "desktop");
    let size: { width: number; height: number };
    if (mode === "desktop") {
      size = { width: 1280, height: 720 };
    } else if (mode === "mobile") {
      size = { width: 375, height: 812 };
    } else if (mode === "custom") {
      size = { width: integer(args, "width", 0), height: integer(args, "height", 0) };
    } else {
      throw new RangeError("Unknown viewport mode");
    }
    if (!within(size.width, 200, 4096) || !within(size.height, 200, 4096)) {
      throw new RangeError("Viewport dimensions must be between 200 and 4096");
    }
    await tab.page.setViewportSize(size);
    tab.refs.clear();
    const result = await this.tabJson(tab, tab.session);
    result["width"] = size.width;
    result["height"] = size.height;
    return result;
  }

  private async waitForAction(context: ToolExecutionContext, args: Arguments) {
    const tab = await this.tab(context, args, false);
    const timeout = bounded(integer(args, "timeout_ms", 15_000), 1, 30_000);
    const selector = text(args, "selector", "");
    const pageText = text(args, "text", "");
    const networkIdle = booleanValue(args, "network_idle", false);
    if (!selector && !pageText && !networkIdle) {
      throw new RangeError("wait_for requires selector, text, or network_idle");
    }
    if (selector) {
      await tab.page.waitForSelector(selector, { timeout });
    } else if (pageText) {
      await tab.page.waitForFunction(
        "text => document.body && document.body.innerText.includes(text)",
        pageText,
        { timeout },
      );
    }
    if (networkIdle) {
      await tab.page.waitForLoadState("networkidle", { timeout });
    }
    return { waited: true };
  }

  private async clickAction(context: ToolExecutionContext, args: Arguments) {
    const tab = await this.tab(context, args, false);
    await (await this.locator(tab, args)).click({ timeout: this.timeoutMs() });
    return this.withLoginGateHint(tab, { clicked: true });
  }

  private async typeAction(context: ToolExecutionContext, args: Arguments) {
    const tab = await this.tab(context, args, false);
    const locator = await this.locator(tab, args);
    const value = args["text"];
    if (typeof value !== "string") {
      throw new RangeError("type requires text");
    }
    const clear =
      "clear" in args ? booleanValue(args, "clear", true) : !booleanValue(args, "append", false);
    const submit =
      "submit" in args
        ? booleanValue(args, "submit", false)
        : booleanValue(args, "press_enter", false);
    if (clear) {
      await locator.fill(value, { timeout: this.timeoutMs() });
    } else {
      await locator.pressSequentially(value, { timeout: this.timeoutMs() });
    }
    if (submit) {
      await locator.press("Enter");
    }
    return { typed: true };
  }

  private async hoverAction(context: ToolExecutionContext, args: Arguments) {
    const tab = await this.tab(context, args, false);
    await (await this.locator(tab, args)).hover({ timeout: this.timeoutMs() });
    return { hovered: true };
  }

  private async scrollAction(context: ToolExecutionContext, args: Arguments) {
    const tab = await this.tab(context, args, false);
    const deltaX = bounded(integer(args, "delta_x", 0), -100_000, 100_000);
    const deltaY = bounded(integer(args, "delta_y", 300), -100_000, 100_000);
    const selector = await this.selector(tab, args, false);
    const script = "(el, delta) => el.scrollBy(delta[0], delta[1])";
    if (selector) {
      await tab.page.locator(selector).evaluate(script, [deltaX, deltaY]);
    } else {
      await tab.page.evaluate("delta => window.scrollBy(delta[0], delta[1])", [deltaX, deltaY]);
    }
    return { delta_x: deltaX, delta_y: deltaY };
  }

  private async selectOptionAction(context: ToolExecutionContext, args: Arguments) {
    const tab = await this.tab(context, args, false);
    const locator = await this.locator(tab, args);
    const value = text(args, "value", "");
    const label = "label" in args ? text(args, "label", "") : text(args, "text", "");
    if (Boolean(value) === Boolean(label)) {
      throw new RangeError("select_option requires exactly one of value or label");
    }
    return value
      ? locator.selectOption({ value, timeout: this.timeoutMs() })
      : locator.selectOption({ label, timeout: this.timeoutMs() });
  }

  private async pressKeyAction(context: ToolExecutionContext, args: Arguments) {
    const tab = await this.tab(context, args, false);
    const key = text(args, "key", "");
    if (!key || key.length > 64) {
      throw new RangeError("A bounded key is required");
    }
    const modifiers: Readonly<Record<string, string>> = {
      alt: "Alt",
      ctrl: "Control",
      shift: "Shift",
      meta: "Meta",
    };
    const parts: string[] = [];
    const rawModifiers = args["modifiers"];
    if (Array.isArray(rawModifiers)) {
      for (const modifier of rawModifiers) {
        const mapped = typeof modifier === "string" ? modifiers[modifier.toLowerCase()] : undefined;
        if (!mapped) {
          throw new RangeError("Unsupported key modifier");
        }
        parts.push(mapped);
      }
    }
    parts.push(key);
    await tab.page.keyboard.press(parts.join("+"));
    return { pressed: true };
  }

  private async elementInfoAction(context: ToolExecutionContext, args: Arguments) {
    const tab = await this.tab(context, args, false);
    const selector = await this.selector(tab, args, true);
    const locator = tab.page.locator(selector);
    const result: Record<string, unknown> = {
      selector,
      visible: await locator.isVisible(),
      text: limit((await locator.textContent()) ?? "", this.settings.maxReadTextCharacters),
      value: limit(String(await locator.evaluate("el => el.value == null ? '' : el.value")), 4000),
      outer_html: limit(String(await locator.evaluate("el => el.outerHTML")), 8000),
      attributes: await locator.evaluate(
        "el => Object.fromEntries(Array.from(el.attributes).map(a => [a.name, a.value]))",
      ),
    };
    const box = await locator.boundingBox();
    if (box) {
      result["bounds"] = box;
    }
    return result;
  }

  private async elementRefAction(context: ToolExecutionContext, args: Arguments) {
    const tab = await this.tab(context, args, false);
    const selector = text(args, "selector", "");
    if (!selector) {
      throw new RangeError("get_element_ref requires selector");
    }
    const locator = tab.page.locator(selector);
    const generation = await this.domGeneration(tab);
    const reference = `el-${randomUUID()}`;
    tab.refs.set(reference, { selector, generation });
    return {
      element_ref_id: reference,
      selector,
      tab_id: tab.id,
      url: tab.page.url(),
      text: limit((await locator.textContent()) ?? "", this.settings.maxReadTextCharacters),
      outer_html: limit(String(await locator.evaluate("el => el.outerHTML")), 8000),
    };
  }

  private async readTextAction(context: ToolExecutionContext, args: Arguments) {
    const tab = await this.tab(context, args, false);
    const requested =
      "max_characters" in args
        ? integer(args, "max_characters", this.settings.maxReadTextCharacters)
        : integer(args, "max_chars", this.settings.maxReadTextCharacters);
    const maximum = bounded(requested, 1, this.settings.maxReadTextCharacters);
    const selector = await this.selector(tab, args, false);
    const pageText = await tab.page.locator(selector || "body").innerText();
    return {
      text: limit(pageText, maximum),
      truncated: pageText.length > maximum,
    };
  }

  private async readConsoleAction(context: ToolExecutionContext, args: Arguments) {
    const tab = await this.tab(context, args, false);
    const count = bounded(
      integer(args, "limit", this.settings.maxConsoleMessages),
      1,
      this.settings.maxConsoleMessages,
    );
    const messages: { type: string; text: string }[] = [];
    let characters = 0;
    let truncated = false;
    for (const entry of tab.console.slice(-count)) {
      if (characters + entry.text.length > 64_000) {
        truncated = true;
        break;
      }
      messages.push({ type: entry.type, text: entry.text });
      characters += entry.text.length;
    }
    return { messages, truncated: truncated || tab.consoleOverflow };
  }

  private async executeJsAction(context: ToolExecutionContext, args: Arguments) {
    if (!this.settings.executeJsEnabled) {
      throw new Error("execute_js requires BrowserSettings.executeJsEnabled=true");
    }
    const tab = await this.tab(context, args, false);
    const code = text(args, "code", "");
    if (!code || code.length > MAX_JS_CHARS) {
      throw new RangeError("A non-empty, bounded JavaScript expression is required");
    }
    const converted = JSON.parse(JSON.stringify(await tab.page.evaluate(code))) as unknown;
    if (JSON.stringify(converted)?.length > MAX_JS_CHARS) {
      throw new RangeError("JavaScript result exceeds the size limit");
    }
    return converted;
  }

  private async screenshot(context: ToolExecutionContext, args: Arguments) {
    const tab = await this.tab(context, args, false);
    const workspace = context.workspace;
    if (workspace === undefined) {
      throw new Error("Screenshot requires a session workspace");
    }
    const fullPage = booleanValue(args, "full_page", false);
    if (fullPage) {
      const pixels = Number(
        await tab.page.evaluate(
          "() => Math.max(document.documentElement.scrollWidth, innerWidth)" +
            " * Math.max(document.documentElement.scrollHeight, innerHeight)",
        ),
      );
      if (pixels > FULL_PAGE_PIXEL_LIMIT) {
        throw new RangeError("Full-page screenshot exceeds the pixel limit");
      }
    }
    const content = Buffer.from(await tab.page.screenshot({ fullPage, timeout: this.timeoutMs() }));
    if (content.length > this.settings.maxScreenshotBytes) {
      throw new RangeError("Screenshot exceeds the configured byte limit");
    }
    const relative = `${SCREENSHOT_DIRECTORY}/${randomUUID()}.png`;
    try {
      await persistScreenshot(workspace, relative, content);
    } catch (error) {
      throw new Error("Unable to persist screenshot in the session workspace", { cause: error });
    }
    const viewport = tab.page.viewportSize();
    const result = await this.tabJson(tab, tab.session);
    Object.assign(result, {
      path: relative,
      bytes: content.length,
      format: "png",
      viewport_width: viewport?.width ?? 0,
      viewport_height: viewport?.height ?? 0,
    });
    return result;
  }

  private async addImageUnderstanding(
    context: ToolExecutionContext,
    result: Record<string, unknown>,
    args: Arguments,
  ): Promise<void> {
    const understandingArguments = {
      path: result["path"],
      input: "input" in args ? text(args, "input", "") : text(args, "input_value", ""),
      screenshot_width_px: result["viewport_width"],
      screenshot_height_px: result["viewport_height"],
    };
    try {
      result["image_understanding"] = await this.imageUnderstanding.understandScreenshot(
        context,
        understandingArguments,
      );
    } catch (error) {
      result["image_understanding_error"] = this.safeError(error);
    }
  }

  /** Read-only login-page probe: appends a hint to the result; never fails the action. */
  private async withLoginGateHint(
    tab: Tab,
    result: Record<string, unknown>,
  ): Promise<Record<string, unknown> | string> {
    if (!this.settings.loginGateDetection) {
      return result;
    }
    try {
      const url = tab.page.url();
      if (!isLoginGate(url, this.settings.loginPathPatterns, await this.resolvedSsoLoginUrl())) {
        return result;
      }
      return `${JSON.stringify(result)}\n\n${LOGIN_GATE_HINT.replace("{url}", url)}`;
    } catch {
      return result;
    }
  }

  /** The explicit setting wins; otherwise `/config` is read once and a failure is not retried for 30 seconds. */
  private async resolvedSsoLoginUrl(): Promise<string | undefined> {
    if (this.settings.ssoLoginUrl !== undefined) {
      return this.absolutize(this.settings.ssoLoginUrl);
    }
    if (this.configSsoLoginUrlResolved) {
      return this.configSsoLoginUrl;
    }
    return this.ssoLock.run(async () => {
      if (this.configSsoLoginUrlResolved) {
        return this.configSsoLoginUrl;
      }
      if (Date.now() < this.configSsoLoginUrlRetryAt) {
        return undefined;
      }
      let ssoLoginUrl: string | undefined;
      try {
        ssoLoginUrl = (await new ConfigClient(this.rest).getServiceConfig()).ssoLoginUrl;
      } catch {
        this.configSsoLoginUrlRetryAt = Date.now() + SSO_LOGIN_URL_RETRY_MS;
        return undefined;
      }
      this.configSsoLoginUrl = this.absolutize(ssoLoginUrl);
      this.configSsoLoginUrlResolved = true;
      return this.configSsoLoginUrl;
    });
  }

  private absolutize(value: string | undefined): string | undefined {
    if (!value) {
      return undefined;
    }
    try {
      return /^[a-z][a-z0-9+.-]*:/i.test(value)
        ? value
        : new URL(value, `${this.rest.baseUrl}/`).href;
    } catch {
      return undefined;
    }
  }

  private session(context: ToolExecutionContext): SessionPages | undefined {
    const key = this.key(context);
    const existing = this.sessions.get(key);
    if (!existing) {
      return undefined;
    }
    if (!existing.valid || !this.browser?.isConnected()) {
      this.sessions.delete(key);
      void closeQuietly(existing.context);
      return undefined;
    }
    return existing;
  }

  private async openSession(context: ToolExecutionContext): Promise<SessionPages> {
    const existing = this.session(context);
    if (existing) {
      return existing;
    }
    await this.ensureBrowser();
    const browserContext = await this.browser!.newContext({
      viewport: { width: 1280, height: 720 },
      acceptDownloads: false,
    });
    browserContext.setDefaultTimeout(this.timeoutMs());
    await browserContext.route("**/*", async (route) => {
      if (await this.networkPolicy.isAllowed(route.request().url())) {
        await route.continue();
      } else {
        await route.abort("blockedbyclient");
      }
    });
    const created: SessionPages = {
      context: browserContext,
      tabs: new Map(),
      activeTabId: undefined,
      valid: true,
    };
    this.sessions.set(this.key(context), created);
    return created;
  }

  private async ensureBrowser(): Promise<void> {
    if (this.browser?.isConnected()) {
      return;
    }
    const now = Date.now();
    if (now < this.nextConnectionAttempt) {
      const retryIn = Math.ceil((this.nextConnectionAttempt - now) / 1000);
      const last = this.lastConnectionError ? `; last failure: ${this.lastConnectionError}` : "";
      throw new Error(`Browser connection backoff is active, retry in about ${retryIn}s${last}`);
    }
    let connected: Browser;
    try {
      const driver = await this.driverLoader();
      connected =
        this.settings.mode === BrowserMode.HEADLESS
          ? await driver.chromium.launch({
              headless: true,
              args: this.settings.launchArguments,
              ...(this.settings.executablePath
                ? { executablePath: this.settings.executablePath }
                : {}),
            })
          : await driver.chromium.connectOverCdp(this.settings.remoteEndpoint!, {
              headers: { ...this.settings.remoteHeaders },
              timeout: this.timeoutMs(),
            });
    } catch (error) {
      this.nextConnectionAttempt = now + CONNECTION_BACKOFF_MS;
      this.lastConnectionError = this.failureReason(error);
      if (error instanceof BrowserDriverUnavailable) {
        throw error;
      }
      const remote = this.settings.mode === BrowserMode.REMOTE_CDP;
      const summary = remote
        ? `Unable to connect to remote Chromium at ${this.settings.redactedRemoteHost()}`
        : "Unable to start fixed local Chromium";
      throw new Error(`${summary}: ${this.lastConnectionError}`, { cause: error });
    }
    this.browser = connected;
    connected.on("disconnected", () => {
      if (this.browser !== connected) {
        return;
      }
      this.nextConnectionAttempt = Date.now() + CONNECTION_BACKOFF_MS;
      this.lastConnectionError = "browser disconnected";
      for (const session of this.sessions.values()) {
        session.valid = false;
      }
    });
    this.nextConnectionAttempt = 0;
    this.lastConnectionError = undefined;
  }

  private async createTab(session: SessionPages): Promise<Tab> {
    const page = await session.context.newPage();
    page.setDefaultTimeout(this.timeoutMs());
    const tab: Tab = {
      id: randomUUID(),
      page,
      session,
      refs: new Map(),
      console: [],
      consoleOverflow: false,
    };
    session.tabs.set(tab.id, tab);
    session.activeTabId = tab.id;
    page.on("console", (message) => {
      const entry = message as { type: string; text: string };
      if (tab.console.length >= this.settings.maxConsoleMessages) {
        tab.console.shift();
        tab.consoleOverflow = true;
      }
      tab.console.push({ type: entry.type, text: limit(entry.text, 4000) });
    });
    page.on("close", () => this.invalidateTab(tab));
    page.on("crash", () => this.invalidateTab(tab));
    page.on("domcontentloaded", () => tab.refs.clear());
    await this.navigateTab(tab, "about:blank");
    return tab;
  }

  private async tab(context: ToolExecutionContext, args: Arguments, create: boolean) {
    const session = create ? await this.openSession(context) : this.session(context);
    if (!session) {
      throw new Error("No browser tab exists; call tabs_create first");
    }
    const requested = text(args, "tab_id", "");
    const tab = session.tabs.get(requested || (session.activeTabId ?? ""));
    if (!tab || !session.valid || tab.page.isClosed()) {
      throw new RangeError("Tab is not owned by this session or is no longer valid");
    }
    return tab;
  }

  private async locator(tab: Tab, args: Arguments): Promise<Locator> {
    return tab.page.locator(await this.selector(tab, args, true));
  }

  /** A reference is usable only in the tab and DOM generation that created it. */
  private async selector(tab: Tab, args: Arguments, required: boolean): Promise<string> {
    const reference = text(args, "element_ref_id", "");
    if (reference) {
      const element = tab.refs.get(reference);
      if (!element || element.generation !== (await this.domGeneration(tab))) {
        throw new RangeError("Element reference is stale or belongs to another tab/session");
      }
      return element.selector;
    }
    const selector = text(args, "selector", "");
    if (selector.length > 2000 || (required && !selector)) {
      throw new RangeError("A valid selector or element_ref_id is required");
    }
    return selector;
  }

  private async domGeneration(tab: Tab): Promise<number> {
    return Number(await tab.page.evaluate(DOM_GENERATION_SCRIPT));
  }

  private async navigateTab(tab: Tab, url: string): Promise<void> {
    const validated = await this.networkPolicy.validate(url);
    if (url !== "about:blank" || tab.page.url() !== "about:blank") {
      await tab.page.goto(validated, { timeout: this.timeoutMs() });
    }
    await this.networkPolicy.validate(tab.page.url());
    tab.refs.clear();
  }

  private invalidateTab(tab: Tab): void {
    tab.refs.clear();
    tab.session.tabs.delete(tab.id);
    if (tab.session.activeTabId === tab.id) {
      tab.session.activeTabId = tab.session.tabs.keys().next().value;
    }
  }

  private invalidate(key: string): void {
    const session = this.sessions.get(key);
    if (session) {
      session.valid = false;
    }
  }

  private async tabJson(tab: Tab, session: SessionPages): Promise<Record<string, unknown>> {
    return {
      tab_id: tab.id,
      title: limit(await tab.page.title(), 1000),
      url: tab.page.url(),
      active: session.activeTabId === tab.id,
    };
  }

  private key(context: ToolExecutionContext): string {
    if (!context.flowId?.trim() || !context.sessionId.trim()) {
      throw new RangeError("Browser tools require trusted flow_id and session_id");
    }
    return `${context.flowId}\0${context.sessionId}`;
  }

  private failureReason(error: unknown): string {
    // Playwright reports launch failures as a multi-line call log; the first line names the cause.
    const line = this.safeError(error).split("\n").find((candidate) => candidate.trim());
    return limit(line?.trim() ?? "unknown error", 300);
  }

  private safeError(error: unknown): string {
    let message = error instanceof Error ? error.message : String(error);
    if (!message) {
      message = error instanceof Error ? error.constructor.name : "Error";
    }
    if (this.settings.remoteEndpoint) {
      message = message.split(this.settings.remoteEndpoint).join("[redacted-endpoint]");
    }
    for (const secret of Object.values(this.settings.remoteHeaders)) {
      if (secret) {
        message = message.split(secret).join("[redacted-header]");
      }
    }
    return limit(redact(message), MAX_ERROR_CHARS);
  }

  private timeoutMs(): number {
    return this.settings.actionTimeoutMs;
  }
}

/** Registers the Chromium tools; returns `undefined` for disabled or absent settings. */
export function registerBrowserTools(
  plugins: PluginManager,
  rest: RestClient,
  settings: BrowserSettings | undefined,
): BrowserRuntime | undefined {
  if (!settings?.enabled) {
    return undefined;
  }
  const runtime = new BrowserRuntime(settings, rest);
  runtime.register(plugins);
  return runtime;
}

async function loadDriver(): Promise<BrowserDriver> {
  let module: unknown;
  try {
    // The variable keeps the optional peer dependency out of static resolution.
    const specifier = "playwright-core";
    module = await import(specifier);
  } catch (error) {
    throw new BrowserDriverUnavailable(
      "playwright-core is not installed: it is an optional peer dependency of the browser tools",
      { cause: error },
    );
  }
  return module as BrowserDriver;
}

async function persistScreenshot(
  workspace: string,
  relative: string,
  content: Buffer,
): Promise<void> {
  const root = await realpath(path.resolve(workspace));
  const output = path.resolve(root, relative);
  if (!isWithin(root, output)) {
    throw new RangeError("Screenshot path escapes the workspace");
  }
  await mkdir(path.dirname(output), { recursive: true });
  if (!isWithin(root, await realpath(path.dirname(output)))) {
    throw new RangeError("Screenshot directory escapes the workspace");
  }
  await writeFile(output, content, { flag: "wx" });
}

function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function watchCancellation(context: ToolExecutionContext): {
  promise: Promise<never>;
  stop: () => void;
} {
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  let stopFlag = false;
  const promise = new Promise<never>((_resolve, reject) => {
    const cancel = () => {
      if (!stopFlag) {
        reject(new BrowserOperationCancelled());
      }
    };
    if (context.signal) {
      if (context.signal.aborted) {
        cancel();
        return;
      }
      onAbort = cancel;
      context.signal.addEventListener("abort", onAbort, { once: true });
    } else if (context.cancellationRequested) {
      timer = setInterval(() => {
        if (context.cancellationRequested?.()) {
          cancel();
        }
      }, CANCELLATION_POLL_MS);
      timer.unref?.();
    }
  });
  promise.catch(() => undefined);
  return {
    promise,
    stop: () => {
      stopFlag = true;
      clearInterval(timer);
      if (onAbort) {
        context.signal?.removeEventListener("abort", onAbort);
      }
    },
  };
}

function isCancelled(context: ToolExecutionContext): boolean {
  return context.signal?.aborted === true || context.cancellationRequested?.() === true;
}

async function closeQuietly(resource: { close(): Promise<void> } | undefined): Promise<void> {
  try {
    await resource?.close();
  } catch {
    // The browser or context is already gone.
  }
}

class Mutex {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation, operation);
    this.tail = result.catch(() => undefined);
    return result;
  }
}

function stringProperty(): { type: "string" } {
  return { type: "string" };
}

function integerProperty(): { type: "integer" } {
  return { type: "integer" };
}

function booleanProperty(): { type: "boolean" } {
  return { type: "boolean" };
}

function text(args: Arguments, name: string, fallback: string): string {
  const value = args[name];
  return typeof value === "string" ? value : fallback;
}

function integer(args: Arguments, name: string, fallback: number): number {
  const value = args[name];
  return typeof value === "number" && Number.isInteger(value) ? value : fallback;
}

function booleanValue(args: Arguments, name: string, fallback: boolean): boolean {
  const value = args[name];
  return typeof value === "boolean" ? value : fallback;
}

function bounded(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(maximum, value));
}

function within(value: number, minimum: number, maximum: number): boolean {
  return minimum <= value && value <= maximum;
}

function limit(value: string, maximum: number): string {
  return value.length <= maximum ? value : `${value.slice(0, maximum)}...`;
}
