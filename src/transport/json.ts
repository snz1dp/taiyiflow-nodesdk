import { ProtocolError } from "../errors.js";

export type JsonValue =
  null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export type JsonObject = { [key: string]: JsonValue };
export type JsonMapping = Readonly<Record<string, JsonValue>>;
export type QueryMapping = Readonly<Record<string, unknown>>;

/** An API response that must be a JSON object. */
export function jsonObject(value: unknown, operation: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ProtocolError(`${operation} response must be an object`);
  }
  return value as Record<string, unknown>;
}

export function recordText(
  value: Readonly<Record<string, unknown>>,
  field: string,
): string | undefined {
  const item = value[field];
  return typeof item === "string" ? item : undefined;
}

/** Drops unset query parameters. */
export function query(params: QueryMapping): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(params).filter(([, value]) => value !== undefined && value !== null),
  );
}
