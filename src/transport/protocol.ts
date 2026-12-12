import { StreamProtocol, type StreamProtocol as StreamProtocolValue } from "../models/constants.js";
import { NOOP_LOGGER, type Logger } from "../logger.js";
import type { RestClient } from "./rest.js";

/** Resolves the stream protocol for AUTO from /api/v1/config; an explicit configuration always wins. */
export class StreamProtocolResolver {
  private readonly rest: RestClient;
  private readonly configured: StreamProtocolValue;
  private readonly logger: Logger;
  private resolved: StreamProtocolValue;
  private pending: Promise<void> | undefined;

  constructor(
    rest: RestClient,
    configured: StreamProtocolValue = StreamProtocol.AUTO,
    logger: Logger = NOOP_LOGGER,
  ) {
    this.rest = rest;
    this.configured = configured;
    this.logger = logger;
    this.resolved = configured;
  }

  get automatic(): boolean {
    return this.configured === StreamProtocol.AUTO;
  }

  async resolve(): Promise<StreamProtocolValue> {
    if (this.resolved === StreamProtocol.AUTO) {
      await this.read();
    }
    return this.resolved;
  }

  async refresh(): Promise<StreamProtocolValue> {
    if (!this.automatic) {
      return this.configured;
    }
    const previous = this.pending;
    // A refresh always re-reads, even while an earlier resolve is still in flight.
    this.pending = (async () => {
      await previous;
      await this.readConfig();
    })().finally(() => {
      this.pending = undefined;
    });
    await this.pending;
    return this.resolved;
  }

  private read(): Promise<void> {
    this.pending ??= this.readConfig().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  private async readConfig(): Promise<void> {
    try {
      const config = await this.rest.get("/api/v1/config");
      const value =
        typeof config === "object" && config !== null
          ? (config as Record<string, unknown>)["stream_protocol"]
          : undefined;
      if (typeof value === "string") {
        const normalized = value.trim().toLowerCase();
        if (normalized === StreamProtocol.SSE) {
          this.resolved = StreamProtocol.SSE;
          return;
        }
        if (normalized === StreamProtocol.WEBSOCKET) {
          this.resolved = StreamProtocol.WEBSOCKET;
          return;
        }
        this.logger.warn("Unknown stream protocol; falling back to WebSocket", { protocol: value });
      }
    } catch (error) {
      this.logger.warn("Unable to read stream protocol; falling back to WebSocket", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    this.resolved = StreamProtocol.WEBSOCKET;
  }
}
