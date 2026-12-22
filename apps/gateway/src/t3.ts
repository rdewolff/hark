import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { VERSION } from "./state.ts";

/**
 * T3 Code's `/mcp` endpoint, spoken directly. Protocol 2026-07-28 is sessionless: every request
 * carries its protocol version and client info in `_meta`, so there is no initialize handshake.
 */
export const MCP_PROTOCOL = "2026-07-28";
/** The JSON-RPC error code T3 uses when it ends a stream because access was revoked. */
const ACCESS_REVOKED = -32024;

export class T3AuthError extends Error {
  override readonly name = "T3AuthError";
}
export class T3UnreachableError extends Error {
  override readonly name = "T3UnreachableError";
}
export class T3RpcError extends Error {
  override readonly name = "T3RpcError";
  readonly code: number | undefined;
  constructor(message: string, code?: number) {
    super(message);
    this.code = code;
  }
}

export interface McpTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export interface McpCallResult {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
}

export interface MilestoneEnvelope {
  eventId: string;
  name: string;
  data: Milestone;
  cursor: string;
}

/** The fields Hark reads from T3's milestone payloads (`packages/contracts/src/milestones.ts`). */
export interface Milestone {
  id: string;
  type: string;
  occurredAt: string;
  projectId: string | null;
  threadId: string | null;
  parentThreadId: string | null;
  isSubagentChild: boolean;
  runId?: string;
  outcome?: "completed" | "failed" | "interrupted" | "cancelled" | "updated" | "unknown";
  summary?: string;
  watchEnded?: boolean;
  requestId?: string;
  kind?: "user_input" | "approval";
  resolution?: string;
}

type Fetch = typeof fetch;

export class T3Client {
  private nextId = 0;
  readonly origin: string;
  private readonly token: string;
  private readonly fetchImpl: Fetch;

  constructor(origin: string, token: string, fetchImpl: Fetch = fetch) {
    this.origin = origin;
    this.token = token;
    this.fetchImpl = fetchImpl;
  }

  private headers(method: string, name?: string): Record<string, string> {
    return {
      authorization: `Bearer ${this.token}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-method": method,
      "mcp-protocol-version": MCP_PROTOCOL,
      ...(name ? { "mcp-name": name } : {}),
    };
  }

  private body(
    id: number,
    method: string,
    params: Record<string, unknown>,
    events = false,
  ): string {
    return JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL,
          "io.modelcontextprotocol/clientCapabilities": events
            ? { extensions: { "io.modelcontextprotocol/events": {} } }
            : {},
          "io.modelcontextprotocol/clientInfo": { name: "hark", version: VERSION },
        },
      },
    });
  }

  private async post(
    method: string,
    params: Record<string, unknown>,
    init: { signal?: AbortSignal; name?: string; events?: boolean },
  ): Promise<{ response: Response; id: number }> {
    const id = ++this.nextId;
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.origin}/mcp`, {
        method: "POST",
        headers: this.headers(method, init.name),
        body: this.body(id, method, params, init.events),
        signal: init.signal ?? null,
      });
    } catch (error) {
      if ((error as Error).name === "AbortError" || (error as Error).name === "TimeoutError")
        throw error;
      throw new T3UnreachableError(
        `T3 Code is not reachable at ${this.origin}: ${(error as Error).message}`,
      );
    }
    if (response.status === 401 || response.status === 403) {
      throw new T3AuthError(
        response.status === 401
          ? "T3 Code rejected the sign-in. Run `hark login`."
          : `T3 Code refused the request (403): ${await response.text().catch(() => "")}`.trim(),
      );
    }
    if (!response.ok) {
      throw new T3RpcError(
        `T3 Code answered ${response.status}: ${(await response.text().catch(() => "")).slice(0, 300)}`,
      );
    }
    return { response, id };
  }

  /** One JSON-RPC request. The answer comes as JSON, or as SSE whose final message carries it. */
  async rpc<T>(
    method: string,
    params: Record<string, unknown> = {},
    options: { timeoutMs?: number; name?: string } = {},
  ): Promise<T> {
    const signal = AbortSignal.timeout(options.timeoutMs ?? 30_000);
    const { response, id } = await this.post(method, params, {
      signal,
      ...(options.name ? { name: options.name } : {}),
    });
    const text = await response.text();
    const message = (response.headers.get("content-type") ?? "").includes("text/event-stream")
      ? parseSse(text)
          .map((data) => JSON.parse(data) as JsonRpcMessage)
          .find((m) => m.id === id)
      : (JSON.parse(text) as JsonRpcMessage);
    if (!message) throw new T3RpcError(`T3 Code sent no answer to ${method}`);
    if (message.error)
      throw new T3RpcError(message.error.message ?? `${method} failed`, message.error.code);
    return message.result as T;
  }

  async listTools(): Promise<McpTool[]> {
    const tools: McpTool[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.rpc<{ tools: McpTool[]; nextCursor?: string }>(
        "tools/list",
        cursor ? { cursor } : {},
      );
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    return tools;
  }

  callTool(
    name: string,
    args: Record<string, unknown>,
    timeoutMs = 30_000,
  ): Promise<McpCallResult> {
    return this.rpc<McpCallResult>("tools/call", { name, arguments: args }, { timeoutMs, name });
  }

  /** Calls a tool and returns its structured result, failing on a tool error. */
  async read<T>(name: string, args: Record<string, unknown>): Promise<T> {
    const result = await this.callTool(name, args);
    if (result.isError) throw new T3RpcError(`${name}: ${resultText(result)}`);
    return (result.structuredContent ?? JSON.parse(resultText(result) || "null")) as T;
  }

  /**
   * Follows one milestone type with `events/stream` until the stream ends or `signal` aborts.
   * Resolves when the server closes the stream; rejects on transport or auth failure.
   */
  async streamEvents(
    name: string,
    options: {
      cursor: string | null;
      heartbeatMs?: number;
      signal: AbortSignal;
      onActive?: (info: { cursor: string; truncated: boolean }) => void;
      onEvent: (event: MilestoneEnvelope) => void | Promise<void>;
    },
  ): Promise<void> {
    const params = {
      name,
      cursor: options.cursor,
      heartbeatMs: options.heartbeatMs ?? 15_000,
      arguments: {},
    };
    const { response } = await this.post("events/stream", params, {
      signal: options.signal,
      name,
      events: true,
    });
    if (!response.body) throw new T3RpcError("events/stream returned no body");
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      // Frames end with a blank line, in LF or CRLF form; the raw buffer is matched so a CRLF split
      // across two chunks is never mistaken for a frame end.
      let boundary: RegExpExecArray | null;
      while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
        const frame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        for (const data of parseSse(`${frame}\n\n`)) {
          const message = JSON.parse(data) as JsonRpcMessage;
          if (message.error)
            throw new T3RpcError(
              message.error.message ?? "events/stream failed",
              message.error.code,
            );
          const p = (message.params ?? {}) as Record<string, unknown>;
          switch (message.method) {
            case "notifications/events/active":
              options.onActive?.({
                cursor: String(p.cursor ?? ""),
                truncated: p.truncated === true,
              });
              break;
            case "notifications/events/event":
              await options.onEvent({
                eventId: String(p.eventId),
                name: String(p.name),
                data: p.data as Milestone,
                cursor: String(p.cursor ?? ""),
              });
              break;
            case "notifications/events/terminated": {
              // T3 ends a stream with -32024 when the client's access is revoked; anything else
              // (a restart, a server-side end) is retried like any dropped stream.
              const error = p.error as { message?: string; code?: number } | undefined;
              const message = error?.message ?? "T3 Code ended the event stream";
              if (error?.code === ACCESS_REVOKED) throw new T3AuthError(message);
              throw new T3RpcError(message, error?.code);
            }
            default:
              break; // heartbeats and the request's own response
          }
        }
      }
    }
  }
}

interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string };
}

/** Data payloads of complete SSE frames. Comment lines (`: keepalive`) are skipped. */
export function parseSse(text: string): string[] {
  const out: string[] = [];
  for (const frame of text.split(/\r?\n\r?\n/)) {
    const lines = frame.split(/\r?\n/).filter((line) => line.startsWith("data:"));
    if (lines.length) out.push(lines.map((line) => line.slice(5).replace(/^ /, "")).join("\n"));
  }
  return out;
}

export function resultText(result: McpCallResult): string {
  return (result.content ?? [])
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

// ---------------------------------------------------------------------------
// Sign-in: MCP OAuth with PKCE (authorization_code only; T3 issues no refresh token).

export const ACCESS_LEVELS = [
  "read-only",
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
] as const;
export type AccessLevel = (typeof ACCESS_LEVELS)[number];

export interface T3Grant {
  origin: string;
  accessToken: string;
  expiresAt: string;
  clientId: string;
  access: string | null;
}

interface Discovery {
  resource: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string;
  issuer: string;
}

async function getJson(fetchImpl: Fetch, url: string): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
  } catch (error) {
    throw new T3UnreachableError(`T3 Code is not reachable at ${url}: ${(error as Error).message}`);
  }
  if (!response.ok) throw new T3RpcError(`${url} answered ${response.status}`);
  return (await response.json()) as Record<string, unknown>;
}

export async function discover(origin: string, fetchImpl: Fetch = fetch): Promise<Discovery> {
  const resource = await getJson(fetchImpl, `${origin}/.well-known/oauth-protected-resource/mcp`);
  const issuer = (resource.authorization_servers as string[] | undefined)?.[0] ?? origin;
  const server = await getJson(fetchImpl, `${issuer}/.well-known/oauth-authorization-server`);
  return {
    resource: String(resource.resource),
    issuer,
    authorizationEndpoint: String(server.authorization_endpoint),
    tokenEndpoint: String(server.token_endpoint),
    registrationEndpoint: String(server.registration_endpoint),
  };
}

const base64url = (bytes: Buffer) => bytes.toString("base64url");

/**
 * Ends a token at T3 Code (`POST <issuer>/oauth/mcp/revoke`), so its Sharing & access list does
 * not fill with dead entries. Any failure is ignored: the token expires by itself anyway.
 */
export async function revokeToken(
  origin: string,
  token: string,
  fetchImpl: Fetch = fetch,
): Promise<void> {
  try {
    let issuer = origin;
    try {
      issuer = (await discover(origin, fetchImpl)).issuer;
    } catch {
      // the origin is the issuer on every T3 Code so far
    }
    await fetchImpl(`${issuer}/oauth/mcp/revoke`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }),
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    // ignored
  }
}

export interface LoginOptions {
  origin: string;
  /** Approve with a pairing code from `t3 auth pairing create` instead of the browser. */
  pairingCode?: string;
  access?: AccessLevel;
  /** Shows the approval URL; returns once the browser has been told to open it. */
  openUrl?: (url: string) => void | Promise<void>;
  fetchImpl?: Fetch;
  timeoutMs?: number;
}

export async function login(options: LoginOptions): Promise<T3Grant> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const found = await discover(options.origin, fetchImpl);

  // The redirect is a loopback listener that waits for the approval page to send the browser back.
  const callback = await listenForCallback(options.timeoutMs ?? 10 * 60_000);
  try {
    const redirectUri = `http://127.0.0.1:${callback.port}/callback`;
    const registered = await fetchImpl(found.registrationEndpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Hark (voice for T3 Code)",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    if (!registered.ok)
      throw new T3RpcError(
        `Registration failed (${registered.status}): ${await registered.text()}`,
      );
    const clientId = String(((await registered.json()) as { client_id: string }).client_id);

    const verifier = base64url(randomBytes(32));
    const state = base64url(randomBytes(16));
    const authorization = {
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: base64url(createHash("sha256").update(verifier).digest()),
      code_challenge_method: "S256",
      state,
      resource: found.resource,
    };

    let redirect: URL;
    if (options.pairingCode) {
      // The same decision the approval page posts when someone enters a pairing code.
      const decision = await fetchImpl(`${found.issuer}/oauth/mcp/decision`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          authorization,
          decision: {
            _tag: "pairing-code",
            access: options.access ?? "auto",
            code: options.pairingCode,
          },
        }),
      });
      const body = (await decision.json().catch(() => ({}))) as {
        redirectTo?: string;
        message?: string;
      };
      if (!decision.ok || !body.redirectTo) {
        throw new T3AuthError(
          `T3 Code did not approve the sign-in: ${body.message ?? decision.status}`,
        );
      }
      redirect = new URL(body.redirectTo);
    } else {
      const url = new URL(found.authorizationEndpoint);
      for (const [key, value] of Object.entries(authorization)) url.searchParams.set(key, value);
      await options.openUrl?.(url.toString());
      redirect = await callback.result;
    }

    const error = redirect.searchParams.get("error");
    if (error) {
      throw new T3AuthError(
        error === "access_denied"
          ? "The sign-in was denied in T3 Code."
          : `Sign-in failed: ${redirect.searchParams.get("error_description") ?? error}`,
      );
    }
    if (redirect.searchParams.get("state") !== state)
      throw new T3AuthError("Sign-in failed: the state did not match.");
    const code = redirect.searchParams.get("code");
    if (!code) throw new T3AuthError("Sign-in failed: no authorization code came back.");

    const token = await fetchImpl(found.tokenEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
        resource: found.resource,
      }),
    });
    const tokenBody = (await token.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
      error_description?: string;
    };
    if (!token.ok || !tokenBody.access_token) {
      throw new T3AuthError(
        `Token exchange failed: ${tokenBody.error_description ?? token.status}`,
      );
    }
    return {
      origin: options.origin,
      accessToken: tokenBody.access_token,
      expiresAt: new Date(Date.now() + (tokenBody.expires_in ?? 30 * 86_400) * 1000).toISOString(),
      clientId,
      access: options.pairingCode ? (options.access ?? "auto") : null,
    };
  } finally {
    callback.close();
  }
}

function listenForCallback(
  timeoutMs: number,
): Promise<{ port: number; result: Promise<URL>; close: () => void }> {
  return new Promise((resolveListen, rejectListen) => {
    let settle: (url: URL) => void = () => {};
    let fail: (error: Error) => void = () => {};
    const result = new Promise<URL>((resolve, reject) => {
      settle = resolve;
      fail = reject;
    });
    result.catch(() => {});
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/callback") {
        response.writeHead(404).end();
        return;
      }
      const ok = !url.searchParams.get("error");
      response.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      });
      response.end(
        `<!doctype html><meta charset="utf-8"><title>Hark</title><body style="font:15px -apple-system,system-ui,sans-serif;padding:48px;color:#18181b">` +
          `<p>${ok ? "Hark is signed in to T3 Code. You can close this tab." : "The sign-in did not complete. Check the terminal."}</p>`,
      );
      settle(url);
    });
    const timer = setTimeout(
      () => fail(new T3AuthError("Timed out waiting for the approval in T3 Code.")),
      timeoutMs,
    );
    timer.unref();
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      resolveListen({
        port: (server.address() as AddressInfo).port,
        result,
        close: () => {
          clearTimeout(timer);
          server.close();
        },
      });
    });
  });
}
