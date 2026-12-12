const FLOW_ERROR_CODE_HEADER = "x-taiyiflow-error-code";

const SENSITIVE =
  /(__TOKEN__=|authorization\s*[:=]\s*(?:bearer|basic)\s+|(?:api[_-]?key|access[_-]?token|persistent[_-]?token|result[_-]?token)["']?\s*[:=]\s*["']?|x-taiyi-principal-credential\s*[:=]\s*["']?)[^\s&;,"']+/gi;
const URL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]+@/gi;

export function redact(value: unknown): string {
  return String(value).replace(SENSITIVE, "$1***").replace(URL_USERINFO, "$1***@");
}

function headerValue(
  headers: Headers | Readonly<Record<string, string>> | undefined,
  name: string,
): string | undefined {
  if (!headers) {
    return undefined;
  }
  if (headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

export class TaiyiFlowError extends Error {
  constructor(message = "", options?: ErrorOptions) {
    super(redact(message), options);
    this.name = new.target.name;
  }
}

export class ConfigurationError extends TaiyiFlowError {}

export class TransportError extends TaiyiFlowError {}

export class ProtocolError extends TaiyiFlowError {}

export class AuthenticationError extends TransportError {}

export class StreamConnectionError extends TransportError {}

export class RequestTimeoutError extends TransportError {}

export class StreamIdleTimeoutError extends TransportError {}

export class StreamClosedError extends TransportError {
  constructor(
    message = "",
    readonly code: number | undefined = undefined,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export const LICENSE_EXPIRED_DETAIL = "产品服务授权已到期，请联系厂商购买授权";
export const LICENSE_NOT_STARTED_DETAIL = "产品服务授权尚未生效，请核对授权开始时间";

export function isLicenseDetail(detail: unknown): boolean {
  return detail === LICENSE_EXPIRED_DETAIL || detail === LICENSE_NOT_STARTED_DETAIL;
}

export class LicenseError extends TransportError {
  constructor(
    message = "",
    readonly code: string,
    readonly detail: unknown = undefined,
  ) {
    super(message);
  }
}

export function licenseErrorFromCloseReason(
  reason: string | null | undefined,
): LicenseExpiredError | undefined {
  if (!reason) {
    return undefined;
  }
  if (reason.includes(LICENSE_EXPIRED_DETAIL)) {
    return new LicenseExpiredError(LICENSE_EXPIRED_DETAIL, reason);
  }
  if (reason.includes(LICENSE_NOT_STARTED_DETAIL)) {
    return new LicenseExpiredError(LICENSE_NOT_STARTED_DETAIL, reason);
  }
  return undefined;
}

export class LicenseExpiredError extends LicenseError {
  constructor(message = "", detail: unknown = undefined) {
    super(message, "license_expired", detail);
  }
}

export class LicenseTerminalLimitError extends LicenseError {
  constructor(message = "", detail: unknown = undefined) {
    super(message, "license_terminal_limit", detail);
  }
}

export interface ApiErrorInit {
  readonly method?: string;
  readonly path?: string;
  readonly headers?: Headers | Readonly<Record<string, string>>;
}

export class ApiError extends TransportError {
  readonly status: number;
  readonly detail: unknown;
  readonly method: string | undefined;
  readonly path: string | undefined;
  readonly errorCode: string | undefined;

  constructor(status: number, detail: unknown = undefined, init: ApiErrorInit = {}) {
    const location = init.method && init.path ? ` for ${init.method} ${init.path}` : "";
    super(`REST error ${status}${location}`);
    this.status = status;
    this.detail = detail;
    this.method = init.method;
    this.path = init.path;
    this.errorCode = headerValue(init.headers, FLOW_ERROR_CODE_HEADER);
  }

  get detailCode(): string | undefined {
    if (typeof this.detail === "string") {
      return this.detail;
    }
    if (typeof this.detail === "object" && this.detail !== null && !Array.isArray(this.detail)) {
      const code =
        (this.detail as Record<string, unknown>)["code"] ??
        (this.detail as Record<string, unknown>)["detail"];
      return typeof code === "string" ? code : undefined;
    }
    return undefined;
  }
}

export class SessionClosedError extends TaiyiFlowError {}

export class SessionConflictError extends TaiyiFlowError {}

/** A skill operation failed for a reason other than invalid input (a `RangeError`). */
export class SkillError extends TaiyiFlowError {}

export class ToolExecutionError extends TaiyiFlowError {}

export class ApprovalTimeoutError extends ToolExecutionError {}

export class RecoveryError extends TaiyiFlowError {}

export class OutboxError extends RecoveryError {}

export class ReportConflictError extends RecoveryError {}

export class FlowRunError extends TransportError {}

/** The platform may or may not have accepted the submission; never resubmit blindly. */
export class SubmissionUnknownError extends FlowRunError {}

export class FlowRunTimeoutError extends FlowRunError {
  readonly taskId: string;
  readonly cancellationRequested: boolean;

  constructor(taskId: string, cancellationRequested: boolean) {
    const suffix = cancellationRequested ? " after cancellation was requested" : "";
    super(`Flow task did not reach a terminal status before timeout${suffix}`);
    this.taskId = taskId;
    this.cancellationRequested = cancellationRequested;
  }
}
