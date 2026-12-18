import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { redact } from "../errors.js";
import { NOOP_LOGGER, type Logger } from "../logger.js";

export const SESSION_OWNERS_FILE = "session-owners.json";

/** `<flow_id>\0<session_id>` -> owner key, the same key `TaiyiAgent.bindSessionOwner` keys by. */
export type SessionOwnerBindings = Record<string, string>;

export function sessionOwnerKey(flowId: string, sessionId: string): string {
  return `${flowId}\0${sessionId}`;
}

/**
 * Session owner bindings kept in the worker's state directory, so a session resumed after a
 * restart lands in its source user's shared workspace again. A missing state directory keeps
 * the bindings in memory only; IO failures are logged and never fail the task.
 */
export class SessionOwnerStore {
  private readonly file: string | undefined;
  private readonly logger: Logger;

  constructor(stateDir: string | undefined, logger: Logger = NOOP_LOGGER) {
    this.file = stateDir ? path.join(stateDir, SESSION_OWNERS_FILE) : undefined;
    this.logger = logger;
  }

  /** Session id -> owner key of the bindings persisted for `flowId`; empty when none are readable. */
  load(flowId: string): Map<string, string> {
    const owners = new Map<string, string>();
    const prefix = `${flowId}\0`;
    for (const [key, owner] of Object.entries(this.read())) {
      if (key.startsWith(prefix) && key.length > prefix.length) {
        owners.set(key.slice(prefix.length), owner);
      }
    }
    return owners;
  }

  /** Persists the owner of a task session; a blank session id or owner, or no state dir, is a no-op. */
  save(flowId: string, sessionId: string, owner: string): void {
    if (this.file === undefined || !sessionId.trim() || !owner.trim()) {
      return;
    }
    try {
      const bindings = this.read();
      bindings[sessionOwnerKey(flowId, sessionId)] = owner.trim();
      const directory = path.dirname(this.file);
      mkdirSync(directory, { recursive: true });
      const temporary = path.join(directory, `.${SESSION_OWNERS_FILE}.${randomUUID()}.tmp`);
      try {
        writeFileSync(temporary, JSON.stringify(bindings, null, 2));
        renameSync(temporary, this.file);
      } finally {
        rmSync(temporary, { force: true });
      }
    } catch (error) {
      this.logger.warn("Unable to persist session owner bindings", { error: redact(error) });
    }
  }

  private read(): SessionOwnerBindings {
    if (this.file === undefined) {
      return {};
    }
    try {
      const value: unknown = JSON.parse(readFileSync(this.file, "utf8"));
      const bindings: SessionOwnerBindings = {};
      if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        for (const [key, owner] of Object.entries(value)) {
          if (typeof owner === "string") {
            bindings[key] = owner;
          }
        }
      }
      return bindings;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.logger.warn("Unable to read session owner bindings", { error: redact(error) });
      }
      return {};
    }
  }
}
