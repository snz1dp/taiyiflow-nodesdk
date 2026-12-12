import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { ConfigurationError } from "../errors.js";
import { NOOP_LOGGER, type Logger } from "../logger.js";

export type StatusProvider = () => Record<string, unknown>;

export interface HealthServerInit {
  readonly host?: string;
  readonly logger?: Logger;
}

const HANDLE_TIMEOUT_MS = 10_000;
const REQUEST_LIMIT_BYTES = 8192;

/** Minimal HTTP endpoint that answers `GET /health` from a status provider. */
export class HealthServer {
  private readonly status: StatusProvider;
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly logger: Logger;
  private server: Server | undefined;

  constructor(status: StatusProvider, port = 0, init: HealthServerInit = {}) {
    if (!(port >= 0 && port <= 65535)) {
      throw new ConfigurationError("Health check port must be between 0 and 65535");
    }
    if (init.host !== undefined && !init.host.trim()) {
      throw new ConfigurationError("Health check host must not be blank");
    }
    this.status = status;
    this.host = init.host ?? "127.0.0.1";
    this.requestedPort = port;
    this.logger = init.logger ?? NOOP_LOGGER;
  }

  get port(): number | undefined {
    const address = this.server?.address();
    return typeof address === "object" && address !== null ? address.port : undefined;
  }

  async start(): Promise<void> {
    if (this.server !== undefined) {
      throw new ConfigurationError("Health server can only be started once");
    }
    const server = createServer({ maxHeaderSize: REQUEST_LIMIT_BYTES }, (request, response) => {
      this.handle(request, response);
    });
    server.headersTimeout = HANDLE_TIMEOUT_MS;
    server.requestTimeout = HANDLE_TIMEOUT_MS;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.requestedPort, this.host, () => {
        server.off("error", reject);
        resolve();
      });
    });
    this.server = server;
    this.logger.info(`Health check listening on http://${this.host}:${this.port}/health`);
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (server === undefined) {
      return;
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  private handle(request: IncomingMessage, response: ServerResponse): void {
    const target = request.url ?? "";
    if (request.method === "GET" && (target === "/health" || target === "/health/")) {
      write(response, 200, this.status());
    } else {
      write(response, 404, { error: "not found" });
    }
    response.end();
  }
}

function write(response: ServerResponse, code: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  response.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    Connection: "close",
  });
  response.write(body);
}
