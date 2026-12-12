export interface Logger {
  debug(message: string, context?: Readonly<Record<string, unknown>>): void;
  info(message: string, context?: Readonly<Record<string, unknown>>): void;
  warn(message: string, context?: Readonly<Record<string, unknown>>): void;
  error(message: string, context?: Readonly<Record<string, unknown>>): void;
}

/**
 * Binds context fields (for example session_id and run_id) to every message of `logger`.
 * Fields passed with a single call win over the bound ones.
 */
export function withLogContext(logger: Logger, context: Readonly<Record<string, unknown>>): Logger {
  const merged = (extra?: Readonly<Record<string, unknown>>): Record<string, unknown> => ({
    ...context,
    ...extra,
  });
  return {
    debug: (message, extra) => logger.debug(message, merged(extra)),
    info: (message, extra) => logger.info(message, merged(extra)),
    warn: (message, extra) => logger.warn(message, merged(extra)),
    error: (message, extra) => logger.error(message, merged(extra)),
  };
}

export const NOOP_LOGGER: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};
