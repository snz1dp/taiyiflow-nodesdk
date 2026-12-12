import { randomUUID } from "node:crypto";
import { ConfigurationError, TransportError } from "../errors.js";
import { AgentLoopControlResult, ResumableCheckpoint } from "../models/run.js";
import { type RequestOptions, type RestClient, pathSegment } from "./rest.js";

export class ExecutionController {
  private readonly rest: RestClient;
  private readonly clientId: string;
  private readonly deviceId: string | undefined;

  constructor(rest: RestClient, clientId: string, deviceId?: string) {
    if (!clientId.trim()) {
      throw new ConfigurationError("clientId is required");
    }
    this.rest = rest;
    this.clientId = clientId;
    this.deviceId = deviceId;
  }

  pause(
    sessionId: string,
    runId: string | undefined,
    options: RequestOptions = {},
  ): Promise<AgentLoopControlResult> {
    const body: Record<string, unknown> = {
      ...controlBody(sessionId, runId),
      client_id: this.clientId,
    };
    if (this.deviceId) {
      body["device_id"] = this.deviceId;
    }
    return this.rest
      .post(controlPath(sessionId, "pause"), body, options)
      .then((response) => AgentLoopControlResult.fromWire(response));
  }

  cancel(
    sessionId: string,
    runId: string | undefined,
    options: RequestOptions = {},
  ): Promise<AgentLoopControlResult> {
    return this.rest
      .post(controlPath(sessionId, "cancel"), controlBody(sessionId, runId), options)
      .then((response) => AgentLoopControlResult.fromWire(response));
  }

  async listResumable(
    filters: { flowId?: string; sessionId?: string } = {},
    options: RequestOptions = {},
  ): Promise<ResumableCheckpoint[]> {
    // Unset filters are omitted: the backend treats an empty flow_id as a literal filter.
    const params: Record<string, unknown> = { client_id: this.clientId, device_id: this.deviceId };
    if (filters.flowId) {
      params["flow_id"] = filters.flowId;
    }
    if (filters.sessionId) {
      params["session_id"] = filters.sessionId;
    }
    const response = await this.rest.get("/api/v1/run/checkpoints/resumable", {
      ...options,
      params,
    });
    if (!Array.isArray(response)) {
      throw new TransportError("Resumable checkpoint response must be an array");
    }
    return response.map((item) => ResumableCheckpoint.fromWire(item));
  }
}

function controlBody(sessionId: string, runId: string | undefined): Record<string, unknown> {
  if (!sessionId.trim()) {
    throw new ConfigurationError("sessionId is required");
  }
  return { run_id: runId || null, request_id: randomUUID() };
}

function controlPath(sessionId: string, operation: string): string {
  return `/api/v1/run/sessions/${pathSegment(sessionId)}/${operation}`;
}
