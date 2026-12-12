const HEURISTIC_SEGMENTS: readonly string[] = ["/login", "/signin", "/logout"];

/**
 * Classifies a page URL as a login or authorization page. Declared patterns win
 * and disable the fallback heuristics; this is a URL check only, with no DOM probing.
 */
export function isLoginGate(
  url: string | undefined,
  declaredPatterns: readonly string[] = [],
  ssoLoginUrl?: string,
): boolean {
  if (!url?.trim() || url === "about:blank") {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  // The SSO login flow itself (one-time ticket) must never be flagged.
  if (hasTicketParameter(parsed.search)) {
    return false;
  }
  const pathAndHash = parsed.hash ? parsed.pathname + parsed.hash : parsed.pathname;

  const patterns = declaredPatterns.filter((pattern) => pattern?.trim());
  if (patterns.length > 0) {
    return patterns.some((pattern) => pathAndHash.includes(pattern));
  }

  const ssoLoginUrlTrimmed = ssoLoginUrl?.trim();
  if (ssoLoginUrlTrimmed) {
    const login = parseHttpUrl(ssoLoginUrlTrimmed);
    if (login && sameOrigin(parsed, login) && normalizedPath(parsed) === normalizedPath(login)) {
      return true;
    }
  }

  const path = parsed.pathname.toLowerCase();
  return HEURISTIC_SEGMENTS.some((segment) => path.includes(segment));
}

function parseHttpUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

function hasTicketParameter(search: string): boolean {
  return search
    .replace(/^\?/, "")
    .split("&")
    .some((pair) => pair.split("=", 1)[0] === "ticket");
}

function sameOrigin(left: URL, right: URL): boolean {
  return (
    left.protocol === right.protocol &&
    left.hostname === right.hostname &&
    portOf(left) === portOf(right)
  );
}

function portOf(url: URL): string {
  return url.port || (url.protocol === "https:" ? "443" : "80");
}

function normalizedPath(url: URL): string {
  const pathname = url.pathname || "/";
  return pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
}
