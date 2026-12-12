import { randomUUID } from "node:crypto";
import { ConfigurationError, TransportError } from "../errors.js";
import {
  SuspendedToolResultItem,
  SuspendedToolResultSubmitResult,
  ToolDecisionResult,
  WaitingToolCall,
} from "../models/tool.js";
import { RestClient, type TokenProvider, pathSegment } from "./rest.js";

const SUBMISSION_ID_MAX_LENGTH = 64;
const COMMENT_MAX_LENGTH = 2000;
const EXTERNAL_SUBMIT_PATH = "/api/v1/external/agent-loop/tool-results";

/** Backend constant `X_TAIYI_RESULT_TOKEN_HEADER` (utils/constants.py). */
export const RESULT_TOKEN_HEADER = "X-Taiyi-Result-Token";

/** One final-result backfill entry given with camelCase properties. */
export type ToolResultItemInput = Parameters<typeof SuspendedToolResultItem.toWire>[0];
type ToolResultItemWire = ReturnType<typeof SuspendedToolResultItem.toWire>;

function validatedItems(
  toolResults: readonly ToolResultItemInput[],
  emptyMessage: string,
): ToolResultItemWire[] {
  if (toolResults.length === 0) {
    throw new ConfigurationError(emptyMessage);
  }
  return toolResults.map((item) => {
    const wire = SuspendedToolResultItem.toWire(item);
    if (Boolean(wire["call_id"]) === Boolean(wire["correlation_id"])) {
      throw new ConfigurationError(
        "Each tool result requires exactly one of call_id or correlation_id",
      );
    }
    if (wire["success"] === false && !String(wire["error"] ?? "").trim()) {
      throw new ConfigurationError("error is required when success is false");
    }
    return wire;
  });
}

/**
 * Logged-in user operations on suspended tool calls. Structured error codes
 * (`tool_call_not_found`, `approval_already_voted`, ...) surface through `ApiError.detailCode`.
 */
export class SuspendedToolCallClient {
  constructor(private readonly rest: RestClient) {}

  /**
   * Backfills final results for suspended calls (idempotent). Reusing `submissionId` with
   * identical content is a no-op on the platform; the same id with different content is rejected.
   */
  async submitResults(
    sessionId: string,
    toolResults: readonly ToolResultItemInput[],
    init: { submissionId?: string; runId?: string; correlationId?: string } = {},
  ): Promise<SuspendedToolResultSubmitResult> {
    if (!sessionId.trim()) {
      throw new ConfigurationError("session_id is required");
    }
    const items = validatedItems(toolResults, "tool_results must not be empty");
    const submissionId = init.submissionId || randomUUID();
    if (!submissionId.trim()) {
      throw new ConfigurationError("submission_id must not be blank");
    }
    if (submissionId.length > SUBMISSION_ID_MAX_LENGTH) {
      throw new ConfigurationError(
        `submission_id must be at most ${SUBMISSION_ID_MAX_LENGTH} characters`,
      );
    }
    const body: Record<string, unknown> = {
      submission_id: submissionId,
      tool_results: items,
    };
    if (init.runId) {
      body["run_id"] = init.runId;
    }
    if (init.correlationId) {
      body["correlation_id"] = init.correlationId;
    }
    return this.rest
      .post(`/api/v1/run/sessions/${pathSegment(sessionId)}/tool-results`, body)
      .then((response) => SuspendedToolResultSubmitResult.fromWire(response));
  }

  /** Lists suspended calls the current user may handle. */
  async listWaiting(init: { limit?: number; offset?: number } = {}): Promise<WaitingToolCall[]> {
    const limit = init.limit ?? 50;
    const offset = init.offset ?? 0;
    if (!(limit >= 1 && limit <= 200)) {
      throw new ConfigurationError("limit must be between 1 and 200");
    }
    if (offset < 0) {
      throw new ConfigurationError("offset must not be negative");
    }
    const response = await this.rest.get("/api/v1/run/tool-calls/waiting", {
      params: { limit, offset },
    });
    if (!Array.isArray(response)) {
      throw new TransportError("Waiting tool call response must be an array");
    }
    return response.map((item) => WaitingToolCall.fromWire(item));
  }

  /** Fetches one suspended call with its approval rule and tally. */
  async get(runId: string, callId: string): Promise<WaitingToolCall> {
    return WaitingToolCall.fromWire(await this.rest.get(callPath(runId, callId)));
  }

  /**
   * Casts an approval vote. Rejecting requires a non-blank `comment` that becomes part of the
   * final failure result; `result` is only honoured for any-mode approvals.
   */
  async decide(
    runId: string,
    callId: string,
    decision: "approve" | "reject",
    init: { comment?: string; result?: unknown } = {},
  ): Promise<ToolDecisionResult> {
    if (decision !== "approve" && decision !== "reject") {
      throw new ConfigurationError("decision must be approve or reject");
    }
    if (decision === "reject" && !init.comment?.trim()) {
      throw new ConfigurationError("comment is required when rejecting");
    }
    if (init.comment !== undefined && init.comment.length > COMMENT_MAX_LENGTH) {
      throw new ConfigurationError(`comment must be at most ${COMMENT_MAX_LENGTH} characters`);
    }
    const body: Record<string, unknown> = { decision };
    if (init.comment !== undefined) {
      body["comment"] = init.comment;
    }
    if (init.result !== undefined) {
      body["result"] = init.result;
    }
    return this.rest
      .post(`${callPath(runId, callId)}/decisions`, body)
      .then((response) => ToolDecisionResult.fromWire(response));
  }
}

function callPath(runId: string, callId: string): string {
  if (!runId.trim() || !callId.trim()) {
    throw new ConfigurationError("run_id and call_id are required");
  }
  return `/api/v1/run/tool-calls/${pathSegment(runId)}/${pathSegment(callId)}`;
}

function externalSubmitBody(
  toolResults: readonly ToolResultItemInput[],
  submissionId: string,
  runId: string | undefined,
  correlationId: string | undefined,
): Record<string, unknown> {
  // Unlike the logged-in channel, submission_id is required and never generated: external
  // retries must reuse the same idempotency key.
  if (!submissionId.trim()) {
    throw new ConfigurationError("submission_id is required");
  }
  if (submissionId.trim().length > SUBMISSION_ID_MAX_LENGTH) {
    throw new ConfigurationError(
      `submission_id must be at most ${SUBMISSION_ID_MAX_LENGTH} characters`,
    );
  }
  const body: Record<string, unknown> = {
    submission_id: submissionId.trim(),
    tool_results: validatedItems(toolResults, "tool_results must not be empty"),
  };
  if (runId?.trim()) {
    body["run_id"] = runId.trim();
  }
  if (correlationId?.trim()) {
    body["correlation_id"] = correlationId.trim();
  }
  return body;
}

/**
 * External-system channel for the final results of suspended calls. The platform accepts a
 * per-suspension result token or a service-account Bearer; the credential provider supplies the
 * gateway JWT. The result token travels only in its request header and is never retained.
 */
export class ExternalToolResultClient {
  readonly baseUrl: string;
  private readonly credential: TokenProvider | undefined;
  private rest: RestClient | undefined;

  constructor(
    baseUrl: string,
    credential?: TokenProvider,
    private readonly init: { timeoutMs?: number } = {},
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.credential = credential;
  }

  /** A wrong token yields 401 `result_token_invalid`. */
  async submitWithResultToken(
    toolResults: readonly ToolResultItemInput[],
    init: { submissionId: string; resultToken: string; runId?: string; correlationId?: string },
  ): Promise<SuspendedToolResultSubmitResult> {
    if (!init.resultToken?.trim()) {
      throw new ConfigurationError("result_token is required");
    }
    const body = externalSubmitBody(toolResults, init.submissionId, init.runId, init.correlationId);
    const rest = await this.authenticatedRest("Gateway JWT credential is not configured");
    const response = await rest.request("POST", EXTERNAL_SUBMIT_PATH, {
      headers: { [RESULT_TOKEN_HEADER]: init.resultToken.trim() },
      json: body,
    });
    return SuspendedToolResultSubmitResult.fromWire(response);
  }

  async submitAsServiceAccount(
    toolResults: readonly ToolResultItemInput[],
    init: { submissionId: string; runId?: string; correlationId?: string },
  ): Promise<SuspendedToolResultSubmitResult> {
    const body = externalSubmitBody(toolResults, init.submissionId, init.runId, init.correlationId);
    const rest = await this.authenticatedRest("Service-account credential is not configured");
    return rest
      .post(EXTERNAL_SUBMIT_PATH, body)
      .then((response) => SuspendedToolResultSubmitResult.fromWire(response));
  }

  close(): void {
    this.rest?.close();
    this.rest = undefined;
  }

  private async authenticatedRest(missingMessage: string): Promise<RestClient> {
    const token = ((await this.credential?.()) ?? "").trim();
    if (!token) {
      throw new ConfigurationError(missingMessage);
    }
    // The provider is consulted per request (fresh JWT snapshots); refresh belongs to it.
    this.rest ??= new RestClient(this.baseUrl, {
      accessToken: this.credential,
      timeoutMs: this.init.timeoutMs,
    });
    return this.rest;
  }
}
