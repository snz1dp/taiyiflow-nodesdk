import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/** A loopback stand-in for the platform: flow metadata and tool result reporting only. */
export interface LoopbackApi {
  readonly url: string;
  resultPosts(): number;
  /** Resolves once at least `minimum` results were posted, as the platform waits for them. */
  waitPosts(minimum: number): Promise<void>;
  close(): Promise<void>;
}

export async function startLoopbackApi(flowId: string): Promise<LoopbackApi> {
  const metadata = `/api/v1/run/${flowId}/metadata`;
  const result = "/api/v1/agents/client/call/result";
  const unexpected: string[] = [];
  let posts = 0;
  const waiters: (() => void)[] = [];
  const server: Server = createServer((request, response) => {
    request.resume();
    const reply = (status: number, body: unknown): void => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (request.method === "POST" && request.url === result) {
      posts += 1;
      waiters.splice(0).forEach((resolve) => resolve());
      reply(200, { success: true });
    } else if (request.method === "GET" && request.url === metadata) {
      reply(200, { features: [] });
    } else if (request.method === "GET" && request.url === "/api/v1/config") {
      reply(200, {});
    } else {
      unexpected.push(`${request.method} ${request.url}`);
      reply(404, { detail: "unexpected request" });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("no loopback address");
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    resultPosts: () => posts,
    waitPosts: async (minimum) => {
      while (posts < minimum) {
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      if (unexpected.length > 0) {
        throw new Error(`Unexpected platform calls: ${[...new Set(unexpected)].join(", ")}`);
      }
    },
  };
}

export function createWorkspace(label: string): string {
  return mkdtempSync(path.join(tmpdir(), `taiyiflow-bench-${label}-`));
}

export function removeWorkspace(directory: string): void {
  rmSync(directory, { recursive: true, force: true });
}

export function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  const index = Math.min(sorted.length - 1, Math.floor(sorted.length * fraction));
  return sorted[index] ?? 0;
}

export function latencySummary(samples: readonly number[]): {
  readonly meanMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
} {
  const sorted = [...samples].sort((left, right) => left - right);
  const total = sorted.reduce((sum, value) => sum + value, 0);
  return {
    meanMs: round(sorted.length ? total / sorted.length : 0),
    p50Ms: round(percentile(sorted, 0.5)),
    p95Ms: round(percentile(sorted, 0.95)),
    p99Ms: round(percentile(sorted, 0.99)),
    maxMs: round(sorted[sorted.length - 1] ?? 0),
  };
}

export function round(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Wall clock and CPU time of one phase; CPU comes from the process-wide usage delta. */
export async function measure<T>(label: string, run: () => Promise<T>): Promise<T> {
  const cpuBefore = process.cpuUsage();
  const start = performance.now();
  const value = await run();
  const cpu = process.cpuUsage(cpuBefore);
  emit(label, {
    wallMs: round(performance.now() - start),
    cpuMs: round((cpu.user + cpu.system) / 1000),
    heapUsedBytes: process.memoryUsage().heapUsed,
    rssBytes: process.memoryUsage().rss,
  });
  return value;
}

export function emit(benchmark: string, metrics: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ benchmark, ...metrics })}\n`);
}
