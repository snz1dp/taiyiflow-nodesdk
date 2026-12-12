import { StreamIdleTimeoutError } from "./errors.js";

const MIN_TOOL_TIMEOUT_MS = 31 * 60_000;
const TOOL_TIMEOUT_MARGIN_MS = 60_000;

/** Stream-level idle guard: while a tool runs, the tool period applies instead of the idle period. */
export class StreamIdleWatchdog {
  static deriveToolTimeoutMs(maxRegisteredMs: number | undefined): number {
    return maxRegisteredMs === undefined
      ? MIN_TOOL_TIMEOUT_MS
      : Math.max(MIN_TOOL_TIMEOUT_MS, maxRegisteredMs + TOOL_TIMEOUT_MARGIN_MS);
  }

  private readonly idleTimeoutMs: number;
  private readonly toolTimeoutMs: number;
  private tools = 0;

  constructor(idleTimeoutMs: number, toolTimeoutMs: number) {
    if (idleTimeoutMs < 0) {
      throw new RangeError("streamIdleTimeoutMs must be non-negative (0 disables idle checks)");
    }
    if (!(toolTimeoutMs > 0)) {
      throw new RangeError("toolTimeoutMs must be positive");
    }
    this.idleTimeoutMs = idleTimeoutMs;
    this.toolTimeoutMs = toolTimeoutMs;
  }

  /** Undefined disables the check. */
  get effectiveTimeoutMs(): number | undefined {
    if (this.tools > 0) {
      return this.toolTimeoutMs;
    }
    return this.idleTimeoutMs > 0 ? this.idleTimeoutMs : undefined;
  }

  toolStarted(): void {
    this.tools += 1;
  }

  toolFinished(): void {
    this.tools = Math.max(0, this.tools - 1);
  }
}

/**
 * Fails the source with `StreamIdleTimeoutError` when no event arrives in time and aborts the
 * transport so its connection is released. The timer only runs while waiting for an event.
 */
export async function* withIdleWatchdog<T>(
  source: AsyncIterable<T>,
  watchdog: StreamIdleWatchdog,
  abort: AbortController,
): AsyncGenerator<T, void, undefined> {
  const iterator = source[Symbol.asyncIterator]();
  try {
    for (;;) {
      let next: IteratorResult<T>;
      try {
        next = await waitNext(iterator, watchdog.effectiveTimeoutMs, abort.signal);
      } catch (error) {
        if (error instanceof StreamIdleTimeoutError) {
          abort.abort();
        }
        throw error;
      }
      if (next.done) {
        return;
      }
      yield next.value;
    }
  } finally {
    // Once aborted the run is over: an uncooperative source must not hold the producer open.
    const closing = iterator.return?.();
    if (abort.signal.aborted) {
      void Promise.resolve(closing).catch(() => undefined);
    } else {
      await closing;
    }
  }
}

const DONE: IteratorResult<never> = { value: undefined, done: true };

function waitNext<T>(
  iterator: AsyncIterator<T>,
  timeoutMs: number | undefined,
  signal: AbortSignal,
): Promise<IteratorResult<T>> {
  const next = iterator.next();
  if (timeoutMs === undefined) {
    return signal.aborted ? Promise.resolve(DONE) : next;
  }
  return new Promise((resolve, reject) => {
    const finish = (settle: () => void): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      settle();
    };
    const timer = setTimeout(
      () =>
        finish(() =>
          reject(new StreamIdleTimeoutError(`Stream idle timeout after ${timeoutMs}ms`)),
        ),
      timeoutMs,
    );
    const onAbort = (): void => finish(() => resolve(DONE));
    timer.unref();
    signal.addEventListener("abort", onAbort, { once: true });
    next.then(
      (result) => finish(() => resolve(result)),
      (error: unknown) => finish(() => reject(error)),
    );
  });
}
