import {
  PluginManager,
  RestClient,
  ToolCall,
  type ToolExecutionContext,
  type ToolResult,
} from "../../src/index.js";
import { BrowserRuntime, type BrowserDriver } from "../../src/browser/runtime.js";
import { BrowserMode, BrowserSettings } from "../../src/browser/settings.js";

/** In-memory stand-in for `playwright-core`; nothing here starts a process. */
export class FakePage {
  currentUrl = "about:blank";
  size = { width: 1280, height: 720 };
  readonly keyboard = {
    pressed: "",
    async press(key: string): Promise<void> {
      this.pressed = key;
    },
  };
  readonly handlers = new Map<string, (payload?: unknown) => void>();
  generation = 1;
  value = "";
  clicked = false;
  closed = false;
  blockWait = false;
  /** Makes `url()` throw, like a page whose target is gone. */
  broken = false;
  selectedOption: Record<string, unknown> = {};

  on(event: string, handler: (payload?: unknown) => void): void {
    this.handlers.set(event, handler);
  }

  emit(event: string, payload?: unknown): void {
    this.handlers.get(event)?.(payload);
  }

  locator(): FakeLocator {
    return new FakeLocator(this);
  }

  setDefaultTimeout(): void {}

  async title(): Promise<string> {
    return "Fake page";
  }

  isClosed(): boolean {
    return this.closed;
  }

  url(): string {
    if (this.broken) {
      throw new Error("Target page, context or browser has been closed");
    }
    return this.currentUrl;
  }

  async goto(url: string): Promise<void> {
    this.currentUrl = url;
  }

  async setViewportSize(size: { width: number; height: number }): Promise<void> {
    this.size = size;
  }

  viewportSize(): { width: number; height: number } {
    return this.size;
  }

  async waitForSelector(): Promise<void> {
    if (this.blockWait) {
      await new Promise<void>(() => undefined);
    }
  }

  async waitForFunction(): Promise<void> {}

  async waitForLoadState(): Promise<void> {}

  async evaluate(script: string): Promise<unknown> {
    if (script.includes("__taiyiflowDomGeneration")) {
      return this.generation;
    }
    if (script.includes("scrollWidth")) {
      return 1280 * 720;
    }
    return { value: this.value };
  }

  async screenshot(): Promise<Uint8Array> {
    return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  }
}

export class FakeLocator {
  constructor(private readonly page: FakePage) {}

  async click(): Promise<void> {
    this.page.clicked = true;
  }

  async fill(value: string): Promise<void> {
    this.page.value = value;
  }

  async pressSequentially(value: string): Promise<void> {
    this.page.value += value;
  }

  async press(value: string): Promise<void> {
    this.page.keyboard.pressed = value;
  }

  async hover(): Promise<void> {}

  async selectOption(options: Record<string, unknown>): Promise<string[]> {
    this.page.selectedOption = options;
    return ["selected"];
  }

  async isVisible(): Promise<boolean> {
    return true;
  }

  async textContent(): Promise<string> {
    return "element text";
  }

  async innerText(): Promise<string> {
    return "page text";
  }

  async evaluate(script: string): Promise<unknown> {
    if (script.includes("outerHTML")) {
      return "<button>element text</button>";
    }
    if (script.includes("attributes")) {
      return { id: "action" };
    }
    if (script.includes("scrollBy")) {
      return null;
    }
    return this.page.value;
  }

  async boundingBox(): Promise<{ x: number; y: number; width: number; height: number }> {
    return { x: 1, y: 2, width: 3, height: 4 };
  }
}

export class FakeContext {
  readonly pages: FakePage[] = [];
  closed = false;
  readonly routes: string[] = [];
  readonly routeHandlers: ((route: FakeRoute) => Promise<void>)[] = [];

  setDefaultTimeout(): void {}

  async newPage(): Promise<FakePage> {
    const page = new FakePage();
    this.pages.push(page);
    return page;
  }

  async route(pattern: string, handler: (route: FakeRoute) => Promise<void>): Promise<void> {
    this.routes.push(pattern);
    this.routeHandlers.push(handler);
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

export class FakeRoute {
  readonly actions: string[] = [];

  constructor(readonly target: string) {}

  request(): { url(): string } {
    return { url: () => this.target };
  }

  async continue(): Promise<void> {
    this.actions.push("continue");
  }

  async abort(code: string): Promise<void> {
    this.actions.push(`abort:${code}`);
  }
}

export class FakeBrowser {
  readonly contexts: FakeContext[] = [];
  readonly contextOptions: Record<string, unknown>[] = [];
  closed = false;
  connected = true;
  private disconnected: (() => void) | undefined;

  isConnected(): boolean {
    return this.connected;
  }

  on(_event: "disconnected", handler: () => void): void {
    this.disconnected = handler;
  }

  disconnect(): void {
    this.connected = false;
    this.disconnected?.();
  }

  async newContext(options: Record<string, unknown>): Promise<FakeContext> {
    this.contextOptions.push(options);
    const context = new FakeContext();
    this.contexts.push(context);
    return context;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.connected = false;
  }
}

export class FakeDriver {
  readonly launches: Record<string, unknown>[] = [];
  readonly connections: { endpoint: string; headers: Readonly<Record<string, string>> }[] = [];
  /** When set, the next connection attempt fails with this message. */
  failure: string | undefined;

  constructor(readonly browser: FakeBrowser) {}

  get chromium(): BrowserDriver["chromium"] {
    return {
      launch: async (options) => {
        if (this.failure) {
          throw new Error(this.failure);
        }
        this.launches.push(options);
        return this.browser as unknown as Awaited<ReturnType<BrowserDriver["chromium"]["launch"]>>;
      },
      connectOverCdp: async (endpoint, options) => {
        if (this.failure) {
          throw new Error(this.failure);
        }
        this.connections.push({ endpoint, headers: options.headers });
        return this.browser as unknown as Awaited<
          ReturnType<BrowserDriver["chromium"]["connectOverCdp"]>
        >;
      },
    };
  }
}

export function browserContext(
  sessionId = "session-a",
  init: Partial<ToolExecutionContext> = {},
): ToolExecutionContext {
  return { sessionId, flowId: "flow-a", ...init };
}

export function unusedRest(): RestClient {
  return new RestClient("http://127.0.0.1:1", { apiKey: "not-used" });
}

export function browserRuntime(
  settings = new BrowserSettings({ mode: BrowserMode.HEADLESS }),
  rest = unusedRest(),
): { runtime: BrowserRuntime; driver: FakeDriver; browser: FakeBrowser } {
  const browser = new FakeBrowser();
  const driver = new FakeDriver(browser);
  const runtime = new BrowserRuntime(settings, rest, { driver: async () => driver });
  return { runtime, driver, browser };
}

export async function execute(
  plugins: PluginManager,
  action: string,
  args: Record<string, unknown> = {},
  context: ToolExecutionContext = browserContext(),
): Promise<ToolResult> {
  return plugins.execute(
    context,
    ToolCall.fromWire({ id: "call-1", name: "taiyiflow-in-chrome__" + action, arguments: args }),
  );
}
