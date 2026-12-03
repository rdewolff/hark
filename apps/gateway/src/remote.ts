import { existsSync } from "node:fs";
import { posix, win32 } from "node:path";
import type { RemoteStatus } from "@hark/core/wire";

import { GatewayError } from "./gateway.ts";
import { parseListen } from "./service.ts";
import type { Run } from "./t3-locate.ts";

/**
 * The phone address (§10 of the desktop spec). A phone's browser only opens the microphone over
 * HTTPS, so phones need an HTTPS address for this computer: Tailscale Serve, which Hark can turn
 * on with one click when Tailscale runs, or an address the user types. Only stdout is read:
 * stderr can carry node names and keys, and a stale second CLI prints its version warning there.
 */

const STATUS_TIMEOUT_MS = 3_500;
const SERVE_TIMEOUT_MS = 10_000;
/** Port 443 is never chosen: T3 Code's own Tailscale setup uses it. */
const PORTS = [8443, 8444, 8445, 8446, 8447, 8448, 8449, 8450];

/**
 * The Tailscale CLI: the app's own on macOS (it matches the running daemon; a Homebrew one can be
 * older), then Homebrew and /usr/local; on Windows the installed one; then PATH. `HARK_TAILSCALE`
 * names another (or `none`), for tests.
 */
export function findTailscale(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  exists: (path: string) => boolean = existsSync,
): string | null {
  if (env.HARK_TAILSCALE) return env.HARK_TAILSCALE === "none" ? null : env.HARK_TAILSCALE;
  const path = platform === "win32" ? win32 : posix;
  const candidates =
    platform === "win32"
      ? [path.join(env.ProgramFiles ?? "C:\\Program Files", "Tailscale", "tailscale.exe")]
      : [
          "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
          "/opt/homebrew/bin/tailscale",
          "/usr/local/bin/tailscale",
        ];
  const searchPath = (env.PATH ?? env.Path ?? "")
    .split(platform === "win32" ? ";" : ":")
    .filter(Boolean);
  for (const dir of searchPath)
    candidates.push(path.join(dir, platform === "win32" ? "tailscale.exe" : "tailscale"));
  return candidates.find((candidate) => exists(candidate)) ?? null;
}

interface TailscaleStatus {
  BackendState?: string;
  Self?: { DNSName?: string; CapMap?: Record<string, unknown> };
}

interface ServeStatus {
  TCP?: Record<string, unknown>;
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>;
}

function parseJson<T>(text: string): T | null {
  try {
    const value = JSON.parse(text.trim() || "{}") as unknown;
    return value && typeof value === "object" ? (value as T) : null;
  } catch {
    return null;
  }
}

/** `http://127.0.0.1:3774` for a listen address, with `localhost` mapped to 127.0.0.1. */
export function proxyTarget(listen: string): string {
  const { host, port } = parseListen(listen);
  const local = ["localhost", "0.0.0.0", "::", ""].includes(host) ? "127.0.0.1" : host;
  return `http://${local.includes(":") ? `[${local}]` : local}:${port}`;
}

function sameTarget(proxy: string | undefined, target: string): boolean {
  if (!proxy) return false;
  try {
    const url = new URL(proxy.includes("://") ? proxy : `http://${proxy}`);
    const host = url.hostname === "localhost" ? "127.0.0.1" : url.hostname;
    return `http://${host}:${url.port || "80"}` === target;
  } catch {
    return false;
  }
}

export interface RemoteDeps {
  publicUrl: string | null;
  listen: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  run: Run;
  /** This gateway's instance id, to tell whether the public address reaches it. */
  instance: string;
  fetchImpl?: typeof fetch;
  exists?: (path: string) => boolean;
}

interface Located {
  cli: string | null;
  state: RemoteStatus["tailscale"]["state"];
  dnsName: string | null;
  serve: ServeStatus;
  /** The Serve entry that proxies to this gateway: its https port. */
  servingPort: number | null;
}

async function locate(deps: RemoteDeps): Promise<Located> {
  const cli = findTailscale(deps.env, deps.platform, deps.exists);
  const none: Located = { cli, state: "missing", dnsName: null, serve: {}, servingPort: null };
  if (!cli) return none;
  const status = await deps
    .run(cli, ["status", "--json"], { timeoutMs: STATUS_TIMEOUT_MS })
    .catch(() => null);
  const parsed = status ? parseJson<TailscaleStatus>(status.stdout) : null;
  const dnsName = parsed?.Self?.DNSName?.replace(/\.$/, "") || null;
  if (!parsed || parsed.BackendState !== "Running" || !dnsName)
    return { ...none, state: "stopped", dnsName };
  const served = await deps
    .run(cli, ["serve", "status", "--json"], { timeoutMs: STATUS_TIMEOUT_MS })
    .catch(() => null);
  const serve = (served && parseJson<ServeStatus>(served.stdout)) ?? {};
  const target = proxyTarget(deps.listen);
  let servingPort: number | null = null;
  for (const [key, entry] of Object.entries(serve.Web ?? {})) {
    if (sameTarget(entry.Handlers?.["/"]?.Proxy, target)) {
      const port = Number(key.slice(key.lastIndexOf(":") + 1));
      servingPort = Number.isInteger(port) ? port : 443;
      break;
    }
  }
  if (servingPort !== null) return { cli, state: "serving", dnsName, serve, servingPort };
  // An older CLI reports no CapMap at all: assume HTTPS is available.
  const capMap = parsed.Self?.CapMap;
  const https =
    !capMap || Object.keys(capMap).some((key) => key === "https" || key.endsWith("/https"));
  return { cli, state: https ? "ready" : "no_https", dnsName, serve, servingPort: null };
}

function freePort(serve: ServeStatus): number | null {
  const used = new Set(Object.keys(serve.TCP ?? {}).map(Number));
  return PORTS.find((port) => !used.has(port)) ?? null;
}

function command(port: number, listen: string): string {
  return `tailscale serve --bg --https=${port} ${proxyTarget(listen)}`;
}

/** Whether `<publicUrl>/v1/health` answers with this gateway's instance id. */
async function reachable(deps: RemoteDeps): Promise<boolean | null> {
  if (!deps.publicUrl) return null;
  try {
    const response = await (deps.fetchImpl ?? fetch)(
      `${deps.publicUrl.replace(/\/$/, "")}/v1/health`,
      { signal: AbortSignal.timeout(3_000) },
    );
    const body = (await response.json()) as { instance?: unknown };
    return body.instance === deps.instance;
  } catch {
    return false;
  }
}

export async function remoteStatus(deps: RemoteDeps): Promise<RemoteStatus> {
  const [found, reach] = await Promise.all([locate(deps), reachable(deps)]);
  let url: string | null = null;
  let shown: string | null = null;
  if (found.state === "serving" && found.dnsName)
    url = `https://${found.dnsName}:${found.servingPort}`;
  if (found.state === "ready" && found.dnsName) {
    const port = freePort(found.serve);
    if (port) {
      url = `https://${found.dnsName}:${port}`;
      shown = command(port, deps.listen);
    }
  }
  return {
    publicUrl: deps.publicUrl,
    reachable: reach,
    tailscale: { state: found.state, url, command: shown },
  };
}

function serveError(stdout: string, stderr: string): GatewayError {
  const text = `${stdout}\n${stderr}`.toLowerCase();
  if (/access denied|permission denied|requires root|administrator|elevat|sudo/.test(text))
    return new GatewayError(
      "tailscale_permission_denied",
      "Tailscale refused. Run the command in a terminal with administrator rights.",
      502,
    );
  if (/not logged in|needslogin|logged out|log in/.test(text))
    return new GatewayError(
      "tailscale_not_logged_in",
      "Open Tailscale and sign in, then check again.",
      409,
    );
  // Nothing is quoted from stderr: it can contain node names and keys.
  return new GatewayError(
    "tailscale_failed",
    "Tailscale couldn't turn on phone access. Check Tailscale, then try again.",
    502,
  );
}

/** Runs `tailscale serve --bg --https=<port> http://<listen>`; returns the new address. */
export async function enableServe(deps: RemoteDeps): Promise<string> {
  const found = await locate(deps);
  if (found.state === "serving" && found.dnsName)
    return `https://${found.dnsName}:${found.servingPort}`;
  if (found.state === "missing" || !found.cli)
    throw new GatewayError("tailscale_failed", "Tailscale isn't installed on this computer.", 409);
  if (found.state === "stopped")
    throw new GatewayError(
      "tailscale_not_logged_in",
      "Open Tailscale and sign in, then check again.",
      409,
    );
  if (found.state === "no_https")
    throw new GatewayError(
      "tailscale_failed",
      "Turn on HTTPS certificates for your tailnet, then check again.",
      409,
    );
  const port = freePort(found.serve);
  if (!port || !found.dnsName)
    throw new GatewayError(
      "tailscale_failed",
      "Ports 8443 to 8450 are all taken in Tailscale Serve.",
      409,
    );
  const result = await deps
    .run(found.cli, ["serve", "--bg", `--https=${port}`, proxyTarget(deps.listen)], {
      timeoutMs: SERVE_TIMEOUT_MS,
    })
    .catch(() => null);
  if (!result || result.code !== 0) throw serveError(result?.stdout ?? "", result?.stderr ?? "");
  const after = await locate(deps);
  if (after.state !== "serving" || !after.dnsName) throw serveError("", "");
  return `https://${after.dnsName}:${after.servingPort}`;
}

/** Runs `tailscale serve --https=<port> off` for the entry that proxies to this gateway. */
export async function disableServe(deps: RemoteDeps): Promise<string | null> {
  const found = await locate(deps);
  if (found.state !== "serving" || !found.cli || !found.dnsName) return null;
  const result = await deps
    .run(found.cli, ["serve", `--https=${found.servingPort}`, "off"], {
      timeoutMs: SERVE_TIMEOUT_MS,
    })
    .catch(() => null);
  if (!result || result.code !== 0) throw serveError(result?.stdout ?? "", result?.stderr ?? "");
  return `https://${found.dnsName}:${found.servingPort}`;
}
