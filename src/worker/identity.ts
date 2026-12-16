import { ConfigurationError } from "../errors.js";

export const WorkerRole = {
  COLLABORATION_WORKER: "collaboration_worker",
  PRIMARY_CLI: "primary_cli",
} as const;
export type WorkerRole = (typeof WorkerRole)[keyof typeof WorkerRole];

export class Ability {
  readonly name: string;

  constructor(name: string) {
    if (!name.trim()) {
      throw new ConfigurationError("Ability name is required");
    }
    this.name = name;
  }

  static shell(): Ability {
    return new Ability("shell");
  }

  static files(): Ability {
    return new Ability("files");
  }

  static search(): Ability {
    return new Ability("search");
  }
}

export class WorkerIdentity {
  readonly workerId: string;
  readonly displayName: string;

  constructor(workerId: string, displayName: string) {
    if (!workerId.trim() || !displayName.trim()) {
      throw new ConfigurationError("worker_id and display_name are required");
    }
    this.workerId = workerId;
    this.displayName = displayName;
  }
}

export interface WorkerRegistrationRequest {
  readonly displayName: string;
  readonly role: WorkerRole;
  readonly abilities?: readonly Ability[];
}

export interface WorkerRegistrationResult {
  readonly identity: WorkerIdentity;
}

/** Third-party identity check of an identity, its role and its abilities. */
export interface WorkerIdentityValidator {
  validate(
    identity: WorkerIdentity,
    role: WorkerRole,
    abilities: readonly Ability[],
  ): Promise<void> | void;
}

/**
 * Built-in identity check: once a `workerId` is configured, only that identity is accepted;
 * an empty one allows every identity. It is a floor, not a replacement for the operator's own
 * identity governance. Referenced from `worker.yml` as
 * `taiyiflow-sdk/worker#ConfiguredIdentityValidator`; the loader passes `identity.worker-id`.
 */
export class ConfiguredIdentityValidator implements WorkerIdentityValidator {
  constructor(readonly workerId: string) {}

  validate(identity: WorkerIdentity): void {
    if (this.workerId.trim() && identity.workerId !== this.workerId.trim()) {
      throw new ConfigurationError(
        "Worker identity does not match the configured identity.worker-id",
      );
    }
  }
}

/** Registers a worker with the third-party identity system and returns the bound identity. */
export interface WorkerRegistrar {
  register(
    request: WorkerRegistrationRequest,
  ): Promise<WorkerRegistrationResult> | WorkerRegistrationResult;
}
