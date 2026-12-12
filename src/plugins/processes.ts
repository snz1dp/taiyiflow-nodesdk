import { type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as osConstants } from "node:os";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { NOOP_LOGGER, type Logger } from "../logger.js";

export interface OutputSlice {
  readonly data: string;
  readonly next_offset: number;
  readonly dropped_chars: number;
  readonly offset_reset: boolean;
}

/** Bounded text buffer for one stream; counting is by characters, not bytes. */
export class OutputBuffer {
  data = "";
  private totalChars = 0;
  private droppedChars = 0;

  constructor(
    readonly capacity: number,
    private readonly init: { readonly dropOldest?: boolean } = {},
  ) {}

  get truncated(): boolean {
    return this.droppedChars > 0;
  }

  append(value: string): void {
    this.totalChars += value.length;
    if (this.init.dropOldest === false) {
      const remaining = Math.max(0, this.capacity - this.data.length);
      this.data += value.slice(0, remaining);
      this.droppedChars += Math.max(0, value.length - remaining);
      return;
    }
    this.data += value;
    const overflow = this.data.length - this.capacity;
    if (overflow > 0) {
      this.data = this.data.slice(overflow);
      this.droppedChars += overflow;
    }
  }

  output(offset: number): OutputSlice {
    const base = this.totalChars - this.data.length;
    const start = Math.max(0, offset - base);
    return {
      data: this.data.slice(start),
      next_offset: base + this.data.length,
      dropped_chars: this.droppedChars,
      offset_reset: offset < base,
    };
  }
}

export type ManagedProcessStatus = "running" | "timed_out" | "stopped" | "finished";

export interface ManagedProcessInit {
  readonly handle?: string;
  readonly sessionId: string;
  readonly command: readonly string[];
  readonly cwd: string;
  readonly runId?: string;
  readonly taskId?: string;
  readonly outputCapacity: number;
  readonly logger?: Logger;
}

/** An SDK-private handle on one child process; the handle is neither a taskId nor a PID. */
export class ManagedProcess {
  readonly handle: string;
  readonly stdout: OutputBuffer;
  readonly stderr: OutputBuffer;
  readonly createdAt = new Date();
  endedAt: Date | undefined = undefined;
  stopped = false;
  timedOut = false;
  private started = false;
  private readonly exitedResolver: () => void;
  /** Resolves once the process exited and both output streams reached EOF. */
  readonly exited: Promise<void>;

  constructor(
    readonly child: ChildProcess,
    private readonly init: ManagedProcessInit,
  ) {
    this.handle = init.handle ?? randomUUID();
    this.stdout = new OutputBuffer(init.outputCapacity);
    this.stderr = new OutputBuffer(init.outputCapacity);
    const exited = deferred<void>();
    this.exited = exited.promise;
    this.exitedResolver = exited.resolve;
  }

  get sessionId(): string {
    return this.init.sessionId;
  }

  get command(): readonly string[] {
    return this.init.command;
  }

  get cwd(): string {
    return this.init.cwd;
  }

  get runId(): string | undefined {
    return this.init.runId;
  }

  get taskId(): string | undefined {
    return this.init.taskId;
  }

  /** POSIX convention: a signal death is reported as the negated signal number. */
  get returnCode(): number | null {
    return processReturnCode(this.child);
  }

  get status(): ManagedProcessStatus {
    if (this.returnCode === null) {
      return "running";
    }
    if (this.timedOut) {
      return "timed_out";
    }
    return this.stopped ? "stopped" : "finished";
  }

  start(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    const readers = Promise.all([
      readStream(this.child.stdout, this.stdout),
      readStream(this.child.stderr, this.stderr),
    ]);
    this.child.once("close", () => {
      void readers.then(() => {
        this.endedAt = new Date();
        this.exitedResolver();
      });
    });
  }

  stop(): void {
    if (this.returnCode !== null) {
      return;
    }
    this.stopped = true;
    terminateProcess(this.child, this.init.logger);
  }

  describe(): Record<string, unknown> {
    const result: Record<string, unknown> = {
      process_handle: this.handle,
      status: this.status,
      command: [...this.command],
      cwd: this.cwd,
      session_id: this.sessionId,
      created_at: this.createdAt.toISOString(),
      ended_at: this.endedAt?.toISOString() ?? null,
      exit_code: this.returnCode,
    };
    if (this.runId) {
      result["run_id"] = this.runId;
    }
    if (this.taskId) {
      result["task_id"] = this.taskId;
    }
    return result;
  }
}

export interface BackgroundProcessRegistryInit {
  readonly maxProcesses?: number;
  readonly outputCapacity?: number;
  readonly logger?: Logger;
}

const CLOSE_GRACE_MS = 2_000;

export class BackgroundProcessRegistry {
  readonly maxProcesses: number;
  readonly outputCapacity: number;
  private readonly processes = new Map<string, ManagedProcess>();

  constructor(private readonly init: BackgroundProcessRegistryInit = {}) {
    this.maxProcesses = init.maxProcesses ?? 64;
    this.outputCapacity = init.outputCapacity ?? 65_536;
  }

  add(
    child: ChildProcess,
    init: Omit<ManagedProcessInit, "handle" | "outputCapacity">,
  ): ManagedProcess {
    this.cleanupFinished();
    if (this.processes.size >= this.maxProcesses) {
      terminateProcess(child, this.init.logger);
      throw new RangeError("Background process limit reached");
    }
    const entry = new ManagedProcess(child, {
      ...init,
      outputCapacity: this.outputCapacity,
      logger: this.init.logger,
    });
    this.processes.set(entry.handle, entry);
    entry.start();
    return entry;
  }

  list(sessionId: string): ManagedProcess[] {
    return [...this.processes.values()].filter((entry) => entry.sessionId === sessionId);
  }

  /** A handle is only valid within its own session. */
  find(handle: string, sessionId: string): ManagedProcess | undefined {
    const entry = this.processes.get(handle);
    return entry?.sessionId === sessionId ? entry : undefined;
  }

  /** Stops every still-running process of one session; the caller owns the wait. */
  stopSession(sessionId: string): number {
    const entries = this.list(sessionId);
    for (const entry of entries) {
      entry.stop();
    }
    return entries.length;
  }

  cleanupFinished(sessionId?: string): number {
    let removed = 0;
    for (const [handle, entry] of this.processes) {
      if (entry.returnCode !== null && (sessionId === undefined || entry.sessionId === sessionId)) {
        this.processes.delete(handle);
        removed += 1;
      }
    }
    return removed;
  }

  remove(handle: string, sessionId: string): boolean {
    const entry = this.find(handle, sessionId);
    if (!entry || entry.returnCode === null) {
      return false;
    }
    this.processes.delete(handle);
    return true;
  }

  async close(): Promise<void> {
    const entries = [...this.processes.values()];
    for (const entry of entries) {
      entry.stop();
    }
    await settleWithin(
      entries.map((entry) => entry.exited),
      CLOSE_GRACE_MS,
    );
    this.processes.clear();
  }
}

export async function readStream(
  stream: Readable | null | undefined,
  output: OutputBuffer,
): Promise<void> {
  if (!stream) {
    return;
  }
  await new Promise<void>((resolve) => {
    const decoder = new StringDecoder("utf-8");
    let done = false;
    const finish = (): void => {
      if (done) {
        return;
      }
      done = true;
      output.append(decoder.end());
      resolve();
    };
    stream.on("data", (chunk: Buffer | string) => {
      output.append(typeof chunk === "string" ? chunk : decoder.write(chunk));
    });
    stream.once("end", finish);
    stream.once("close", finish);
    stream.once("error", finish);
  });
}

export function processReturnCode(child: ChildProcess): number | null {
  if (child.exitCode !== null) {
    return child.exitCode;
  }
  const signal = child.signalCode;
  if (!signal) {
    return null;
  }
  return -(osConstants.signals[signal as keyof typeof osConstants.signals] ?? 0);
}

/** Kills the whole process tree through the session created by `detached: true`. */
export function terminateProcess(child: ChildProcess, logger: Logger = NOOP_LOGGER): void {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) {
    return;
  }
  try {
    if (process.platform === "win32") {
      child.kill("SIGKILL");
    } else {
      process.kill(-child.pid, "SIGKILL");
    }
  } catch (error) {
    logger.debug("Process termination skipped", { error: String(error) });
  }
}

async function settleWithin(promises: readonly Promise<void>[], timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const grace = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
    timer.unref?.();
  });
  await Promise.race([Promise.allSettled(promises), grace]);
  clearTimeout(timer);
}

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
