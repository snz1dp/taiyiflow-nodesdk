const USER_PREFIX = "/taiyi/composer";
const SERVICE_PREFIX = "/taiyi/backend";

/**
 * Resolves the gateway's service-channel base URL. An explicit non-blank value always wins;
 * otherwise a user base URL ending in `/taiyi/composer` is switched to `/taiyi/backend`, and any
 * other base URL (e.g. a direct backend address) is reused unchanged.
 */
export function resolveServiceBaseUrl(userBaseUrl: string, explicit?: string): string {
  if (explicit !== undefined && explicit.trim()) {
    return explicit.trim().replace(/\/+$/, "");
  }
  const normalized = userBaseUrl.trim().replace(/\/+$/, "");
  if (normalized.endsWith(USER_PREFIX)) {
    return normalized.slice(0, -USER_PREFIX.length) + SERVICE_PREFIX;
  }
  return normalized;
}
