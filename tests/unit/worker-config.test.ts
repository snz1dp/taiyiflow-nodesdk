import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { BrowserSettings } from "../../src/browser/settings.js";
import {
  applyRequestDefaults,
  buildWorker,
  ChatRequest,
  ConfigurationError,
  createJsonLogger,
  loadWorkerExtensions,
  PermissionDecision,
  PRIVATE_KEY_ERROR,
  PrivateKeyWorkerAuth,
  resolveConfigPath,
  resolveRequestDefaults,
  runWorker,
  ToolCall,
  WorkerAuthType,
  WorkerConfig,
  WorkerIdentity,
  WorkerRole,
  type DigitalWorker,
  type ExtensionLoader,
  PermissionGate,
  PermissionPolicy,
  runWorkerCli as main,
  SkillSyncMode,
  type WorkerExtensions,
} from "../../src/index.js";

const BASE = `
base_url: https://taiyi.test
auth:
  type: api_key
  token-secret: TEST_TOKEN
identity:
  worker-id: worker-1
  display-name: Worker
`;

const VALIDATOR = { ext: { validator: { validate: () => {} } } };
const secrets = { TEST_TOKEN: "secret-token" };

const loader =
  (modules: Record<string, Record<string, unknown>>): ExtensionLoader =>
  async (specifier) => {
    const module = modules[specifier];
    if (module === undefined) {
      throw new Error(`missing module ${specifier}`);
    }
    return module;
  };

const temporary: string[] = [];
const workers: DigitalWorker[] = [];

function workspace(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "ty-worker-config-"));
  temporary.push(directory);
  return directory;
}

const REQUIRED = "auth:\n  type: api_key\n  token_secret: TEST_TOKEN\n";
const parse = (source: string): WorkerConfig =>
  WorkerConfig.parse(
    `${source.includes("auth:") ? "" : REQUIRED}${source.includes("workspace:") ? "" : "workspace: .\n"}${source}`,
  );

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

afterEach(async () => {
  for (const created of workers.splice(0)) {
    await created.close();
  }
  for (const directory of temporary.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("WorkerConfig", () => {
  it("accepts kebab-case and snake_case keys and applies the documented defaults", () => {
    const parsed = parse(`
base_url: https://taiyi.test
workspace: .
auth:
  type: api_key
  token_secret: TEST_TOKEN
identity:
  worker_id: worker-1
  display_name: Worker
execution:
  concurrency: 2
  connect_timeout: PT30S
health_check:
  port: 8081
extensions:
  identity_validator: ext#validator
`);
    expect(parsed.baseUrl).toBe("https://taiyi.test");
    expect(parsed.execution).toEqual({
      concurrency: 2,
      connectTimeoutMs: 30_000,
      drainTimeoutMs: 30_000,
      requestTimeoutMs: 30_000,
      streamIdleTimeoutMs: 1_200_000,
      toolExecutionTimeoutMs: undefined,
    });
    expect(parsed.healthCheck).toEqual({ port: 8081, host: "127.0.0.1" });
    expect(parsed.recoveryPolicy).toBe("auto");
    expect(parsed.permissionPolicy).toBe("confirm");
    expect(parsed.approvalChannel).toBe("platform");
    expect(parsed.collaborationClientType).toBe("");
    expect(parsed.outbox).toEqual({
      maxEntries: 1000,
      maxEntryBytes: 1024 * 1024,
      maxTotalBytes: 16 * 1024 * 1024,
      maxRetries: 32,
    });
    expect(parsed.tools).toMatchObject({
      builtinTools: false,
      allowedShellCommands: [],
      media: false,
      requestUserAction: false,
      shellCommandTimeoutMs: 30_000,
      subtask: { maxTasks: 16, maxParallelism: 4, timeoutMs: 3_600_000 },
      browser: {
        mode: "disabled",
        actionTimeoutMs: 15_000,
        maxPagesPerSession: 10,
        executeJsEnabled: false,
        permissionMode: "",
        loginGateDetection: true,
        loginPathPatterns: [],
        ssoLoginUrl: undefined,
      },
    });
    expect(parsed.tools.skills).toMatchObject({
      enabled: true,
      platformEnabled: true,
      defaultNames: [],
      toleratePlatformFailure: true,
      syncMode: SkillSyncMode.DISABLED,
    });
    expect(parsed.mcp).toEqual({ enabled: true, requestTimeoutMs: 30_000 });
    expect(parsed.request).toEqual({
      inputType: "chat",
      outputType: "chat",
      autoLoopEnabled: false,
      imageGeneration: "auto",
      relationSessions: [],
    });
  });

  it("loads the browser section and resolves its secrets only when settings are created", () => {
    const parsed = parse(`
base_url: https://taiyi.test
tools:
  browser:
    mode: remote_cdp
    action_timeout: PT5S
    max_pages_per_session: 3
    execute_js_enabled: true
    allowed_hosts: [localhost]
    allowed_cidrs: [127.0.0.0/8]
    remote_endpoint_secret: TAIYIFLOW_CDP_ENDPOINT
    remote_authorization_secret: TAIYIFLOW_CDP_AUTHORIZATION
    permission_mode: skip_all_permission_checks
    login_gate_detection: false
    login_path_patterns: ['/auth/oauth']
    sso_login_url: https://sso.example.com/login
`);
    const browser = parsed.tools.browser;
    expect(browser).toMatchObject({
      mode: "remote_cdp",
      actionTimeoutMs: 5_000,
      maxPagesPerSession: 3,
      executeJsEnabled: true,
      allowedHosts: ["localhost"],
      allowedCidrs: ["127.0.0.0/8"],
      remoteEndpointSecret: "TAIYIFLOW_CDP_ENDPOINT",
      remoteAuthorizationSecret: "TAIYIFLOW_CDP_AUTHORIZATION",
      permissionMode: "skip_all_permission_checks",
      loginGateDetection: false,
      loginPathPatterns: ["/auth/oauth"],
      ssoLoginUrl: "https://sso.example.com/login",
    });
    expect(() => browser.createSettings({})).toThrow(
      /Secret is missing or blank: TAIYIFLOW_CDP_AUTHORIZATION/,
    );
    expect(() => browser.createSettings({ TAIYIFLOW_CDP_AUTHORIZATION: "Bearer private" })).toThrow(
      /remote CDP endpoint is required/,
    );
    const settings = browser.createSettings({
      TAIYIFLOW_CDP_ENDPOINT: "wss://browser.example/cdp?token=top-secret",
      TAIYIFLOW_CDP_AUTHORIZATION: "Bearer private",
    });
    expect(settings.mode).toBe("remote_cdp");
    expect(settings.actionTimeoutMs).toBe(5_000);
    expect(settings.remoteHeaders).toEqual({ Authorization: "Bearer private" });
    expect(settings.redactedRemoteHost()).toBe("wss://browser.example");
    expect(JSON.stringify(browser)).not.toMatch(/top-secret|Bearer private/);
  });

  it("applies browser limits through the shared settings validation", () => {
    const source = (limits: string) => `
base_url: https://taiyi.test
tools:
  browser:
    mode: headless
${limits}`;
    expect(parse(source("    max_pages_per_session: 0"))).toBeDefined();
    expect(() =>
      parse(source("    max_pages_per_session: 0")).tools.browser.createSettings({}),
    ).toThrow(/Browser resource limits/);
    expect(() =>
      parse(source("    allowed_cidrs: [10.0.0.0/44]")).tools.browser.createSettings({}),
    ).toThrow(/Invalid CIDR/);
    expect(
      parse(source("    permission_mode: unknown")).tools.browser.createSettings({}).enabled,
    ).toBe(true);
  });

  it("takes a plain number as milliseconds and an explicit value over the default", () => {
    const parsed = parse(`
base_url: https://taiyi.test
execution:
  connect-timeout: 1500
  tool-execution-timeout: PT2M
recovery-policy: manual
permission-policy: auto
approval:
  channel: local
collaboration-client-type: assistant
`);
    expect(parsed.execution.connectTimeoutMs).toBe(1500);
    expect(parsed.execution.toolExecutionTimeoutMs).toBe(120_000);
    expect(parsed.recoveryPolicy).toBe("manual");
    expect(parsed.permissionPolicy).toBe("auto");
    expect(parsed.approvalChannel).toBe("local");
    expect(parsed.collaborationClientType).toBe("assistant");
    expect(Object.values(WorkerAuthType)).toEqual([
      "api_key",
      "jwt",
      "persistent_token",
      "sso_ticket",
      "rs256_private_key",
    ]);
    expect(Object.values(WorkerRole)).toEqual(["collaboration_worker", "primary_cli"]);
  });

  it("loads a file and reports an unreadable one", async () => {
    const directory = workspace();
    const file = path.join(directory, "worker.yml");
    writeFileSync(file, "base_url: https://taiyi.test\nworkspace: .\n" + REQUIRED);
    expect((await WorkerConfig.load(file)).baseUrl).toBe("https://taiyi.test");
    await expect(WorkerConfig.load(path.join(directory, "missing.yml"))).rejects.toThrow(
      "Unable to load worker YAML configuration",
    );
  });

  const invalid: [string, string, RegExp][] = [
    ["a missing base URL", "workspace: .\n", /base_url is required/],
    ["broken YAML", "base_url: [unclosed\n", /Unable to load worker YAML configuration/],
    [
      "a non-mapping document",
      "value: 1\nbase_url: https://taiyi.test\nworkspace: .\nauth: 1\n",
      /auth must be a mapping/,
    ],
    [
      "service_base_url",
      "base_url: https://taiyi.test\nservice_base_url: https://x\n",
      /service_base_url/,
    ],
    [
      "an out-of-range health port",
      "base_url: https://taiyi.test\nhealth_check:\n  port: 70000\n",
      /health_check.port/,
    ],
    [
      "zero concurrency",
      "base_url: https://taiyi.test\nexecution:\n  concurrency: 0\n",
      /must be positive/,
    ],
    [
      "a non-integer concurrency",
      "base_url: https://taiyi.test\nexecution:\n  concurrency: 1.5\n",
      /execution.concurrency/,
    ],
    [
      "a non-PT duration",
      "base_url: https://taiyi.test\nexecution:\n  connect_timeout: soon\n",
      /ISO-8601/,
    ],
    [
      "a zero duration",
      "base_url: https://taiyi.test\nexecution:\n  connect_timeout: PT0S\n",
      /ISO-8601/,
    ],
    [
      "a negative idle timeout",
      "base_url: https://taiyi.test\nexecution:\n  stream_idle_timeout: -1\n",
      /non-negative/,
    ],
    ["an unknown auth type", "base_url: https://taiyi.test\nauth:\n  type: oauth\n", /auth.type/],
    [
      "non-list permission rules",
      "base_url: https://taiyi.test\npermission:\n  rules: not-a-list\n",
      /permission.rules/,
    ],
    [
      "a string permission rule",
      "base_url: https://taiyi.test\npermission:\n  rules: [just-a-string]\n",
      /permission.rules/,
    ],
    [
      "a list of categories",
      "base_url: https://taiyi.test\npermission:\n  categories: [shell]\n",
      /permission.categories/,
    ],
    [
      "a browser mode",
      "base_url: https://taiyi.test\ntools:\n  browser:\n    mode: headed\n",
      /tools.browser.mode/,
    ],
    [
      "a non-disabled skill sync",
      "base_url: https://taiyi.test\ntools:\n  skills:\n    sync_mode: always\n",
      /sync-mode/,
    ],
    [
      "a zero outbox limit",
      "base_url: https://taiyi.test\noutbox:\n  max_entries: 0\n",
      /outbox limits/,
    ],
    [
      "an unknown image generation mode",
      "base_url: https://taiyi.test\nrequest:\n  image_generation: sometimes\n",
      /image-generation/,
    ],
    [
      "an unknown request type",
      "base_url: https://taiyi.test\nrequest:\n  request_type: shout\n",
      /request-type/,
    ],
    [
      "a blank relation session",
      "base_url: https://taiyi.test\nrequest:\n  relation_sessions: [s-1, ' ']\n",
      /blank/,
    ],
    [
      "too many relation sessions",
      "base_url: https://taiyi.test\nrequest:\n  relation_sessions: [a, b, c, d, e, f]\n",
      /at most 5/,
    ],
    [
      "a negative auto-loop bound",
      "base_url: https://taiyi.test\nrequest:\n  auto_loop_max_rounds: -1\n",
      /autoLoopMaxRounds/,
    ],
    [
      "instruction directories",
      "base_url: https://taiyi.test\nrequest:\n  instruction_directories: [/tmp]\n",
      /instruction-directories/,
    ],
    [
      "a request client type",
      "base_url: https://taiyi.test\nrequest:\n  client_type: phone\n",
      /client-type/,
    ],
  ];
  it("requires a workspace", () => {
    expect(() => WorkerConfig.parse(`${REQUIRED}base_url: https://taiyi.test\n`)).toThrow(
      "workspace is required",
    );
    expect(() => WorkerConfig.parse("- a\n- b\n")).toThrow(
      "Worker configuration must be a mapping",
    );
  });

  for (const [name, fragment, message] of invalid) {
    it(`rejects ${name}`, () => {
      expect(() => parse(fragment)).toThrow(message);
    });
  }

  it("maps request defaults and leaves them opt-in", () => {
    const parsed = parse(`
base_url: https://taiyi.test
request:
  request-type: agent
  model: model-a
  reasoning: true
  internet-search: false
  knowledge-scopes: [scope-a]
  knowledge-docs: [doc-a]
  auto-loop-enabled: true
  auto-loop-max-rounds: 3
  image-generation: "ON"
  group-id: group-1
  relation-sessions: [s-1, s-2]
  agent-app-id: app-1
  agent-app-owner-id: owner-1
  client-context-dir: /context
  long-term-memory-enabled: true
  cross-session-memory-enabled: false
  default-flow-id: flow-default
`);
    expect(parsed.request).toEqual({
      requestType: "agent",
      inputType: "chat",
      outputType: "chat",
      model: "model-a",
      reasoning: true,
      internetSearch: false,
      knowledgeScopes: ["scope-a"],
      knowledgeDocs: ["doc-a"],
      autoLoopEnabled: true,
      autoLoopMaxRounds: 3,
      imageGeneration: "on",
      groupId: "group-1",
      relationSessions: ["s-1", "s-2"],
      agentAppId: "app-1",
      agentAppOwnerId: "owner-1",
      clientContextDir: "/context",
      longTermMemoryEnabled: true,
      crossSessionMemoryEnabled: false,
    });
    expect(parsed.defaultFlowId).toBe("flow-default");
  });

  it("adds no request fields on the wire when the section is absent", () => {
    const request = ChatRequest.fromWire({ input_value: "hello" });
    applyRequestDefaults(
      resolveRequestDefaults(parse("base_url: https://taiyi.test\n").request),
      request,
    );
    const wire = ChatRequest.toWire(request);
    expect(wire).toMatchObject({ input_type: "chat", output_type: "chat" });
    expect(wire).not.toHaveProperty("model");
    expect(wire).not.toHaveProperty("image_generation_enabled");
    expect(wire).not.toHaveProperty("knowledge_scopes");
    expect(wire).not.toHaveProperty("relation_sessions");
  });
});

describe("WorkerConfig.createAuth", () => {
  const source = (auth: string): WorkerConfig =>
    parse(`base_url: https://taiyi.test\nauth:\n${auth}`);

  it("resolves each secret by its environment variable name", () => {
    const apiKey = source("  type: api_key\n  token_secret: TEST_TOKEN");
    expect(apiKey.createAuth(secrets).accessToken()).toBe("secret-token");
    expect(apiKey.createAuth(secrets).supportsRefresh).toBe(false);
    expect(
      source("  type: jwt\n  token_secret: TEST_TOKEN").createAuth(secrets).accessToken(),
    ).toBe("secret-token");
    expect(JSON.stringify(apiKey)).not.toContain("secret-token");
  });

  it("refuses a blank or missing secret without echoing its value", () => {
    expect(() => source("  type: api_key\n  token_secret: TEST_TOKEN").createAuth({})).toThrow(
      "Secret is missing or blank: TEST_TOKEN",
    );
    expect(() =>
      source("  type: api_key\n  token_secret: TEST_TOKEN").createAuth({ TEST_TOKEN: "  " }),
    ).toThrow("Secret is missing or blank: TEST_TOKEN");
    expect(() => source("  type: api_key").createAuth(secrets)).toThrow(
      "Secret is missing or blank: <unset>",
    );
  });

  it("requires the encrypted credential files for a persistent token", () => {
    const directory = workspace();
    const token = source(
      `  type: persistent_token
  token_secret: TEST_TOKEN
  device_id: device-1
  credential_file: ${directory}/secure/credentials.bin
  key_file: ${directory}/secure/key.bin`,
    ).createAuth(secrets);
    expect(token.deviceId).toBe("device-1");
    expect(token.humanAccount).toBe(true);
    expect(token.supportsRefresh).toBe(true);
    expect(() =>
      source("  type: persistent_token\n  token_secret: TEST_TOKEN").createAuth(secrets),
    ).toThrow(/auth.credential-file and auth.key-file/);
  });

  it("requires the encrypted credential files for a deploy ticket and falls back to the worker device ID", () => {
    const directory = workspace();
    const files = `  credential_file: ${directory}/secure/credentials.enc\n  key_file: ${directory}/secure/credentials.bin`;
    const ticket = source(`  type: sso_ticket\n  token_secret: TEST_TOKEN\n${files}`).createAuth(
      secrets,
    );
    // 配置里没有 device_id 时由 Worker 自己生成
    expect(ticket.deviceId).toMatch(/^[0-9a-f]{32}$/);
    expect(ticket.humanAccount).toBe(true);
    const worker = parse(
      `base_url: https://taiyi.test\ndevice_id: device-1\nauth:\n  type: sso_ticket\n  token_secret: TEST_TOKEN\n${files}`,
    );
    expect(worker.createAuth(secrets).deviceId).toBe("device-1");
    expect(() =>
      source("  type: sso_ticket\n  token_secret: TEST_TOKEN").createAuth(secrets),
    ).toThrow(/auth.credential-file and auth.key-file/);
    expect(() =>
      source(`  type: sso_ticket\n  token_secret: TEST_TOKEN\n${files}`).createAuth({}),
    ).toThrow(/A deploy ticket is required/);
  });

  describe("auth.secrets-file", () => {
    const directory = (): string => workspace();
    const secretsFile = (dir: string, contents: string): string => {
      const file = path.join(dir, "taiyiflow-worker.secrets.json");
      writeFileSync(file, contents);
      return file;
    };
    const fromFile = (auth: string): WorkerConfig =>
      parse(`base_url: https://taiyi.test\nauth:\n  type: api_key\n${auth}`);

    it("reads the token and the optional principal credential without touching the environment", () => {
      const dir = directory();
      const file = secretsFile(
        dir,
        JSON.stringify({ token: "file-token", "principal-credential": "tyac-file" }),
      );
      const config = fromFile(`  secrets_file: ${file}`);
      expect(config.auth.secretsFile).toBe(file);
      expect(JSON.stringify(config)).not.toContain("file-token");
      const tokenOnly = fromFile(
        `  secrets_file: ${secretsFile(directory(), '{"token":"file-token"}')}`,
      );
      expect(tokenOnly.createAuth({}).accessToken()).toBe("file-token");
      expect(tokenOnly.createAuth({}).principalCredential).toBeUndefined();
      const created = config.createAuth({ TEST_TOKEN: "env-token", TYAC: "tyac-env" });
      expect(created.accessToken()).toBe("file-token");
      expect(created.principalCredential).toBe("tyac-file");
      expect(created.humanAccount).toBe(false);
    });

    it("provides the initial token of a persistent token", () => {
      const dir = directory();
      const file = secretsFile(
        dir,
        '{"token":"persistent-file","principal-credential":"tyac-file"}',
      );
      const created = parse(
        `base_url: https://taiyi.test
workspace: ${dir}/worker
auth:
  type: persistent_token
  device_id: device-1
  credential_file: ${dir}/secure/credentials.enc
  key_file: ${dir}/secure/credentials.key
  secrets_file: ${file}`,
      ).createAuth({ TEST_TOKEN: "env-token" });
      expect(created.humanAccount).toBe(true);
      expect(created.deviceId).toBe("device-1");
      expect(created.principalCredential).toBe("tyac-file");
    });

    it("is exclusive with the two *-secret names and names only fields and the path", () => {
      const dir = directory();
      const file = secretsFile(dir, '{"token":"file-token"}');
      const cases = [
        `  token_secret: TEST_TOKEN\n  secrets_file: ${file}`,
        `  principal_credential_secret: TYAC\n  secrets_file: ${file}`,
        `  private_key_secret: TAIYI_PRIVATE_KEY\n  secrets_file: ${file}`,
      ];
      for (const source of cases) {
        const error = (() => {
          try {
            fromFile(source).createAuth({});
            return undefined;
          } catch (caught) {
            return caught as Error;
          }
        })();
        expect(error).toBeInstanceOf(ConfigurationError);
        expect(error?.message).toContain(file);
        expect(error?.message).toMatch(/auth\.secrets-file/);
        expect(error?.message).not.toContain("file-token");
      }
      expect(() => fromFile(cases[0]!).createAuth({})).toThrow(
        /auth\.secrets-file cannot be combined with auth\.token-secret/,
      );
      expect(() => fromFile(cases[1]!).createAuth({})).toThrow(
        /auth\.secrets-file cannot be combined with auth\.principal-credential-secret/,
      );
      expect(() => fromFile(cases[2]!).createAuth({})).toThrow(
        /auth\.secrets-file cannot be combined with auth\.private-key-secret/,
      );
    });

    it("fails on a missing file, invalid JSON or a missing token, naming the path only", () => {
      const dir = directory();
      const secret = "sk-file-secret-value";
      const cases = [
        path.join(dir, "missing.json"),
        secretsFile(directory(), `{"token":"${secret}" invalid`),
        secretsFile(directory(), JSON.stringify({ "principal-credential": secret })),
        secretsFile(directory(), JSON.stringify({ token: secret, "principal-credential": 42 })),
      ];
      for (const file of cases) {
        const error = (() => {
          try {
            fromFile(`  secrets_file: ${file}`).createAuth({});
            return undefined;
          } catch (caught) {
            return caught as Error;
          }
        })();
        expect(error, file).toBeInstanceOf(ConfigurationError);
        expect(error?.message, file).toContain(file);
        expect(error?.message, file).not.toContain(secret);
      }
      expect(() => fromFile(`  secrets_file: ${cases[0]}`).createAuth({})).toThrow(
        /Unable to read auth\.secrets-file/,
      );
      expect(() => fromFile(`  secrets_file: ${cases[1]}`).createAuth({})).toThrow(
        /must be a JSON object/,
      );
      expect(() => fromFile(`  secrets_file: ${cases[2]}`).createAuth({})).toThrow(
        /missing the "token" key/,
      );
    });

    it("keeps the tyac- prefix check for the file's principal credential", () => {
      const dir = directory();
      const file = secretsFile(dir, '{"token":"file-token","principal-credential":"plain"}');
      expect(() => fromFile(`  secrets_file: ${file}`).createAuth({})).toThrow(/tyac-/);
    });
  });

  it("overlays the principal credential from its own variable", () => {
    const parsed = source(
      "  type: api_key\n  token_secret: TEST_TOKEN\n  principal_credential_secret: TYAC",
    );
    expect(parsed.createAuth({ ...secrets, TYAC: "tyac-abc123" }).principalCredential).toBe(
      "tyac-abc123",
    );
    expect(() => parsed.createAuth(secrets)).toThrow("Secret is missing or blank: TYAC");
    expect(() => parsed.createAuth({ ...secrets, TYAC: "plain" })).toThrow(/tyac-/);
  });
});

describe("exported deploy configuration", () => {
  it("loads the desktop export as is and builds the worker from it", async () => {
    // Shape produced by the desktop app's export: worker.yml without plaintext secrets plus a
    // secrets file next to it. Kept in step with the other two SDKs (kebab-case, UPPERCASE enums).
    const dir = workspace();
    const secretsFile = path.join(dir, "taiyiflow-worker.secrets.json");
    const ticket = "one-time-ticket";
    const credential = "tyac-export-sample";
    writeFileSync(
      secretsFile,
      JSON.stringify({ token: ticket, "principal-credential": credential }),
    );
    const file = path.join(dir, "worker.yml");
    writeFileSync(
      file,
      `base-url: https://gateway.example.com/taiyi/backend
auth-base-url: https://gateway.example.com
auth:
  type: SSO_TICKET
  secrets-file: ${secretsFile}
  credential-file: ${dir}/secure/credentials.enc
  key-file: ${dir}/secure/credentials.key
identity:
  worker-id: 3f2a9c1e-1111-4222-8333-444455556666
  display-name: "研发助理"
  role: COLLABORATION_WORKER
workspace: ${dir}/worker
state-dir: ${dir}/state
extensions:
  identity-validator: taiyiflow-sdk/worker#ConfiguredIdentityValidator
`,
    );
    const config = await WorkerConfig.load(file);
    expect(config.auth.type).toBe(WorkerAuthType.SSO_TICKET);
    expect(config.auth.deviceId).toBe("");
    expect(config.identity.role).toBe(WorkerRole.COLLABORATION_WORKER);
    expect(config.identity.displayName).toBe("研发助理");
    expect(JSON.stringify(config)).not.toContain(ticket);
    expect(JSON.stringify(config)).not.toContain(credential);

    // The package self-reference resolves to the built-in validator; no extra wiring is needed.
    const extensions = await loadWorkerExtensions(config, (specifier) =>
      specifier === "taiyiflow-sdk/worker"
        ? import("../../src/worker/index.js")
        : Promise.reject(new Error(`unexpected extension ${specifier}`)),
    );
    expect(() =>
      extensions.identityValidator.validate(
        new WorkerIdentity("3f2a9c1e-1111-4222-8333-444455556666", "研发助理"),
        WorkerRole.COLLABORATION_WORKER,
        [],
      ),
    ).not.toThrow();
    expect(() =>
      extensions.identityValidator.validate(
        new WorkerIdentity("another-assistant", "研发助理"),
        WorkerRole.COLLABORATION_WORKER,
        [],
      ),
    ).toThrow(/identity\.worker-id/);

    const auth = config.createAuth({});
    expect(auth.humanAccount).toBe(true);
    expect(auth.deviceId).toMatch(/^[0-9a-f]{32}$/);
    expect(auth.principalCredential).toBe(credential);
    expect(auth.accessToken()).not.toContain(credential);

    const created = buildWorker(config, extensions, {});
    workers.push(created);
    expect(created.identity?.workerId).toBe("3f2a9c1e-1111-4222-8333-444455556666");
    expect(created.identity?.displayName).toBe("研发助理");
    expect(JSON.stringify(created.healthStatus())).not.toContain(ticket);
  });
});

describe("loadWorkerExtensions", () => {
  it("loads each extension, instantiating classes without arguments", async () => {
    class Validator {
      validate() {}
    }
    class Hook {
      onReady() {}
    }
    const registrar = { register: () => ({}) };
    const resolver = { resolve: () => ({}) };
    const loaded = await loadWorkerExtensions(
      parse(`${BASE}extensions:
  identity-validator: ext#validator
  worker-registrar: ext#registrar
  task-handler: ext#handler
  task-reporter: ext#reporter
  approval-handler: ext#approver
  approval-audit: ext#audit
  subtask-mcp-resolver: ext#resolver
  hooks: [ext#hook, ext#otherHook]
`),
      loader({
        ext: {
          validator: Validator,
          registrar,
          resolver,
          handler: { execute: () => {} },
          reporter: { running: () => {} },
          approver: { onPermission: () => "allow" },
          audit: { record: () => {} },
          hook: Hook,
          otherHook: { onReady: () => {} },
        },
      }),
    );
    expect(loaded.identityValidator).toBeInstanceOf(Validator);
    expect(loaded.workerRegistrar).toBe(registrar);
    expect(loaded.taskHandler).toBeDefined();
    expect(loaded.taskReporter).toBeDefined();
    expect(loaded.approvalHandler).toBeDefined();
    expect(loaded.approvalAudit).toBeDefined();
    expect(loaded.subtaskMcpResolver).toBe(resolver);
    expect(loaded.hooks).toHaveLength(2);
    expect(loaded.hooks[0]).toBeInstanceOf(Hook);
  });

  it("requires an identity validator", async () => {
    await expect(
      loadWorkerExtensions(parse("base_url: https://taiyi.test\n"), loader({})),
    ).rejects.toThrow("extensions.identity-validator is required");
  });

  it("reports an unloadable extension, a missing method and a malformed path", async () => {
    const base = parse(
      `${BASE}extensions:
  identity-validator: ext#validator
  task-handler: ext#missing
  approval-handler: ext#validator
  hooks: [ext#hook]
`,
    );
    await expect(
      loadWorkerExtensions(base, loader({ ext: { validator: { validate: () => {} } } })),
    ).rejects.toThrow("Unable to load extension: ext#missing");
    await expect(
      loadWorkerExtensions(
        base,
        loader({ ext: { validator: { validate: () => {} }, missing: {} } }),
      ),
    ).rejects.toThrow("Extension ext#missing does not provide execute()");
    await expect(
      loadWorkerExtensions(
        parse(
          "base_url: https://taiyi.test\nextensions:\n  identity-validator: ext#validator\n  hooks: ['#hook']\n",
        ),
        loader(VALIDATOR),
      ),
    ).rejects.toThrow("Invalid extension path: #hook");
  });

  it("resolves a relative extension path against the working directory", async () => {
    const directory = workspace();
    const file = path.join(directory, "validator.mjs");
    writeFileSync(file, "export class Validator {\n  validate() {}\n}\n");
    const seen: string[] = [];
    const loaded = await loadWorkerExtensions(
      parse(`base_url: https://taiyi.test\nextensions:\n  identity-validator: ${file}#Validator\n`),
      async (specifier) => {
        seen.push(specifier);
        return import(specifier);
      },
    );
    expect(seen).toEqual([pathToFileURL(file).href]);
    expect(typeof loaded.identityValidator.validate).toBe("function");
    expect(loaded.hooks).toEqual([]);
  });
});

describe("buildWorker", () => {
  const build = (source: string, extensions: Partial<WorkerExtensions> = {}) => {
    const created = buildWorker(
      parse(
        `${
          source.includes("worker-id")
            ? ""
            : "identity:\n  worker-id: worker-1\n  display-name: Worker\n"
        }${source.replace("$WORKSPACE", workspace())}`,
      ),
      {
        identityValidator: { validate: () => {} },
        hooks: [],
        ...extensions,
      },
      secrets,
    );
    workers.push(created);
    return created;
  };

  it("wires identity, abilities, execution limits, client type and request defaults", () => {
    const created = build(`
base_url: https://taiyi.test
workspace: $WORKSPACE
execution:
  concurrency: 4
collaboration-client-type: agentbot
identity:
  worker-id: worker-1
  display-name: Worker
  abilities: [shell, files]
  role: primary_cli
  device-name: node-worker
request:
  model: model-a
`);
    expect(created.identity?.workerId).toBe("worker-1");
    expect(created.role).toBe("primary_cli");
    expect(created.abilities.map((ability) => ability.name).sort()).toEqual(["files", "shell"]);
    expect(created.concurrency).toBe(4);
    expect(created.baseUrl).toBe("https://taiyi.test");
    expect(created.workspace).toContain(`${path.join(tmpdir(), "ty-worker-config-")}`);
  });

  it("wires browser settings and the browser permission mode into the agent", async () => {
    const created = build(`
base_url: https://taiyi.test
workspace: $WORKSPACE
tools:
  browser:
    mode: headless
    permission_mode: skip_all_permission_checks
`);
    const agentOptions = (
      created as unknown as { agentOptions: { browser: BrowserSettings | undefined } }
    ).agentOptions;
    expect(agentOptions.browser?.mode).toBe("headless");
    const hook = (
      created as unknown as {
        agentOptions: {
          permissionHook: {
            policy: PermissionGate;
          };
        };
      }
    ).agentOptions.permissionHook;
    expect(hook.policy.settings.browserPermissionMode).toBe("skip_all_permission_checks");
    expect(
      (
        await hook.policy.onPermission(
          "s-1",
          ToolCall.fromWire({ id: "tc-1", name: "taiyiflow-in-chrome__click" }),
        )
      ).decision,
    ).toBe(PermissionDecision.ALLOW);

    const plain = build("base_url: https://taiyi.test\nworkspace: $WORKSPACE");
    expect(
      (plain as unknown as { agentOptions: { browser: BrowserSettings | undefined } }).agentOptions
        .browser,
    ).toBeUndefined();
  });

  it("wires subtask limits, default-on skills and platform MCP into the worker", () => {
    const created = build(`
base_url: https://taiyi.test
workspace: $WORKSPACE
tools:
  subtask:
    max-tasks: 2
    max-parallelism: 1
    timeout: PT1M
`);
    const internals = created as unknown as {
      subtaskLimits: Record<string, number>;
      skills: unknown;
      mcp: Record<string, unknown> | undefined;
    };
    expect(internals.subtaskLimits).toEqual({ maxTasks: 2, maxParallelism: 1, timeoutMs: 60_000 });
    // Skills and platform MCP assemble by default; nothing is carried in the dispatch.
    expect(internals.skills).toMatchObject({ platformEnabled: true });
    expect(internals.mcp).toEqual({ requestTimeoutMs: 30_000 });
    const skilled = build(`
base_url: https://taiyi.test
workspace: $WORKSPACE
tools:
  skills:
    enabled: false
    platform-enabled: false
    default-names: [skill-a]
mcp:
  enabled: false
`) as unknown as { skills: unknown; mcp: unknown };
    expect(skilled.skills).toBeUndefined();
    expect(skilled.mcp).toBeUndefined();
  });

  it("wires the default flow and the SERVER_DEFAULT sentinel into the session handler", () => {
    const handlerOf = (created: unknown): { defaultFlowId: string } =>
      (created as { sessionHandler: { defaultFlowId: string } }).sessionHandler;
    expect(
      handlerOf(build("base_url: https://taiyi.test\nrequest:\n  default-flow-id: flow-default\n"))
        .defaultFlowId,
    ).toBe("flow-default");
    expect(
      handlerOf(
        build("base_url: https://taiyi.test\nrequest:\n  default-flow-id: SERVER_DEFAULT\n"),
      ).defaultFlowId,
    ).toBe("SERVER_DEFAULT");
    expect(handlerOf(build("base_url: https://taiyi.test")).defaultFlowId).toBe("");
  });

  it("wires YAML permission rules, write confirmation and categories into the gate", async () => {
    const created = build(`
base_url: https://taiyi.test
permission-policy: confirm
permission:
  rules:
    - action: deny
      tool-name: shell
      command-prefix: git push
    - action: ask
      tool-name: schedule_delete
    - action: bogus
      tool-name: read_file
  write-confirmation: direct
  categories:
    file: readonly
    bogus: auto
`);
    const hook = (
      created as unknown as {
        agentOptions: {
          permissionHook: {
            policy: PermissionGate;
            evaluate: (
              sessionId: string,
              call: ReturnType<typeof ToolCall.fromWire>,
            ) => Promise<{ decision: PermissionDecision }>;
          };
        };
      }
    ).agentOptions.permissionHook;
    const call = (name: string, command?: string) =>
      hook.evaluate(
        "s-1",
        ToolCall.fromWire({ id: "tc-1", name, ...(command ? { arguments: { command } } : {}) }),
      );
    const gate = (name: string, command?: string) =>
      hook.policy.onPermission(
        "s-1",
        ToolCall.fromWire({ id: "tc-1", name, ...(command ? { arguments: { command } } : {}) }),
      );
    expect((await gate("shell", "git status")).decision).toBe(PermissionDecision.ASK);
    expect(
      (
        await hook.policy.onPermission(
          "s-1",
          ToolCall.fromWire({ id: "tc-3", name: "shell", arguments: { command: "git push" } }),
        )
      ).decision,
    ).toBe(PermissionDecision.DENY);
    expect(
      (
        await hook.policy.onPermission(
          "s-1",
          ToolCall.fromWire({ id: "tc-2", name: "schedule_delete" }),
        )
      ).decision,
    ).toBe(PermissionDecision.ASK);
    await expect(call("schedule_delete")).rejects.toThrow("Platform approval is unavailable");
    expect(hook.policy.settings.policy).toBe(PermissionPolicy.CONFIRM);
    expect(hook.policy.settings.writeConfirmation).toBe("direct");
    expect(hook.policy.settings.rules.map((rule: { action: string }) => rule.action)).toEqual([
      "deny",
      "ask",
      "ask",
    ]);
    expect(hook.policy.settings.categoryPolicies).toEqual({ file: "readonly" });
  });

  it("reports health without credentials and reports stopping after close", async () => {
    const created = build("base_url: https://taiyi.test\nworkspace: $WORKSPACE\n");
    expect(created.healthStatus()).toMatchObject({
      status: "degraded",
      state: "offline",
      connected: false,
      active_tasks: 0,
    });
    expect(JSON.stringify(created.healthStatus())).not.toContain("secret-token");
    await created.close();
    expect(created.healthStatus()["status"]).toBe("stopping");
  });
});

describe("runWorker", () => {
  it("loads the deploy template and its extension module", async () => {
    const root = fileURLToPath(new URL("../../", import.meta.url));
    const template = readFileSync(path.join(root, "deploy/worker.yml"), "utf8");
    expect(template).not.toMatch(/(\bsk-|Bearer )[A-Za-z0-9]/);
    const config = WorkerConfig.parse(
      template.replace(
        "identity-validator: /extensions/worker-extensions.mjs#identityValidator",
        `identity-validator: ${path.join(root, "deploy/worker-extensions.mjs")}#identityValidator`,
      ),
    );
    const extensions = await loadWorkerExtensions(config, (specifier) => import(specifier));
    expect(() =>
      extensions.identityValidator.validate(
        new WorkerIdentity("other-worker", "Other"),
        WorkerRole.COLLABORATION_WORKER,
        [],
      ),
    ).toThrow("TAIYIFLOW_WORKER_ID");
    expect(config.tools.subtask).toEqual({
      maxTasks: 16,
      maxParallelism: 4,
      timeoutMs: 3_600_000,
    });
    expect(config.healthCheck).toEqual({ port: 8081, host: "0.0.0.0" });
  });

  it("stops during startup without waiting for the connect timeout", async () => {
    const directory = workspace();
    const port = await freePort();
    const file = path.join(directory, "worker.yml");
    writeFileSync(
      file,
      `base_url: http://127.0.0.1:${port}
auth:
  type: api_key
  token-secret: TEST_TOKEN
identity:
  worker-id: worker-1
  display-name: Worker
workspace: ${directory}
execution:
  connect-timeout: PT30S
health_check:
  port: ${port}
extensions:
  identity-validator: ext#validator
`,
    );
    const lines: string[] = [];
    const stop = new AbortController();
    const started = Date.now();
    const timer = setTimeout(() => stop.abort(), 150);
    try {
      expect(
        await runWorker(file, {
          secrets,
          signal: stop.signal,
          load: loader(VALIDATOR),
          logger: createJsonLogger("info", (line) => void lines.push(line)),
        }),
      ).toBe("signal");
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      clearTimeout(timer);
    }
    const messages = lines.map((line) => (JSON.parse(line) as { message: string }).message);
    expect(messages.some((message) => message.startsWith("Worker started"))).toBe(false);
    expect(messages).toContain("Worker stopping: signal received");
    expect(messages.some((message) => message.startsWith("Worker stopped"))).toBe(true);
    await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow();
  });

  it("installs the AGENTS.md shipped next to the configuration into the workspace root", async () => {
    const directory = workspace();
    const workspaceDir = path.join(directory, "workspace");
    writeFileSync(
      path.join(directory, "worker.yml"),
      `base_url: http://127.0.0.1:1
auth:
  type: api_key
  token-secret: TEST_TOKEN
identity:
  worker-id: worker-1
  display-name: Worker
workspace: ${workspaceDir}
extensions:
  identity-validator: ext#validator
`,
    );
    const stop = new AbortController();
    const run = runWorker(path.join(directory, "worker.yml"), {
      secrets,
      signal: stop.signal,
      load: loader(VALIDATOR),
      logger: createJsonLogger("error", () => undefined),
    });
    // 没有随配置提供的 AGENTS.md：主工作区保持原样
    const stopTimer = setTimeout(() => stop.abort(), 150);
    await run;
    clearTimeout(stopTimer);
    expect(existsSync(path.join(workspaceDir, "AGENTS.md"))).toBe(false);

    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(path.join(workspaceDir, "AGENTS.md"), "old");
    writeFileSync(path.join(directory, "AGENTS.md"), "新指令\n");
    const second = new AbortController();
    const secondTimer = setTimeout(() => second.abort(), 150);
    await runWorker(path.join(directory, "worker.yml"), {
      secrets,
      signal: second.signal,
      load: loader(VALIDATOR),
      logger: createJsonLogger("error", () => undefined),
    });
    clearTimeout(secondTimer);
    expect(readFileSync(path.join(workspaceDir, "AGENTS.md"), "utf8")).toBe("新指令\n");
  });
});

describe("rs256_private_key auth", () => {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const privateKey = pair.privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  const source = (auth: string): WorkerConfig =>
    parse(`base_url: https://taiyi.test\nauth:\n  type: rs256_private_key\n${auth}`);
  const claims = (token: string): Record<string, unknown> =>
    JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8"));

  it("binds the token and the private key from the environment variables they name", () => {
    const config = source(
      "  token_secret: TAIYI_APP_TOKEN\n  private_key_secret: TAIYI_PRIVATE_KEY",
    );
    expect(config.auth.type).toBe(WorkerAuthType.RS256_PRIVATE_KEY);
    expect(config.auth.privateKeySecret).toBe("TAIYI_PRIVATE_KEY");
    expect(JSON.stringify(config)).not.toContain("PRIVATE KEY");

    const created = config.createAuth({
      TAIYI_APP_TOKEN: "app-token-1",
      TAIYI_PRIVATE_KEY: privateKey,
    });
    expect(created).toBeInstanceOf(PrivateKeyWorkerAuth);
    expect(claims(created.accessToken())).toEqual({
      iss: "app-token-1",
      exp: expect.any(Number),
    });
    expect(() => config.createAuth({ TAIYI_PRIVATE_KEY: privateKey })).toThrow(
      "Secret is missing or blank: TAIYI_APP_TOKEN",
    );
    expect(() => config.createAuth({ TAIYI_APP_TOKEN: "t" })).toThrow(
      "Secret is missing or blank: TAIYI_PRIVATE_KEY",
    );
    // 未声明 auth.private-key-secret 时报错点名这个字段
    const unnamed = source("  token_secret: TAIYI_APP_TOKEN");
    expect(() => unnamed.createAuth({ TAIYI_APP_TOKEN: "t" })).toThrow(
      "Secret is missing or blank: <unset>",
    );
    expect(
      JSON.stringify(config.createAuth({ TAIYI_APP_TOKEN: "t", TAIYI_PRIVATE_KEY: privateKey })),
    ).not.toContain("PRIVATE KEY");
  });

  it("reads the private key from auth.secrets-file and names only the key and the path", () => {
    const dir = workspace();
    const file = path.join(dir, "taiyiflow-worker.secrets.json");
    writeFileSync(
      file,
      JSON.stringify({
        token: "file-token",
        "private-key": privateKey.replace(/\n/g, "\\n"),
        "principal-credential": "tyac-file",
      }),
    );
    const created = source(`  secrets_file: ${file}`).createAuth({ TEST_TOKEN: "env-token" });
    expect(claims(created.accessToken())["iss"]).toBe("file-token");
    expect(created.principalCredential).toBe("tyac-file");
    expect(created.humanAccount).toBe(false);

    const noKey = path.join(dir, "no-key.json");
    writeFileSync(noKey, '{"token":"file-token"}');
    expect(() => source(`  secrets_file: ${noKey}`).createAuth({})).toThrow(
      "Secret is missing or blank: 'private-key' key of auth.secrets-file",
    );
    const notText = path.join(dir, "not-text.json");
    writeFileSync(notText, '{"token":"file-token","private-key":42}');
    expect(() => source(`  secrets_file: ${notText}`).createAuth({})).toThrow(
      /auth\.secrets-file "private-key" must be a non-blank string/,
    );
    const unusable = path.join(dir, "unusable.json");
    writeFileSync(unusable, JSON.stringify({ token: "file-token", "private-key": "sk-not-a-key" }));
    let message = "";
    try {
      source(`  secrets_file: ${unusable}`).createAuth({});
    } catch (caught) {
      message = (caught as Error).message;
    }
    expect(message).toBe(PRIVATE_KEY_ERROR);
  });
});

describe("worker CLI", () => {
  it("resolves the configuration path from the argument, the environment or the default", () => {
    expect(resolveConfigPath([], {})).toBe("worker.yml");
    expect(resolveConfigPath([], { TAIYIFLOW_WORKER_CONFIG: "a.yml" })).toBe("a.yml");
    expect(resolveConfigPath(["--config", "b.yml"], {})).toBe("b.yml");
    expect(resolveConfigPath(["--config=b.yml"], {})).toBe("b.yml");
    expect(resolveConfigPath(["--config"], {})).toBeUndefined();
    expect(resolveConfigPath(["--config="], {})).toBeUndefined();
    expect(resolveConfigPath(["--config", "--other"], {})).toBeUndefined();
    expect(resolveConfigPath(["--other"], {})).toBeUndefined();
  });

  it("writes redacted JSON lines filtered by level", () => {
    const lines: string[] = [];
    const logger = createJsonLogger("info", (line) => void lines.push(line));
    logger.info("connecting wss://h/x?__TOKEN__=abc123 ready", {
      session_id: "s-1",
      duration_ms: 12,
      secret: "s3cret",
    });
    logger.warn("Authorization: Bearer s3cret");
    logger.debug("hidden");
    logger.error("api_key=xyz789");

    const records = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records.map((record) => record["level"])).toEqual(["INFO", "WARNING", "ERROR"]);
    expect(records[0]?.["message"]).toBe("connecting wss://h/x?__TOKEN__=*** ready");
    expect(records[0]?.["session_id"]).toBe("s-1");
    expect(records[0]?.["duration_ms"]).toBe(12);
    expect(records[1]?.["message"]).toBe("Authorization: Bearer ***");
    expect(lines.join("\n")).not.toMatch(/abc123|s3cret|xyz789/);
    expect(records.every((record) => typeof record["timestamp"] === "string")).toBe(true);
  });

  it("rejects an unknown log level", () => {
    expect(() => createJsonLogger("VERBOSE")).toThrow("Unsupported LOG_LEVEL: VERBOSE");
  });

  it("prints usage without starting and refuses an unknown option", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = {
      stdout: (text: string) => void out.push(text),
      stderr: (text: string) => void err.push(text),
    };
    expect(await main(["--help"], io)).toBe(0);
    expect(out.join("")).toContain("--config");
    expect(await main(["--confi", "worker.yml"], io)).toBe(2);
    expect(err.join("")).toContain("usage: taiyiflow-worker");
  });

  it("reports an unreadable configuration, an unknown log level and a connect timeout", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = (logLevel: string) => ({
      stdout: (text: string) => void out.push(text),
      stderr: (text: string) => void err.push(text),
      env: { LOG_LEVEL: logLevel },
    });

    expect(await main(["--config", path.join(workspace(), "missing.yml")], io("error"))).toBe(2);
    expect(out.join("")).toContain("Unable to load worker YAML configuration");

    expect(await main([], { ...io("error"), env: { LOG_LEVEL: "VERBOSE" } })).toBe(2);
    expect(err.join("")).toContain("Unsupported LOG_LEVEL: VERBOSE");

    const directory = workspace();
    const file = path.join(directory, "worker.yml");
    writeFileSync(
      file,
      `base_url: http://127.0.0.1:${await freePort()}
auth:
  type: api_key
  token-secret: TEST_TOKEN
identity:
  worker-id: worker-1
  display-name: Worker
workspace: ${directory}
execution:
  connect-timeout: 200
extensions:
  identity-validator: ext#validator
`,
    );
    out.length = 0;
    expect(
      await main(["--config", file], {
        ...io("error"),
        secrets,
        load: loader(VALIDATOR),
      }),
    ).toBe(2);
    expect(out.join("")).toContain("Collaboration connection was not ready before timeout");
  });
});
