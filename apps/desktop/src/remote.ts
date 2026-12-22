import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { log, type Sealer, writeFileAtomic } from "@hark/gateway/lib";
import type { FetchTarget } from "./boot.ts";

/** Only the packaged UI is trusted. The server receives the same privileges as a paired phone. */
export function remoteClient(
  home: string,
  sealer: Sealer | undefined,
  assets: FetchTarget,
  send = fetch,
) {
  const path = join(home, "remote.json");
  if (!existsSync(path)) return;
  const config = JSON.parse(readFileSync(path, "utf8"));
  const url = new URL(config.origin);
  if (
    url.protocol !== "https:" ||
    (url.origin !== config.origin && url.origin + "/" !== config.origin) ||
    !sealer
  )
    throw new Error("Remote Hark needs an HTTPS origin and secure storage.");
  const origin = url.origin;
  const saved = config.sealed && sealer.open(config.sealed);
  const previous = saved ? JSON.parse(saved) : null;
  let token: string | undefined = previous?.origin === origin ? previous.token : undefined;
  let lastStatus = 0;
  const pair = async (code: string) => {
    const response = await send(origin + "/v1/pair", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(12000),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, device: hostname().split(".")[0] }),
    });
    if (!response.ok) return response;
    const paired = await response.json();
    if (typeof paired.token !== "string" || !paired.token) throw new Error("Invalid device token");
    const sealed = sealer.seal(JSON.stringify({ origin, token: paired.token }));
    writeFileAtomic(path, JSON.stringify({ origin, sealed }) + "\n");
    token = paired.token;
    return Response.json({ token: "paired" });
  };
  return {
    origin,
    async start() {
      if (!token && typeof config.code === "string") {
        try {
          await pair(config.code);
        } catch {
          log.warn("Remote pairing unavailable");
        }
      }
    },
    async fetch(request: Request) {
      const { pathname, search } = new URL(request.url);
      if (!pathname.startsWith("/v1/")) return assets.fetch(request);
      if (pathname === "/v1/pair" && request.method === "POST")
        return pair((await request.json()).code);
      if (!/^\/v1\/(state|events|inbox|turns|calls(\/[\w-]+(\/(text|focus))?)?)$/.test(pathname))
        return new Response(null, { status: 404 });
      if (!token)
        return Response.json(
          { error: { code: "unauthorized", message: "Pair this Mac." } },
          { status: 401 },
        );
      const headers = new Headers({ authorization: "Bearer " + token });
      const content = request.headers.get("content-type");
      if (content) headers.set("content-type", content);
      const response = await send(origin + pathname + search, {
        method: request.method,
        headers,
        redirect: "error",
        signal: request.signal,
        ...(request.body ? { body: await request.arrayBuffer() } : {}),
      });
      if (pathname === "/v1/state" && lastStatus !== response.status) {
        lastStatus = response.status;
        log.info("Remote gateway state HTTP " + lastStatus);
      }
      if (pathname === "/v1/events" && response.ok) log.info("Remote event stream connected");
      return new Response(response.body, {
        status: response.status,
        headers: {
          "content-type": response.headers.get("content-type") ?? "application/json",
          "cache-control": "no-store",
        },
      });
    },
  };
}
