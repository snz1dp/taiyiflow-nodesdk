#!/usr/bin/env node
import path from "node:path";
import { pathToFileURL } from "node:url";

import { ConfigurationError, redact, RequestTimeoutError } from "../errors.js";
import type { Logger } from "../logger.js";
import { runWorker, type ExtensionLoader } from "./config.js";

const LOG_LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
const CONTEXT_FIELDS = ["session_id", "run_id", "tool_name", "duration_ms"] as const;
const USAGE = "usage: taiyiflow-worker [-h] [--config CONFIG]";

/**
 * JSON-lines logger; messages, whitelisted context fields and `context.error` are redacted
 * before they reach the stream.
 */
export function createJsonLogger(
  level: string,
  write: (line: string) => void = (line) => void process.stdout.write(`${line}\n`),
): Logger {
  const threshold = LOG_LEVELS[level.trim().toLowerCase() as keyof typeof LOG_LEVELS];
  if (threshold === undefined) {
    throw new ConfigurationError(`Unsupported LOG_LEVEL: ${level}`);
  }
  const emit =
    (name: keyof typeof LOG_LEVELS) =>
    (message: string, context?: Readonly<Record<string, unknown>>): void => {
      if (LOG_LEVELS[name] < threshold) {
        return;
      }
      const fields: Record<string, unknown> = {
        timestamp: new Date().toISOString(),
        level: name === "warn" ? "WARNING" : name.toUpperCase(),
        message: redact(message),
      };
      if (context?.["error"] !== undefined) {
        fields["exception"] = redact(context["error"]);
      }
      for (const key of CONTEXT_FIELDS) {
        const value = context?.[key];
        if (typeof value === "number") {
          fields[key] = value;
        } else if (typeof value === "string" && value) {
          fields[key] = redact(value);
        }
      }
      write(JSON.stringify(fields));
    };
  return {
    debug: emit("debug"),
    info: emit("info"),
    warn: emit("warn"),
    error: emit("error"),
  };
}

/** Resolves the configuration path; invalid command lines are reported through `stderr`. */
export function resolveConfigPath(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index] ?? "";
    if (argument === "--config") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        return undefined;
      }
      return value;
    }
    if (argument.startsWith("--config=")) {
      const value = argument.slice("--config=".length);
      if (!value.trim()) {
        return undefined;
      }
      return value;
    }
    if (argument !== "") {
      return undefined;
    }
  }
  return env["TAIYIFLOW_WORKER_CONFIG"] || "worker.yml";
}

function isSystemError(error: unknown): boolean {
  return error instanceof Error && typeof (error as { code?: unknown }).code === "string";
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  io: {
    stdout?: (text: string) => void;
    stderr?: (text: string) => void;
    env?: Readonly<Record<string, string | undefined>>;
    secrets?: Readonly<Record<string, string | undefined>>;
    load?: ExtensionLoader;
  } = {},
): Promise<number> {
  const stdout = io.stdout ?? ((text) => void process.stdout.write(text));
  const stderr = io.stderr ?? ((text) => void process.stderr.write(text));
  const env = io.env ?? process.env;
  if (argv.includes("-h") || argv.includes("--help")) {
    stdout(
      [
        "usage: taiyiflow-worker [-h] [--config CONFIG]",
        "",
        "options:",
        "  -h, --help           show this help message and exit",
        "  --config CONFIG      Worker YAML configuration path",
        "",
        "The path defaults to $TAIYIFLOW_WORKER_CONFIG, then worker.yml.",
      ].join("\n") + "\n",
    );
    return 0;
  }
  const configPath = resolveConfigPath(argv, env);
  if (configPath === undefined) {
    stderr(`${USAGE}\n`);
    return 2;
  }
  let logger: Logger;
  try {
    logger = createJsonLogger(env["LOG_LEVEL"] ?? "INFO", (line) => stdout(`${line}\n`));
  } catch (error) {
    stderr(`Worker failed: ${error instanceof Error ? error.message : redact(error)}\n`);
    return 2;
  }
  try {
    await runWorker(configPath, {
      secrets: io.secrets ?? env,
      load: io.load,
      logger,
    });
  } catch (error) {
    if (error instanceof ConfigurationError || error instanceof RequestTimeoutError) {
      logger.error(`Worker failed: ${error.message}`);
      return 2;
    }
    if (isSystemError(error)) {
      logger.error(`Worker failed: ${redact(error)}`);
      return 2;
    }
    throw error;
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  void main().then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      process.exitCode = 1;
    },
  );
}
