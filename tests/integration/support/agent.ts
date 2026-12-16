import { readFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  CollaborationPlugin,
  RecoveryPolicy,
  ReportStatus,
  ROLE_COLLABORATION_WORKER,
  TaiyiAgent,
  ToolCall,
  type AgentOptions,
  type AgentSession,
  type ClientType,
  type StreamEvent,
  type ToolExecutionHook,
  type ToolResult,
} from "../../../src/index.js";
import { envValue, requiredEnv, timeBudgetMs } from "./env.js";

/** Optional per-test agent settings; connection settings always come from the environment. */
export type AgentOverrides = Partial<AgentOptions>;

export interface IntegrationSettings {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly flowId: string;
}

export function settings(): IntegrationSettings {
  return {
    baseUrl: requiredEnv("TAIYIFLOW_BASE_URL"),
    apiKey: requiredEnv("TAIYIFLOW_API_KEY"),
    flowId: requiredEnv("TAIYIFLOW_FLOW_ID"),
  };
}

/** Re-reads `TAIYIFLOW_IT_TOKEN_FILE` per request so a refreshed token is picked up mid-run. */
function tokenProvider(): (() => string) | undefined {
  const file = envValue("TAIYIFLOW_IT_TOKEN_FILE");
  return file
    ? () => {
        const token = readFileSync(file, "utf8").trim();
        if (!token) {
          throw new Error("TAIYIFLOW_IT_TOKEN_FILE is empty");
        }
        return token;
      }
    : undefined;
}

/** `TAIYIFLOW_IT_CREDENTIAL_HEADERS` is `Name=value;Name=value`, for backends without an SSO gateway. */
function credentialHeaders(): Record<string, string> | undefined {
  const raw = envValue("TAIYIFLOW_IT_CREDENTIAL_HEADERS");
  if (raw === undefined) {
    return undefined;
  }
  const headers: Record<string, string> = {};
  for (const pair of raw.split(";")) {
    const index = pair.indexOf("=");
    if (index > 0) {
      headers[pair.slice(0, index).trim()] = pair.slice(index + 1);
    }
  }
  return headers;
}

function collaborationCredentials(): Partial<
  Pick<AgentOptions, "apiKey" | "accessToken" | "credentialHeaders">
> {
  const accessToken = tokenProvider();
  const credential = credentialHeaders();
  return {
    apiKey: requiredEnv("TAIYIFLOW_API_KEY"),
    ...(accessToken ? { accessToken } : {}),
    ...(credential ? { credentialHeaders: credential } : {}),
  };
}

/**
 * Options shared by every integration agent. Optional overrides follow the Python support
 * module: `TAIYIFLOW_IT_CLIENT_TYPE`, `TAIYIFLOW_IT_HTTP_TIMEOUT` (seconds),
 * `TAIYIFLOW_IT_TOKEN_FILE` and `TAIYIFLOW_IT_CREDENTIAL_HEADERS`.
 */
export function buildAgentOptions(workspace: string, overrides: AgentOverrides = {}): AgentOptions {
  const { flowId, baseUrl } = settings();
  const clientType = envValue("TAIYIFLOW_IT_CLIENT_TYPE");
  const httpTimeout = envValue("TAIYIFLOW_IT_HTTP_TIMEOUT");
  const options: AgentOptions = {
    ...collaborationCredentials(),
    baseUrl,
    flowId,
    workspace,
    recoveryPolicy: RecoveryPolicy.MANUAL,
    ...(clientType ? { clientType: clientType as ClientType } : {}),
    ...(httpTimeout ? { timeoutMs: Number(httpTimeout) * 1000 } : {}),
  };
  return { ...options, ...overrides };
}

export interface WorkerSettings {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly authBaseUrl: string | undefined;
}

/**
 * Workers join as an agentbot, which the platform admits only with a `tyac-` credential over a direct
 * connection: the gateway answers 401 to that credential. `TAIYIFLOW_IT_WORKER_BASE_URL` and
 * `TAIYIFLOW_IT_WORKER_CREDENTIAL` hold the pair; without them the account settings are used.
 * `TAIYIFLOW_IT_AUTH_BASE_URL` is the xeai service's own URL (ending with /xeai) where a persistent
 * token is exchanged.
 */
export function workerSettings(): WorkerSettings {
  return {
    baseUrl: envValue("TAIYIFLOW_IT_WORKER_BASE_URL") ?? settings().baseUrl,
    apiKey: envValue("TAIYIFLOW_IT_WORKER_CREDENTIAL") ?? settings().apiKey,
    authBaseUrl: envValue("TAIYIFLOW_IT_AUTH_BASE_URL"),
  };
}

export function createWorkspace(): string {
  return mkdtempSync(path.join(tmpdir(), "taiyiflow-it-"));
}

export function removeWorkspace(workspace: string): void {
  rmSync(workspace, { recursive: true, force: true });
}

/** Registers the collaboration socket that client-tool dispatch depends on. */
export async function startCollaboration(agent: TaiyiAgent): Promise<CollaborationPlugin> {
  const plugin = new CollaborationPlugin(agent.options.baseUrl, {
    ...collaborationCredentials(),
    role: ROLE_COLLABORATION_WORKER,
    clientId: agent.clientId,
    deviceId: agent.deviceId,
  });
  await plugin.start();
  if (!(await waitUntil(() => plugin.isConnected, 20_000))) {
    await plugin.close();
    throw new Error("Collaboration socket did not reach connection.ready within 20s");
  }
  return plugin;
}

export async function waitUntil(
  condition: () => boolean | Promise<boolean>,
  budgetMs: number = timeBudgetMs(),
): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    if (await condition()) {
      return true;
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export interface ConsumeInit {
  readonly budgetMs?: number;
  readonly onEvent?: (event: StreamEvent) => void | Promise<void>;
  /** When given, a failed stream is recorded here instead of being thrown. */
  readonly errors?: unknown[];
}

/**
 * Drains one run within the time budget. A run that outlives the budget is interrupted locally,
 * as a test-side stop; it never calls the server-side cancel.
 */
export async function consume(
  session: AgentSession,
  stream: AsyncIterable<StreamEvent>,
  init: ConsumeInit = {},
): Promise<StreamEvent[]> {
  const budgetMs = init.budgetMs ?? timeBudgetMs();
  const events: StreamEvent[] = [];
  let timer: NodeJS.Timeout | undefined;
  const exhausted = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      void session.interrupt();
      reject(new Error(`Integration time budget of ${budgetMs} ms exhausted`));
    }, budgetMs);
  });
  const drained = (async () => {
    for await (const event of stream) {
      events.push(event);
      await init.onEvent?.(event);
    }
  })().catch((error: unknown) => {
    if (init.errors) {
      init.errors.push(error);
      return;
    }
    throw error;
  });
  try {
    await Promise.race([drained, exhausted]);
  } finally {
    clearTimeout(timer);
  }
  return events;
}

export function textOf(events: readonly StreamEvent[]): string {
  return events.map((event) => event.messageText ?? "").join("");
}

export function errorEvents(events: readonly StreamEvent[]): StreamEvent[] {
  return events.filter((event) => event.isError);
}

export function toolCalls(
  events: readonly StreamEvent[],
  agent: TaiyiAgent,
  sessionId: string,
): ToolCall[] {
  return events
    .filter((event) => event.isTool)
    .filter((event) => {
      const data: unknown = event.data;
      if (typeof data !== "object" || data === null) {
        return false;
      }
      const fields = data as Readonly<Record<string, unknown>>;
      const source = fields["function"] ?? fields["command"];
      return typeof source === "object" && source !== null;
    })
    .map((event) =>
      ToolCall.fromEvent(event, {
        defaultFlowId: agent.options.flowId ?? "",
        defaultSessionId: sessionId,
      }),
    );
}

/** Polls the decision until the session has registered the pending approval for `callId`. */
export async function settleApproval(
  session: AgentSession,
  callId: string,
  decide: () => boolean,
  budgetMs: number = timeBudgetMs(),
): Promise<void> {
  if (!(await waitUntil(decide, budgetMs))) {
    throw new Error(`Approval for call ${callId} was never registered`);
  }
}

export interface ReportedResult {
  readonly callId: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface RejectedReport {
  readonly callId: string;
  readonly status: string;
  readonly error: string;
}

/**
 * Records every tool result the platform accepted over REST, keyed by `call_id`. Results the
 * platform did not accept are appended to `rejected` with the reporter's redacted reason.
 */
export function spyReporter(agent: TaiyiAgent, rejected?: RejectedReport[]): ReportedResult[] {
  const reported: ReportedResult[] = [];
  const reporter = agent.toolReporter;
  const reportPayload = reporter.reportPayload.bind(reporter);
  reporter.reportPayload = async (payload: Record<string, unknown>) => {
    const outcome = await reportPayload(payload);
    if (outcome.status === ReportStatus.REPORTED) {
      reported.push({ callId: String(payload["call_id"]), payload });
    } else {
      rejected?.push({
        callId: String(payload["call_id"]),
        status: outcome.status,
        error: outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
      });
    }
    return outcome;
  };
  return reported;
}

/** Records tools that actually ran; a repeat of a call id means an execution was duplicated. */
export class ExecutionRecorder implements ToolExecutionHook {
  readonly executed: string[] = [];
  readonly results = new Map<string, ToolResult>();

  after(
    _sessionId: string,
    call: { readonly id: string },
    result: ToolResult,
  ): ToolResult | undefined {
    this.executed.push(call.id);
    this.results.set(call.id, result);
    return undefined;
  }

  snapshot(): string[] {
    return [...this.executed];
  }

  duplicated(): string[] {
    return [...new Set(this.executed.filter((id, index) => this.executed.indexOf(id) !== index))];
  }
}
