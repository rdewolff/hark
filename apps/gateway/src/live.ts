import { createHash } from "node:crypto";
import WebSocket from "ws";

/**
 * OpenAI GPT-Live, as documented at developers.openai.com/api/docs/guides/live:
 * `POST /v1/live/sessions` creates a WebRTC session from the client's SDP offer, and
 * `wss://…/v1/live/sessions/{id}/attach` is the server's own control connection (the sideband).
 * A relay call has no WebRTC: `wss://…/v1/live/sessions` (guides/voice-websockets) starts the
 * session and carries its audio and events both ways.
 */

export type LiveErrorCode = "openai_auth" | "openai_quota" | "live_rejected";

export class LiveError extends Error {
  override readonly name = "LiveError";
  readonly code: LiveErrorCode;
  readonly status: number | undefined;
  constructor(message: string, code: LiveErrorCode, status?: number) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export interface LiveEndpoint {
  apiKey: string;
  /** `https://api.openai.com/v1` unless pointed at a proxy or a test server. */
  baseUrl: string;
}

export type LiveEvent = { type: string; event_id?: string } & Record<string, unknown>;

export function safetyIdentifier(deviceId: string): string {
  return createHash("sha256").update(`hark:${deviceId}`).digest("hex").slice(0, 64);
}

export async function createSession(
  endpoint: LiveEndpoint,
  session: Record<string, unknown>,
  sdp: string,
  options: { safetyId?: string; fetchImpl?: typeof fetch } = {},
): Promise<{ sessionId: string; sdp: string }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(`${endpoint.baseUrl}/live/sessions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${endpoint.apiKey}`,
        "content-type": "application/json",
        ...(options.safetyId ? { "openai-safety-identifier": options.safetyId } : {}),
      },
      body: JSON.stringify({ session, transport: { type: "webrtc", sdp } }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    throw new LiveError(`Could not reach OpenAI: ${(error as Error).message}`, "live_rejected");
  }
  if (!response.ok) {
    const detail = await errorDetail(response);
    if (response.status === 401)
      throw new LiveError(`OpenAI rejected the API key. ${detail}`.trim(), "openai_auth", 401);
    if (response.status === 429)
      throw new LiveError(
        `OpenAI rate limit or quota reached. ${detail}`.trim(),
        "openai_quota",
        429,
      );
    throw new LiveError(
      `OpenAI refused the voice session (${response.status}). ${detail}`.trim(),
      "live_rejected",
      response.status,
    );
  }
  const body = (await response.json()) as {
    session?: { id?: string };
    transport?: { sdp?: string };
  };
  if (!body.session?.id || !body.transport?.sdp) {
    throw new LiveError(
      "OpenAI's answer had no session id or SDP answer.",
      "live_rejected",
      response.status,
    );
  }
  return { sessionId: body.session.id, sdp: body.transport.sdp };
}

/** OpenAI's error message from a failed response, or the start of its body. */
export async function errorDetail(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  try {
    const parsed = JSON.parse(text) as { error?: { message?: string } };
    return (parsed.error?.message ?? text).slice(0, 300);
  } catch {
    return text.slice(0, 300);
  }
}

export interface SocketHandlers {
  onEvent: (event: LiveEvent) => void;
  onClose: (code: number, reason: string) => void;
}

const wsBase = (endpoint: LiveEndpoint) => endpoint.baseUrl.replace(/^http/, "ws");

/**
 * A WebSocket to a Live session: the sideband of a WebRTC call, where the audio stays on the
 * client's connection, or the primary socket of a relay call, which carries the audio too.
 */
export class LiveSocket {
  private readonly socket: WebSocket;
  private readonly heartbeat: ReturnType<typeof setInterval>;

  /**
   * A half-open TCP connection never reports `close`, so the socket is pinged; one that misses a
   * pong is terminated, which reports `close` and lets the call react.
   */
  private constructor(socket: WebSocket, pingMs: number) {
    this.socket = socket;
    let alive = true;
    socket.on("pong", () => (alive = true));
    this.heartbeat = setInterval(() => {
      if (!alive) {
        socket.terminate();
        return;
      }
      alive = false;
      socket.ping();
    }, pingMs);
    this.heartbeat.unref();
    socket.on("close", () => clearInterval(this.heartbeat));
  }

  /** Attaches the sideband to a session a WebRTC client holds. */
  static attach(
    endpoint: LiveEndpoint,
    sessionId: string,
    handlers: SocketHandlers,
    timeoutMs = 15_000,
    pingMs = 20_000,
  ): Promise<LiveSocket> {
    return LiveSocket.open(
      `${wsBase(endpoint)}/live/sessions/${encodeURIComponent(sessionId)}/attach`,
      { authorization: `Bearer ${endpoint.apiKey}` },
      handlers,
      { timeoutMs, pingMs, what: "control connection" },
    );
  }

  /**
   * Starts a session on its primary socket: `session.start` first, then nothing until
   * `session.started`, which resolves with the session's id. Every event, those two included, also
   * reaches `handlers`; a socket that closes before the session started rejects instead.
   */
  static async start(
    endpoint: LiveEndpoint,
    session: Record<string, unknown>,
    handlers: SocketHandlers,
    options: { safetyId?: string; timeoutMs?: number; pingMs?: number } = {},
  ): Promise<{ socket: LiveSocket; sessionId: string }> {
    const timeoutMs = options.timeoutMs ?? 20_000;
    let sessionId: string | undefined;
    let settle!: { resolve: (id: string) => void; reject: (error: LiveError) => void };
    const started = new Promise<string>((resolve, reject) => (settle = { resolve, reject }));
    const socket = await LiveSocket.open(
      `${wsBase(endpoint)}/live/sessions`,
      {
        authorization: `Bearer ${endpoint.apiKey}`,
        ...(options.safetyId ? { "openai-safety-identifier": options.safetyId } : {}),
      },
      {
        onEvent: (event) => {
          if (!sessionId && event.type === "session.started") {
            const id = (event.session as { id?: unknown } | undefined)?.id;
            if (typeof id === "string" && id) {
              sessionId = id;
              settle.resolve(id);
            } else
              settle.reject(new LiveError("OpenAI started a session with no id.", "live_rejected"));
          } else if (!sessionId && event.type === "error") settle.reject(startError(event));
          handlers.onEvent(event);
        },
        onClose: (code, reason) => {
          if (sessionId) handlers.onClose(code, reason);
          else
            settle.reject(
              new LiveError(
                `OpenAI closed the voice session before it started (${code} ${reason}).`.trim(),
                "live_rejected",
              ),
            );
        },
      },
      { timeoutMs, pingMs: options.pingMs ?? 20_000, what: "voice session" },
    );
    socket.send({ type: "session.start", event_id: "hark_start", session });
    const timer = setTimeout(
      () =>
        settle.reject(
          new LiveError("OpenAI did not start the voice session in time.", "live_rejected"),
        ),
      timeoutMs,
    );
    try {
      return { socket, sessionId: await started };
    } catch (error) {
      socket.socket.terminate();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private static open(
    url: string,
    headers: Record<string, string>,
    handlers: SocketHandlers,
    options: { timeoutMs: number; pingMs: number; what: string },
  ): Promise<LiveSocket> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url, { headers });
      let opened = false;
      const timer = setTimeout(() => {
        socket.terminate();
        reject(new LiveError(`The OpenAI ${options.what} timed out.`, "live_rejected"));
      }, options.timeoutMs);
      socket.on("open", () => {
        opened = true;
        clearTimeout(timer);
        resolve(new LiveSocket(socket, options.pingMs));
      });
      socket.on("message", (data, isBinary) => {
        if (isBinary) return;
        let event: LiveEvent;
        try {
          event = JSON.parse(data.toString()) as LiveEvent;
        } catch {
          return;
        }
        if (typeof event.type === "string") handlers.onEvent(event);
      });
      socket.on("unexpected-response", (_request, response) => {
        clearTimeout(timer);
        const status = response.statusCode;
        const code: LiveErrorCode =
          status === 401 ? "openai_auth" : status === 429 ? "openai_quota" : "live_rejected";
        reject(new LiveError(`OpenAI refused the ${options.what} (${status}).`, code, status));
        socket.terminate();
      });
      socket.on("error", (error) => {
        if (!opened) {
          clearTimeout(timer);
          reject(new LiveError(`OpenAI ${options.what} failed: ${error.message}`, "live_rejected"));
        }
      });
      socket.on("close", (code, reason) => {
        if (opened) handlers.onClose(code, reason.toString());
      });
    });
  }

  get open(): boolean {
    return this.socket.readyState === WebSocket.OPEN;
  }

  send(event: Record<string, unknown>): boolean {
    if (!this.open) return false;
    this.socket.send(JSON.stringify(event));
    return true;
  }

  close(): void {
    if (
      this.socket.readyState === WebSocket.OPEN ||
      this.socket.readyState === WebSocket.CONNECTING
    ) {
      this.socket.close(1000, "done");
    }
  }
}

/** The error OpenAI answers `session.start` with, as a call failure clients know. */
function startError(event: LiveEvent): LiveError {
  const error = (event.error ?? {}) as { code?: unknown; type?: unknown; message?: unknown };
  const kind = `${String(error.code ?? "")} ${String(error.type ?? "")}`;
  const code: LiveErrorCode = /quota|rate_limit/.test(kind)
    ? "openai_quota"
    : /api_key|authentication|unauthorized/.test(kind)
      ? "openai_auth"
      : "live_rejected";
  const message = typeof error.message === "string" ? error.message : kind.trim() || "no reason";
  return new LiveError(`OpenAI refused the voice session: ${message}`, code);
}
