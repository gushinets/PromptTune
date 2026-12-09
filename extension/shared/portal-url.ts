function loopbackHttp(url: URL): boolean {
  const host = url.hostname;
  const ipv4 = host.split(".");
  const loopback =
    host === "localhost" ||
    host === "[::1]" ||
    (ipv4.length === 4 &&
      ipv4[0] === "127" &&
      ipv4.every((part) => /^\d+$/.test(part) && Number(part) <= 255));
  return url.protocol === "http:" && loopback && !url.username && !url.password;
}

/** Development HTTP requires explicit opt-in and both endpoints on loopback. */
export function isPortalAuthorizeUrlAllowed(
  raw: string,
  apiBaseUrl: string,
  allowLoopbackHttp: boolean,
): boolean {
  try {
    const url = new URL(raw);
    if (url.username || url.password) return false;
    if (url.protocol === "https:") return true;
    return allowLoopbackHttp && loopbackHttp(url) && loopbackHttp(new URL(apiBaseUrl));
  } catch {
    return false;
  }
}

/** Public product checkout; never carries credentials or grants local authority. */
export function isPortalPurchaseUrlAllowed(
  raw: unknown,
  apiBaseUrl: string,
  allowLoopbackHttp: boolean,
): raw is string {
  if (typeof raw !== "string") return false;
  try {
    const url = new URL(raw);
    return (
      isPortalAuthorizeUrlAllowed(raw, apiBaseUrl, allowLoopbackHttp) &&
      /^\/[^/]+\/auth-checkout$/.test(url.pathname) &&
      url.search === "?product=prompt-optimizer" &&
      !raw.includes("#")
    );
  } catch {
    return false;
  }
}
