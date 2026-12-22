/**
 * What the scheme handler forwards to the gateway: the request with the headers a page could use to
 * pass for something else removed, re-addressed to `http://app`. Pure, so it is unit-tested.
 */
export const SCHEME = "hark-app";
export const ORIGIN = "hark-app://app";
const STRIPPED = ["origin", "authorization", "x-forwarded-host", "x-forwarded-for"];

export function toGatewayRequest(request: Request): Request | null {
  const url = new URL(request.url);
  if (url.host !== "app") return null;
  const headers = new Headers(request.headers);
  for (const name of STRIPPED) headers.delete(name);
  const init: RequestInit & { duplex?: "half" } = {
    method: request.method,
    headers,
    signal: request.signal,
  };
  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = request.body;
    init.duplex = "half";
  }
  return new Request(`http://app${url.pathname}${url.search}`, init);
}

/** Bridge calls are answered only for the app's own page. */
export function trustedSender(url: string | undefined | null): boolean {
  return typeof url === "string" && url.startsWith(`${ORIGIN}/`);
}
