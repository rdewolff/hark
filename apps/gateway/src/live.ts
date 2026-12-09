import { createHash } from "node:crypto";
import WebSocket from "ws";

/**
 * OpenAI GPT-Live, as documented at developers.openai.com/api/docs/guides/live:
 * `POST /v1/live/sessions` creates a WebRTC session from the client's SDP offer, and
 * `wss://…/v1/live/sessions/{id}/attach` is the server's own control connection (the sideband).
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

export interface SidebandHandlers {
  onEvent: (event: LiveEvent) => void;
  onClose: (code: number, reason: string) => void;
}

/** The server's connection to a running session. Audio stays on the client's WebRTC connection. */
export class Sideband {
  private readonly socket: WebSocket;
  private readonly heartbeat: ReturnType<typeof setInterval>;

  /**
   * A half-open TCP connection never reports `close`, so the socket is pinged; one that misses a
   * pong is terminated, which reports `close` and lets the call reattach.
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

  static connect(
    endpoint: LiveEndpoint,
    sessionId: string,
    handlers: SidebandHandlers,
    timeoutMs = 15_000,
    pingMs = 20_000,
  ): Promise<Sideband> {
    const url = `${endpoint.baseUrl.replace(/^http/, "ws")}/live/sessions/${encodeURIComponent(sessionId)}/attach`;
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url, {
        headers: { authorization: `Bearer ${endpoint.apiKey}` },
      });
      let opened = false;
      const timer = setTimeout(() => {
        socket.terminate();
        reject(new LiveError("The OpenAI control connection timed out.", "live_rejected"));
      }, timeoutMs);
      socket.on("open", () => {
        opened = true;
        clearTimeout(timer);
        resolve(new Sideband(socket, pingMs));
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
        const code: LiveErrorCode = response.statusCode === 401 ? "openai_auth" : "live_rejected";
        reject(
          new LiveError(
            `OpenAI refused the control connection (${response.statusCode}).`,
            code,
            response.statusCode,
          ),
        );
        socket.terminate();
      });
      socket.on("error", (error) => {
        if (!opened) {
          clearTimeout(timer);
          reject(
            new LiveError(`OpenAI control connection failed: ${error.message}`, "live_rejected"),
          );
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
