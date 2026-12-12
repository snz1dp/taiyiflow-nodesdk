import { z } from "zod";
import { ConfigurationError, ProtocolError } from "../errors.js";

type Shape = z.ZodRawShape;
type Camel<S extends string> = S extends `${infer Head}_${infer Rest}`
  ? `${Head}${Capitalize<Camel<Rest>>}`
  : S;

export type Camelize<T> = { [K in keyof T as Camel<K & string>]: T[K] };

type WithOptional<T> = { [K in keyof T as undefined extends T[K] ? never : K]: T[K] } & {
  [K in keyof T as undefined extends T[K] ? K : never]?: T[K];
};

type ShapeInput<S extends Shape> = WithOptional<{ [K in keyof S]: z.input<S[K]> }>;
type ShapeOutput<S extends Shape> = WithOptional<{ [K in keyof S]: z.output<S[K]> }>;

export type WireInput<S extends Shape> = Camelize<ShapeInput<S>>;
export type WireOutput<S extends Shape> = Camelize<ShapeOutput<S>>;
export type LooseOutput<S extends Shape> = WireOutput<S> & {
  readonly extra: Readonly<Record<string, unknown>>;
};
export type LooseInput<S extends Shape> = WireInput<S> & {
  readonly extra?: Readonly<Record<string, unknown>>;
};

export type Wire<S extends Shape> = ShapeOutput<S>;

export type ModelWire<M> = M extends StrictWireModel<infer S> | LooseWireModel<infer S>
  ? Wire<S>
  : never;
export type ModelOutput<M> =
  M extends StrictWireModel<infer S>
    ? WireOutput<S>
    : M extends LooseWireModel<infer S>
      ? LooseOutput<S>
      : never;
export type ModelInput<M> =
  M extends StrictWireModel<infer S>
    ? WireInput<S>
    : M extends LooseWireModel<infer S>
      ? LooseInput<S>
      : never;

export interface WireNormalizer {
  (wire: Record<string, unknown>): void;
}

export interface StrictWireModel<S extends Shape> {
  readonly schema: z.ZodObject<S>;
  fromWire(value: unknown): WireOutput<S>;
  toWire(value: WireInput<S>): Wire<S>;
}

export interface LooseWireModel<S extends Shape> {
  readonly looseSchema: z.ZodObject<S>;
  fromWire(value: unknown): LooseOutput<S>;
  toWire(value: LooseInput<S>): Wire<S>;
}

const camelCache = new Map<string, string>();

export function camelize(key: string): string {
  let camel = camelCache.get(key);
  if (camel === undefined) {
    camel = key.replace(/_([a-z0-9])/g, (_match, char: string) => char.toUpperCase());
    camelCache.set(key, camel);
  }
  return camel;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
    .join("; ");
}

function collect<S extends Shape>(
  name: string,
  shape: S,
  camelKeys: ReadonlySet<string>,
  loose: boolean,
  value: object,
): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new ConfigurationError(`${name} must be an object`);
  }
  const wire: Record<string, unknown> = {};
  for (const key of Object.keys(shape)) {
    const field = value[camelize(key)];
    if (field !== undefined) {
      wire[key] = field;
    }
  }
  const unknown: string[] = [];
  for (const key of Object.keys(value)) {
    if (camelKeys.has(key)) {
      continue;
    }
    if (loose && key === "extra") {
      for (const [extraKey, extraValue] of Object.entries(value.extra ?? {})) {
        wire[extraKey] = extraValue;
      }
      continue;
    }
    unknown.push(key);
  }
  if (unknown.length > 0) {
    throw new ConfigurationError(`${name} has unknown field(s): ${unknown.join(", ")}`);
  }
  return wire;
}

function createModel<S extends Shape>(name: string, shape: S, normalizer?: WireNormalizer) {
  const schema: z.ZodObject<S> = z.strictObject(shape);
  const looseSchema: z.ZodObject<S> = z.looseObject(shape);
  const camelKeys = new Set(Object.keys(shape).map(camelize));

  function camelizeAll(wire: Record<string, unknown>): Record<string, unknown> {
    const model: Record<string, unknown> = {};
    for (const key of Object.keys(shape)) {
      model[camelize(key)] = wire[key];
    }
    return model;
  }

  function parse(
    target: z.ZodObject<S>,
    wire: Record<string, unknown>,
    failure: (detail: string, cause: z.ZodError) => unknown,
  ): Record<string, unknown> {
    const result = target.safeParse(wire);
    if (!result.success) {
      throw failure(describeIssues(result.error), result.error);
    }
    const parsed = result.data as Record<string, unknown>;
    normalizer?.(parsed);
    return parsed;
  }

  function invalidOutbound(detail: string, cause: z.ZodError): ConfigurationError {
    return new ConfigurationError(`Invalid ${name}: ${detail}`, { cause });
  }

  const strict: StrictWireModel<S> = {
    schema,
    fromWire(value: unknown): WireOutput<S> {
      if (!isRecord(value)) {
        throw new ProtocolError(`${name} must be an object`);
      }
      const parsed = parse(schema, value, (detail, cause) => {
        return new ProtocolError(`Invalid ${name}: ${detail}`, { cause });
      });
      return camelizeAll(parsed) as WireOutput<S>;
    },
    toWire(value: WireInput<S>): Wire<S> {
      const wire = collect(name, shape, camelKeys, false, value);
      return parse(schema, wire, invalidOutbound) as Wire<S>;
    },
  };

  const loose: LooseWireModel<S> = {
    looseSchema,
    fromWire(value: unknown): LooseOutput<S> {
      if (!isRecord(value)) {
        throw new ProtocolError(`${name} must be an object`);
      }
      const parsed = parse(looseSchema, value, (detail, cause) => {
        return new ProtocolError(`Invalid ${name}: ${detail}`, { cause });
      });
      const model = camelizeAll(parsed);
      const extra: Record<string, unknown> = {};
      for (const key of Object.keys(parsed)) {
        if (!camelKeys.has(key)) {
          extra[key] = parsed[key];
        }
      }
      model.extra = extra;
      return model as LooseOutput<S>;
    },
    toWire(value: LooseInput<S>): Wire<S> {
      const wire = collect(name, shape, camelKeys, true, value);
      return parse(looseSchema, wire, invalidOutbound) as Wire<S>;
    },
  };

  return { schema, looseSchema, strict, loose };
}

export function strictWireModel<S extends Shape>(
  name: string,
  shape: S,
  normalizer?: WireNormalizer,
): StrictWireModel<S> {
  return createModel(name, shape, normalizer).strict;
}

export function looseWireModel<S extends Shape>(
  name: string,
  shape: S,
  normalizer?: WireNormalizer,
): LooseWireModel<S> {
  return createModel(name, shape, normalizer).loose;
}
