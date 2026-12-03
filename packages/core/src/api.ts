import type { ErrorCode, GatewaySnapshot, HubEvent } from "./wire.ts";

export class HarkError extends Error {
  override readonly name = "HarkError";
  readonly code: ErrorCode;
  readonly status: number;
  constructor(code: ErrorCode, message: string, status = 0) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** What to tell the user for each failure, and what fixes it. */
export function describeError(error: unknown): string {
  if (!(error instanceof HarkError)) return error instanceof Error ? error.message : String(error);
  switch (error.code) {
    case "openai_auth":
      return "OpenAI rejected the API key, or none is set. Run `hark login` on the host, or set OPENAI_API_KEY.";
    case "openai_quota":
      return "OpenAI's rate limit or quota is reached. Try again later or check the API account's billing.";
    case "live_rejected":
      return `OpenAI refused the voice session. ${error.message}`;
    case "t3_unreachable":
      return "T3 Code isn't reachable from the gateway. Check that T3 Code is running on the host.";
    case "t3_auth_expired":
      return "The gateway's T3 Code sign-in expired. Run `hark login` on the host.";
    case "unauthorized":
      return "This device is no longer paired. Pair it again with a code from `hark pair`.";
    case "microphone_denied":
      return "Microphone access is blocked. Allow it for this site in the browser or system settings.";
    case "network":
      return "Can't reach the Hark gateway. Check that `hark serve` is running and this device can reach it.";
    default:
      return error.message;
  }
}

export interface ClientOptions {
  baseUrl: string;
  token?: string;
  fetchImpl?: typeof fetch;
}

/** The gateway's HTTP API. */
export class HarkApi {
  readonly baseUrl: string;
  token: string | undefined;
  private readonly fetchImpl: typeof fetch;

  constructor(options: ClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      throw new HarkError("network", error instanceof Error ? error.message : "Network error");
    }
    if (response.status === 202 || response.status === 204) return undefined as T;
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = undefined;
    }
    if (!response.ok) {
      const error = (parsed as { error?: { code?: ErrorCode; message?: string } } | undefined)
        ?.error;
      throw new HarkError(
        error?.code ?? "internal",
        error?.message ?? `The gateway answered ${response.status}.`,
        response.status,
      );
    }
    return parsed as T;
  }

  async pair(code: string, device: string): Promise<string> {
    const { token } = await this.request<{ token: string }>("POST", "/v1/pair", { code, device });
    this.token = token;
    return token;
  }

  state(): Promise<GatewaySnapshot> {
    return this.request("GET", "/v1/state");
  }

  createCall(sdp: string): Promise<{ callId: string; sdp: string }> {
    return this.request("POST", "/v1/calls", { sdp });
  }

  sendText(callId: string, text: string): Promise<void> {
    return this.request("POST", `/v1/calls/${encodeURIComponent(callId)}/text`, { text });
  }

  endCall(callId: string): Promise<void> {
    return this.request("DELETE", `/v1/calls/${encodeURIComponent(callId)}`);
  }

  /** Follows `GET /v1/events`, reconnecting until the returned function is called. */
  subscribe(
    onEvent: (event: HubEvent) => void,
    onStatus?: (status: "connected" | "reconnecting" | "unauthorized") => void,
  ): () => void {
    return followEvents({
      url: `${this.baseUrl}/v1/events`,
      token: () => this.token,
      onEvent,
      ...(onStatus ? { onStatus } : {}),
    });
  }
}

/** Splits accumulated SSE text into complete events, returning what is left over. */
export function parseSseChunk(buffer: string): {
  events: Array<{ event: string; data: string }>;
  rest: string;
} {
  const events: Array<{ event: string; data: string }> = [];
  const normalized = buffer.replace(/\r\n/g, "\n");
  const frames = normalized.split("\n\n");
  const rest = frames.pop() ?? "";
  for (const frame of frames) {
    let event = "message";
    const data: string[] = [];
    for (const line of frame.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    if (data.length) events.push({ event, data: data.join("\n") });
  }
  return { events, rest };
}

interface FollowOptions {
  url: string;
  token: () => string | undefined;
  onEvent: (event: HubEvent) => void;
  onStatus?: (status: "connected" | "reconnecting" | "unauthorized") => void;
  XMLHttpRequestImpl?: typeof XMLHttpRequest;
}

/**
 * Server-sent events over XMLHttpRequest, which streams in browsers and React Native alike and,
 * unlike EventSource, can send an Authorization header.
 */
const STALE_STREAM_MS = 60_000;

export function followEvents(options: FollowOptions): () => void {
  const XHR = options.XMLHttpRequestImpl ?? globalThis.XMLHttpRequest;
  let stopped = false;
  let xhr: XMLHttpRequest | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let delay = 1_000;

  const connect = () => {
    if (stopped) return;
    const request = new XHR();
    xhr = request;
    lastDataAt = Date.now();
    let seen = 0;
    let buffer = "";
    let connected = false;
    const consume = () => {
      const text = request.responseText ?? "";
      if (text.length <= seen) return;
      lastDataAt = Date.now();
      buffer += text.slice(seen);
      seen = text.length;
      const { events, rest } = parseSseChunk(buffer);
      buffer = rest;
      for (const { data } of events) {
        try {
          options.onEvent(JSON.parse(data) as HubEvent);
        } catch {
          // ignore malformed frames
        }
      }
    };
    const finish = () => {
      if (xhr !== request || stopped) return;
      if (request.status === 401) {
        // Final: the device was unpaired. Nothing reconnects, the watchdog included.
        stopped = true;
        clearInterval(watchdog);
        options.onStatus?.("unauthorized");
        return;
      }
      options.onStatus?.("reconnecting");
      retryTimer = setTimeout(connect, connected ? 250 : delay);
      delay = connected ? 1_000 : Math.min(delay * 2, 15_000);
    };
    request.onreadystatechange = () => {
      if (request.readyState >= 3 && request.status === 200) {
        if (!connected) {
          connected = true;
          delay = 1_000;
          options.onStatus?.("connected");
        }
        consume();
      }
      if (request.readyState === 4) finish();
    };
    request.onprogress = consume;
    request.onerror = () => undefined; // readyState 4 follows
    request.open("GET", options.url);
    const token = options.token();
    if (token) request.setRequestHeader("authorization", `Bearer ${token}`);
    request.setRequestHeader("accept", "text/event-stream");
    request.send();
  };

  // The gateway sends a keepalive every 25 s. A stream silent for a minute is dead even if the
  // request never reported an error (common after a network change), so it is replaced.
  let lastDataAt = Date.now();
  const watchdog = setInterval(() => {
    if (stopped || !xhr || Date.now() - lastDataAt < STALE_STREAM_MS) return;
    const stale = xhr;
    xhr = undefined;
    stale.abort();
    lastDataAt = Date.now();
    options.onStatus?.("reconnecting");
    connect();
  }, 15_000);

  connect();
  return () => {
    stopped = true;
    clearInterval(watchdog);
    if (retryTimer) clearTimeout(retryTimer);
    xhr?.abort();
  };
}

/** Reads `https://host/#pair=CODE` (from a QR code or a pasted link). */
export function parsePairingUrl(input: string): { baseUrl: string; code: string } | null {
  try {
    const url = new URL(input.trim());
    const code = new URLSearchParams(url.hash.slice(1)).get("pair");
    if (!code || (url.protocol !== "https:" && url.protocol !== "http:")) return null;
    return { baseUrl: url.origin, code };
  } catch {
    return null;
  }
}
