import { describe, expect, it } from "vitest";
import {
  ApiError,
  ApprovalTimeoutError,
  AuthenticationError,
  CloseCode,
  ConfigurationError,
  LICENSE_EXPIRED_DETAIL,
  LICENSE_NOT_STARTED_DETAIL,
  LicenseExpiredError,
  LicenseTerminalLimitError,
  OutboxError,
  ProtocolError,
  SessionClosedError,
  SessionConflictError,
  StreamClosedError,
  TaiyiFlowError,
  ToolExecutionError,
  TransportError,
  isLicenseDetail,
  licenseErrorFromCloseReason,
  redact,
} from "../../src/index.js";

describe("error hierarchy", () => {
  it("derives every public error from TaiyiFlowError", () => {
    const cases: [TaiyiFlowError, { prototype: TaiyiFlowError }][] = [
      [new ConfigurationError("c"), ConfigurationError],
      [new AuthenticationError("a"), TransportError],
      [new StreamClosedError("s", CloseCode.NORMAL), TransportError],
      [new LicenseExpiredError(), TransportError],
      [new LicenseTerminalLimitError(), TransportError],
      [new ProtocolError("p"), TaiyiFlowError],
      [new SessionClosedError(), TaiyiFlowError],
      [new SessionConflictError(), TaiyiFlowError],
      [new ApprovalTimeoutError(), ToolExecutionError],
      [new OutboxError(), TaiyiFlowError],
    ];
    for (const [error, parent] of cases) {
      expect(error).toBeInstanceOf(parent);
      expect(error).toBeInstanceOf(TaiyiFlowError);
      expect(error.name).toBe(error.constructor.name);
    }
  });

  it("keeps the structured close code on a stream error", () => {
    expect(new StreamClosedError("closed", CloseCode.NORMAL).code).toBe(1000);
    expect(new StreamClosedError("closed").code).toBeUndefined();
  });
});

describe("ApiError", () => {
  it("keeps the status, the structured detail and the request location", () => {
    const error = new ApiError(409, { code: "session_conflict" }, { method: "POST", path: "/run" });

    expect(error.status).toBe(409);
    expect(error.detail).toEqual({ code: "session_conflict" });
    expect(error.detailCode).toBe("session_conflict");
    expect(error.method).toBe("POST");
    expect(error.path).toBe("/run");
    expect(error.message).toBe("REST error 409 for POST /run");
    expect(new ApiError(500).message).toBe("REST error 500");
    expect(new ApiError(500).detailCode).toBeUndefined();
  });

  it("reads the machine-readable error code from headers of either shape", () => {
    const expected = "session_concurrency_exceeded";
    expect(
      new ApiError(403, null, { headers: new Headers({ "X-TaiyiFlow-Error-Code": expected }) })
        .errorCode,
    ).toBe(expected);
    expect(
      new ApiError(403, null, { headers: { "x-taiyiflow-error-code": ` ${expected} ` } }).errorCode,
    ).toBe(expected);
    expect(new ApiError(403, null, { headers: new Headers() }).errorCode).toBeUndefined();
  });

  it("exposes detail codes from string and object details only", () => {
    expect(new ApiError(403, "forbidden").detailCode).toBe("forbidden");
    expect(new ApiError(422, { detail: "invalid" }).detailCode).toBe("invalid");
    expect(new ApiError(422, { code: 7 }).detailCode).toBeUndefined();
    expect(new ApiError(422, ["x"]).detailCode).toBeUndefined();
  });
});

describe("license refusals", () => {
  it("matches the backend guard constants exactly", () => {
    expect(isLicenseDetail(LICENSE_EXPIRED_DETAIL)).toBe(true);
    expect(isLicenseDetail(LICENSE_NOT_STARTED_DETAIL)).toBe(true);
    expect(isLicenseDetail(`prefix ${LICENSE_EXPIRED_DETAIL}`)).toBe(false);
    expect(isLicenseDetail({ detail: LICENSE_EXPIRED_DETAIL })).toBe(false);
  });

  it("detects a license refusal embedded in a WS close reason", () => {
    const expired = licenseErrorFromCloseReason(`closed: ${LICENSE_EXPIRED_DETAIL}`);
    expect(expired).toBeInstanceOf(LicenseExpiredError);
    expect(expired!.code).toBe("license_expired");
    expect(expired!.detail).toBe(`closed: ${LICENSE_EXPIRED_DETAIL}`);
    expect(licenseErrorFromCloseReason(LICENSE_NOT_STARTED_DETAIL)).toBeInstanceOf(
      LicenseExpiredError,
    );
    expect(licenseErrorFromCloseReason("Session execution conflict")).toBeUndefined();
    expect(licenseErrorFromCloseReason(null)).toBeUndefined();
  });
});

describe("redaction", () => {
  it("masks credentials in error text", () => {
    const text = redact(
      "ws://host/path?__TOKEN__=secret Authorization: Bearer abc123 api_key=xyz ACCESS_TOKEN: t0ken",
    );

    for (const secret of ["secret", "abc123", "xyz", "t0ken"]) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain("__TOKEN__=***");
    expect(text).toContain("Authorization: Bearer ***");
  });

  it("masks principal credentials, JSON secrets and URL userinfo", () => {
    expect(redact("X-Taiyi-Principal-Credential: tyac-abcdef")).toBe(
      "X-Taiyi-Principal-Credential: ***",
    );
    expect(redact('{"persistent_token": "p-1", "result_token": "r-1"}')).toBe(
      '{"persistent_token": "***", "result_token": "***"}',
    );
    expect(redact("https://user:pass@example.test/a")).toBe("https://***@example.test/a");
    expect(redact("Authorization: Basic dXNlcjpwYXNz")).toBe("Authorization: Basic ***");
  });

  it("redacts every TaiyiFlowError message", () => {
    const error = new ConfigurationError("failed for api_key=hidden-value");

    expect(error.message).toBe("failed for api_key=***");
  });

  it("leaves ordinary text unchanged", () => {
    expect(redact("Session execution conflict: busy")).toBe("Session execution conflict: busy");
  });
});
