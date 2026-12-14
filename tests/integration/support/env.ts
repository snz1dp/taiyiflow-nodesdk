import { describe } from "vitest";

export const CORE_VARIABLES = [
  "TAIYIFLOW_BASE_URL",
  "TAIYIFLOW_API_KEY",
  "TAIYIFLOW_FLOW_ID",
] as const;

export function envValue(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

export function requiredEnv(name: string): string {
  const value = envValue(name);
  if (value === undefined) {
    throw new Error(`Missing environment variable: ${name}`);
  }
  return value;
}

export function hasEnv(...names: readonly string[]): boolean {
  return names.every((name) => envValue(name) !== undefined);
}

/** `describe` that is skipped, naming the absent variables, unless `required` are all set. */
export function describeIntegration(
  title: string,
  fn: () => void | Promise<void>,
  required: readonly string[] = CORE_VARIABLES,
): ReturnType<typeof describe> {
  const absent = required.filter((name) => envValue(name) === undefined);
  return absent.length === 0
    ? describe(title, fn)
    : describe.skip(`${title} (skipped: missing ${absent.join(", ")})`, fn);
}

/** `TAIYIFLOW_IT_TIMEOUT` in seconds, 120 by default, as milliseconds. */
export function timeBudgetMs(): number {
  return Number(envValue("TAIYIFLOW_IT_TIMEOUT") ?? "120") * 1000;
}
