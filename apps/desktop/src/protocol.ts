import { protocol } from "electron";

import type { FetchTarget } from "./boot.ts";
import { SCHEME, toGatewayRequest } from "./request.ts";

/** Synchronously, before `ready`. */
export function registerScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
      },
    },
  ]);
}

/**
 * After `ready`. Every request of the app's window goes to the gateway's Hono app in this process,
 * marked trusted; `current` gives the running gateway's app, or the static one while blocked.
 */
export function handleScheme(current: () => FetchTarget): void {
  protocol.handle(SCHEME, async (request) => {
    const forwarded = toGatewayRequest(request);
    if (!forwarded) return new Response(null, { status: 404 });
    return current().fetch(forwarded, { trusted: true });
  });
}
