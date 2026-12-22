import { HarkError } from "./messages.ts";
import type {
  BasePrompt,
  ErrorCode,
  GatewaySnapshot,
  HubEvent,
  TurnAudioType,
  TurnResult,
} from "./wire.ts";

export {
  HarkError,
  type Audience,
  describeError,
  describeNotice,
  SETUP_NOTICES,
} from "./messages.ts";

export interface ClientOptions {
  baseUrl: string;
  token?: string;
  fetchImpl?: typeof fetch;
}

/**
 * A turn: typed text, or one recorded utterance. The spoken reply is off for text by default.
 *
 * `answers` is the `turnId` of the reply the user is answering: the last reply this client showed
 * or spoke to the user, when this request follows it. A confirm-listed action asked about in that
 * reply ("Delete the Website project?") runs only in the request that answers it; a request
 * without `answers` confirms nothing. An id the gateway does not know is ignored.
 */
export type TurnRequest = (
  | { text: string }
  | { audio: Blob | ArrayBuffer; type: TurnAudioType }
) & { speak?: boolean; answers?: string };

/** How long to wait for a move into or out of a thread: the gateway reads T3 Code first. */
const FOCUS_TIMEOUT_MS = 45_000;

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

  /** One JSON request; errors become `HarkError`s with the gateway's code. */
  request<T>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T> {
    return this.send<T>(
      method,
      path,
      body === undefined ? undefined : { body: JSON.stringify(body), type: "application/json" },
      timeoutMs,
    );
  }

  private async send<T>(
    method: string,
    path: string,
    payload?: { body: string | Blob | ArrayBuffer; type: string },
    timeoutMs?: number,
  ): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          ...(payload ? { "content-type": payload.type } : {}),
          ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
        },
        ...(payload ? { body: payload.body } : {}),
        ...(timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(timeoutMs) }),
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

  basePrompt(): Promise<BasePrompt> {
    return this.request("GET", "/v1/base-prompt");
  }

  saveBasePrompt(base: string, revision: string): Promise<BasePrompt> {
    return this.request("PUT", "/v1/base-prompt", { base, revision });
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

  /** Takes the call into one thread, or back to all of them (`null`). */
  focus(callId: string, threadId: string | null): Promise<void> {
    return this.request(
      "PUT",
      `/v1/calls/${encodeURIComponent(callId)}/focus`,
      { threadId },
      FOCUS_TIMEOUT_MS,
    );
  }

  endCall(callId: string): Promise<void> {
    return this.request("DELETE", `/v1/calls/${encodeURIComponent(callId)}`);
  }

  /** One request answered with T3 Code's tools, no call needed. It can take about 40 seconds. */
  turn(request: TurnRequest): Promise<TurnResult> {
    if ("text" in request)
      return this.request("POST", "/v1/turns", {
        text: request.text,
        ...(request.speak === undefined ? {} : { speak: request.speak }),
        ...(request.answers === undefined ? {} : { answers: request.answers }),
      });
    // A recording is the body, so the options go in the query.
    const query = new URLSearchParams();
    if (request.speak === false) query.set("speak", "0");
    if (request.answers !== undefined) query.set("answers", request.answers);
    const search = query.toString();
    return this.send("POST", search ? `/v1/turns?${search}` : "/v1/turns", {
      body: request.audio,
      type: request.type,
    });
  }

  /** Empties "While you were away". */
  clearInbox(): Promise<void> {
    return this.request("DELETE", "/v1/inbox");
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
