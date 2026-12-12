import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  type CipherGCM,
  type DecipherGCM,
} from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { AuthenticationError, ConfigurationError } from "../errors.js";
import { NOOP_LOGGER, type Logger } from "../logger.js";

const REDACTED = "PersistentCredentials(<redacted>)";
const INSPECT = Symbol.for("nodejs.util.inspect.custom");
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const OWNER_ONLY = 0o600;

/** Persistent token, device id and access token. Printing or serializing never reveals the values. */
export class PersistentCredentials {
  readonly persistentToken: string;
  readonly deviceId: string;
  readonly accessToken: string;

  constructor(persistentToken: string, deviceId: string, accessToken: string) {
    this.persistentToken = persistentToken;
    this.deviceId = deviceId;
    this.accessToken = accessToken;
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  [INSPECT](): string {
    return REDACTED;
  }
}

export interface CredentialStore {
  load(): PersistentCredentials | undefined;
  save(credentials: PersistentCredentials): void;
  clear(): void;
}

export interface EncryptedFileCredentialStoreInit {
  readonly workspace?: string;
  readonly logger?: Logger;
}

/** AES-256-GCM credential file plus a separate 32-byte key file, both written with owner-only permissions. */
export class EncryptedFileCredentialStore implements CredentialStore {
  private readonly credentialFile: string;
  private readonly keyFile: string;
  private readonly logger: Logger;

  constructor(
    credentialFile: string,
    keyFile: string,
    init: EncryptedFileCredentialStoreInit = {},
  ) {
    this.credentialFile = resolved(credentialFile);
    this.keyFile = resolved(keyFile);
    if (this.credentialFile === this.keyFile) {
      throw new ConfigurationError("credential_file and key_file must be different");
    }
    if (init.workspace !== undefined) {
      const root = resolved(init.workspace);
      for (const file of [this.credentialFile, this.keyFile]) {
        if (file === root || file.startsWith(root + path.sep)) {
          throw new ConfigurationError(
            "Credential and key files must be outside the ordinary workspace",
          );
        }
      }
    }
    this.logger = init.logger ?? NOOP_LOGGER;
    for (const file of [this.credentialFile, this.keyFile]) {
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    }
  }

  load(): PersistentCredentials | undefined {
    this.warnLoosePermissions(this.credentialFile);
    let encrypted: Buffer;
    try {
      encrypted = readFileSync(this.credentialFile);
    } catch (error) {
      if (isMissing(error)) {
        return undefined;
      }
      throw new AuthenticationError("Unable to read encrypted worker credentials");
    }
    const key = this.readKey();
    let value: unknown;
    try {
      const nonce = encrypted.subarray(0, NONCE_BYTES);
      const body = encrypted.subarray(NONCE_BYTES);
      if (body.length < TAG_BYTES) {
        throw new Error("short ciphertext");
      }
      const decipher = createDecipheriv("aes-256-gcm", key, nonce) as DecipherGCM;
      decipher.setAuthTag(body.subarray(body.length - TAG_BYTES));
      const plaintext = Buffer.concat([
        decipher.update(body.subarray(0, body.length - TAG_BYTES)),
        decipher.final(),
      ]);
      value = JSON.parse(plaintext.toString("utf8"));
    } catch {
      // Parse errors quote the payload, so only the fixed message is kept.
      throw new AuthenticationError("Encrypted worker credentials are invalid");
    }
    if (!isRecord(value)) {
      throw new AuthenticationError("Encrypted worker credentials are invalid");
    }
    const fields = ["persistentToken", "deviceId", "accessToken"].map((field) => value[field]);
    if (fields.some((field) => typeof field !== "string" || !field.trim())) {
      throw new AuthenticationError("Encrypted worker credentials are invalid");
    }
    const [persistentToken, deviceId, accessToken] = fields as [string, string, string];
    return new PersistentCredentials(persistentToken, deviceId, accessToken);
  }

  save(credentials: PersistentCredentials): void {
    const key = fileExists(this.keyFile) ? this.readKey() : this.createKey();
    const plaintext = Buffer.from(
      JSON.stringify({
        persistentToken: credentials.persistentToken,
        deviceId: credentials.deviceId,
        accessToken: credentials.accessToken,
      }),
      "utf8",
    );
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv("aes-256-gcm", key, nonce) as CipherGCM;
    const sealed = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    atomicWrite(this.credentialFile, Buffer.concat([nonce, sealed]));
  }

  clear(): void {
    try {
      unlinkSync(this.credentialFile);
    } catch (error) {
      if (!isMissing(error)) {
        throw new AuthenticationError("Unable to clear worker credentials");
      }
    }
  }

  /** Warns, never refuses: some platforms and mounted volumes expose no POSIX permission bits. */
  private warnLoosePermissions(file: string): void {
    if (process.platform === "win32") {
      return;
    }
    let mode: number;
    try {
      mode = statSync(file).mode & 0o777;
    } catch {
      return;
    }
    if (mode & 0o077) {
      this.logger.warn(
        `Credential file ${path.basename(file)} has permissions ${mode.toString(8).padStart(4, "0")}; expected 0600. Restrict access to the owning user.`,
      );
    }
  }

  private readKey(): Buffer {
    this.warnLoosePermissions(this.keyFile);
    let key: Buffer;
    try {
      key = readFileSync(this.keyFile);
    } catch {
      throw new AuthenticationError("Unable to read credential encryption key");
    }
    if (key.length !== KEY_BYTES) {
      throw new AuthenticationError("Credential encryption key is invalid");
    }
    return key;
  }

  private createKey(): Buffer {
    const key = randomBytes(KEY_BYTES);
    atomicWrite(this.keyFile, key);
    return key;
  }
}

function resolved(value: string): string {
  const expanded =
    value === "~"
      ? homedir()
      : value.startsWith("~/")
        ? path.join(homedir(), value.slice(2))
        : value;
  return path.resolve(expanded);
}

function fileExists(file: string): boolean {
  try {
    statSync(file);
    return true;
  } catch {
    return false;
  }
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Same-directory temporary file, flushed and renamed, so a crash never leaves a partial credential. */
function atomicWrite(target: string, content: Buffer): void {
  const temporary = path.join(
    path.dirname(target),
    `.${path.basename(target)}.${process.pid}.${randomBytes(6).toString("hex")}`,
  );
  let descriptor: number | undefined;
  try {
    descriptor = openSync(temporary, "wx", OWNER_ONLY);
    writeSync(descriptor, content);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporary, target);
  } catch {
    if (descriptor !== undefined) {
      closeSync(descriptor);
    }
    try {
      unlinkSync(temporary);
    } catch {
      // The temporary file was never created.
    }
    throw new AuthenticationError("Unable to write encrypted worker credentials");
  }
}
