import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { TURN_AUDIO_MAX_BYTES, TURN_AUDIO_TYPES, TURN_TEXT_MAX_CHARS } from "@hark/core/wire";
import { serveStatic } from "@hono/node-server/serve-static";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";

import { authenticate, RateLimit, redeemPairingCode } from "./devices.ts";
import { type AdminDeps, adminRoutes } from "./admin.ts";
import { type Gateway, GatewayError, LOCAL_DEVICE, type TurnRequest } from "./gateway.ts";
import type { HubEvent } from "./hub.ts";
import { log } from "./log.ts";
import { RELAY_AUDIO, RELAY_CHUNK } from "./relay.ts";
import { type Device, VERSION } from "./state.ts";

export interface AppOptions {
  /** The admin routes' collaborators; without them `/v1/admin/*` answers 404 to everyone. */
  admin?: AdminDeps;
  /** Directory of the built web app; omitted in tests. */
  webRoot?: string;
  /** Ends each event stream after this long so clients reconnect with a fresh buffer. */
  streamMaxMs?: number;
  heartbeatMs?: number;
}

/**
 * `trusted` is set in exactly one place: the desktop app's scheme handler, which passes it as the
 * second argument of `app.fetch`. Over TCP the Node server passes `{ incoming, outgoing }` there,
 * so nothing a client sends can set it.
 */
export type Env = { Variables: { device: Device }; Bindings: { trusted?: true } };

export const isTrusted = (c: Context<Env>): boolean => c.env?.trusted === true;

const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "permissions-policy": "microphone=(self), camera=()",
};

const PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "media-src 'self' blob: mediastream:",
  "manifest-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

function errorBody(code: string, message: string) {
  return { error: { code, message } };
}

/** Requests from a browser must come from the page the gateway serves. */
function sameOrigin(c: Context<Env>): boolean {
  if (isTrusted(c)) return true;
  const origin = c.req.header("origin");
  if (!origin) return true;
  try {
    const host = c.req.header("x-forwarded-host") ?? c.req.header("host");
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

export function createApp(gateway: Gateway, options: AppOptions = {}): Hono<Env> {
  const app = new Hono<Env>();
  // Only wrong codes count, so a pairing that works is never blocked by earlier traffic. Codes are
  // 40 bits and live 5 minutes: 20 guesses a minute cannot find one.
  const pairFailures = new RateLimit(20, 60_000);

  app.use("*", async (c, next) => {
    await next();
    for (const [key, value] of Object.entries(SECURITY_HEADERS)) c.header(key, value);
  });

  app.onError((error, c) => {
    if (error instanceof GatewayError)
      return c.json(errorBody(error.code, error.message), error.status);
    log.error(`${c.req.method} ${c.req.path}: ${(error as Error).stack ?? error}`);
    return c.json(errorBody("internal", "Something went wrong in the gateway."), 500);
  });

  app.use("/v1/*", async (c, next) => {
    if (!sameOrigin(c))
      return c.json(errorBody("forbidden", "Cross-origin requests are not allowed."), 403);
    c.header("cache-control", "no-store");
    await next();
  });
  // Everything but a turn's recording is small. The turn route sets its own limit, after
  // authentication, so only a paired device can make the gateway read 2 MB.
  const smallBody = bodyLimit({
    maxSize: 64 * 1024,
    onError: (c) => c.json(errorBody("bad_request", "Request too large."), 413),
  });
  app.use("/v1/*", (c, next) =>
    c.req.method === "POST" && c.req.path === "/v1/turns" ? next() : smallBody(c, next),
  );

  app.get("/v1/health", (c) =>
    c.json({ ok: true, version: VERSION, host: gateway.host, instance: gateway.instance }),
  );

  app.post("/v1/pair", async (c) => {
    if (pairFailures.blocked())
      return c.json(errorBody("rate_limited", "Too many wrong codes. Wait a minute."), 429);
    const body = (await c.req.json().catch(() => ({}))) as { code?: unknown; device?: unknown };
    if (typeof body.code !== "string")
      return c.json(errorBody("bad_request", "A pairing code is required."), 400);
    const device = typeof body.device === "string" ? body.device : "Device";
    const paired = redeemPairingCode(gateway.credentials, body.code, device);
    if (!paired) pairFailures.record();
    if (!paired)
      return c.json(
        errorBody("invalid_code", "That code is wrong or expired. Run `hark pair` for a new one."),
        401,
      );
    log.info(`paired device ${paired.device.id} (${paired.device.name})`);
    return c.json({ token: paired.token, deviceId: paired.device.id });
  });

  // Admin routes exist only for the app's own window: everyone else, a paired device included,
  // sees no such route.
  app.use("/v1/admin/*", async (c, next) => {
    if (!isTrusted(c) || !options.admin)
      return c.json(errorBody("not_found", "No such route."), 404);
    c.set("device", LOCAL_DEVICE);
    return next();
  });
  if (options.admin) app.route("/v1/admin", adminRoutes(options.admin));

  app.use("/v1/*", async (c, next) => {
    if (c.req.path === "/v1/pair" || c.req.path === "/v1/health") return next();
    if (isTrusted(c)) {
      c.set("device", LOCAL_DEVICE);
      return next();
    }
    const header = c.req.header("authorization") ?? "";
    const token = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : undefined;
    const device = authenticate(gateway.credentials, token);
    if (!device)
      return c.json(errorBody("unauthorized", "This device is not paired. Pair it again."), 401);
    c.set("device", device);
    return next();
  });

  app.get("/v1/base-prompt", (c) => c.json(gateway.basePrompt()));
  app.put("/v1/base-prompt", async (c) =>
    c.json(gateway.saveBasePrompt(await c.req.json().catch(() => null))),
  );

  app.get("/v1/state", (c) => c.json(gateway.snapshot()));

  app.post("/v1/calls", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      sdp?: unknown;
      transport?: unknown;
      audio?: unknown;
    };
    if (body.transport === "relay") {
      const audio = body.audio as { format?: unknown; rate?: unknown } | undefined;
      if (
        audio !== undefined &&
        (audio?.format !== RELAY_AUDIO.format || audio?.rate !== RELAY_AUDIO.rate)
      )
        return c.json(
          errorBody(
            "bad_request",
            'A relay call\'s audio is { "format": "pcm16", "rate": 16000 }.',
          ),
          400,
        );
      return c.json(await gateway.startRelayCall(c.get("device").id), 201);
    }
    if (typeof body.sdp !== "string")
      return c.json(errorBody("bad_request", "An SDP offer is required."), 400);
    const call = await gateway.startCall(body.sdp, c.get("device").id);
    return c.json(call, 201);
  });

  // HEAD reaches a GET route too: it would take the stream from the client that reads it.
  app.all("/v1/calls/:id/stream", (c, next) => {
    if (c.req.method === "GET") return next();
    c.header("allow", "GET");
    return c.json(errorBody("bad_request", "A relay stream is read with GET."), 405);
  });

  // A relay call's frames: one long response, until the call is over.
  app.get("/v1/calls/:id/stream", (c) => {
    const frames = gateway.relayStream(c.req.param("id"));
    const token = (c.req.header("authorization") ?? "").slice(7).trim();
    const trusted = isTrusted(c);
    let checkedAt = Date.now();
    // As on the event stream, a device revoked while connected loses the stream: checked at most
    // once a second, and a keepalive comes at least every 5.
    const guarded = frames.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          if (!trusted && Date.now() - checkedAt > 1_000) {
            checkedAt = Date.now();
            if (!authenticate(gateway.credentials, token)) {
              controller.terminate();
              return;
            }
          }
          controller.enqueue(chunk);
        },
      }),
    );
    return c.body(guarded, 200, { "content-type": "application/octet-stream" });
  });

  app.post("/v1/calls/:id/audio", async (c) => {
    const seq = c.req.header("x-hark-seq") ?? "";
    if (!/^\d{1,15}$/.test(seq))
      return c.json(
        errorBody("bad_request", "x-hark-seq numbers the chunks: 0 for the first, then +1."),
        400,
      );
    const chunk = new Uint8Array(await c.req.arrayBuffer());
    if (
      chunk.length % 2 ||
      chunk.length < RELAY_CHUNK.minBytes ||
      chunk.length > RELAY_CHUNK.maxBytes
    )
      return c.json(
        errorBody(
          "bad_request",
          "A chunk is 20 ms to 1 s of 16-bit PCM at 16 kHz: 640 to 32,000 bytes, an even number.",
        ),
        400,
      );
    gateway.relayAudio(c.req.param("id"), Number(seq), chunk);
    return c.body(null, 204);
  });

  app.post("/v1/calls/:id/mute", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { muted?: unknown };
    if (typeof body.muted !== "boolean")
      return c.json(
        errorBody("bad_request", "{ muted: true } or { muted: false } is required."),
        400,
      );
    gateway.muteRelay(c.req.param("id"), body.muted);
    return c.body(null, 204);
  });

  app.post("/v1/calls/:id/text", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { text?: unknown };
    if (typeof body.text !== "string")
      return c.json(errorBody("bad_request", "Text is required."), 400);
    gateway.sendText(c.req.param("id"), body.text);
    return c.body(null, 202);
  });

  app.put("/v1/calls/:id/focus", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { threadId?: unknown };
    const threadId = body.threadId;
    if (threadId !== null && (typeof threadId !== "string" || !threadId))
      return c.json(errorBody("bad_request", "{ threadId } is required; null leaves it."), 400);
    await gateway.focusCall(c.req.param("id"), threadId);
    return c.body(null, 204);
  });

  app.delete("/v1/calls/:id", (c) => {
    // Accepted at once; `call` events report when the close is confirmed.
    void gateway.endCall(c.req.param("id")).catch(() => {});
    return c.body(null, 202);
  });

  app.post(
    "/v1/turns",
    bodyLimit({
      maxSize: TURN_AUDIO_MAX_BYTES,
      onError: (c) => c.json(errorBody("bad_request", "The request is larger than 2 MB."), 413),
    }),
    async (c) => {
      const type = (c.req.header("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      let request: TurnRequest;
      // The reply this request answers, if the client names one; anything else answers nothing.
      let answers = c.req.query("answers");
      if (type === "application/json") {
        const body = (await c.req.json().catch(() => ({}))) as {
          text?: unknown;
          speak?: unknown;
          answers?: unknown;
        };
        answers = typeof body.answers === "string" ? body.answers : undefined;
        if (typeof body.text !== "string")
          return c.json(errorBody("bad_request", "Text or a recording is required."), 400);
        const text = body.text.trim();
        if (!text) return c.json(errorBody("bad_request", "Text is empty."), 400);
        if (text.length > TURN_TEXT_MAX_CHARS)
          return c.json(
            errorBody("bad_request", `Text is longer than ${TURN_TEXT_MAX_CHARS} characters.`),
            400,
          );
        request = { text, speak: body.speak === true, ...(answers ? { answers } : {}) };
      } else if ((TURN_AUDIO_TYPES as readonly string[]).includes(type)) {
        const bytes = new Uint8Array(await c.req.arrayBuffer());
        if (!bytes.length) return c.json(errorBody("bad_request", "The recording is empty."), 400);
        request = {
          audio: { bytes, contentType: type },
          speak: c.req.query("speak") !== "0",
          ...(answers ? { answers } : {}),
        };
      } else {
        return c.json(
          errorBody(
            "bad_request",
            type
              ? `${type} is not a supported recording. Send JSON text, or ${TURN_AUDIO_TYPES.join(", ")}.`
              : "Text or a recording is required.",
          ),
          400,
        );
      }
      return c.json(await gateway.turn(request, c.get("device").id, c.req.raw.signal));
    },
  );

  app.delete("/v1/inbox", (c) => {
    gateway.clearInbox();
    return c.body(null, 204);
  });

  app.get("/v1/events", (c) =>
    streamSSE(c, async (stream) => {
      const token = (c.req.header("authorization") ?? "").slice(7).trim();
      const trusted = isTrusted(c);
      const queue: HubEvent[] = [];
      let wake: (() => void) | undefined;
      const unsubscribe = gateway.hub.subscribe((event) => {
        queue.push(event);
        wake?.();
      });
      const snapshot = gateway.snapshot();
      queue.unshift(
        { type: "threads", threads: snapshot.threads },
        { type: "inbox", inbox: snapshot.inbox },
        snapshot.call
          ? { type: "call", callId: snapshot.call.callId, state: snapshot.call.state as never }
          : { type: "call", callId: null, state: "closed" },
        { type: "focus", focus: snapshot.focus ?? null },
      );
      const endAt = Date.now() + (options.streamMaxMs ?? 10 * 60_000);
      let aborted = false;
      stream.onAbort(() => {
        aborted = true;
        wake?.();
      });
      try {
        while (!aborted && Date.now() < endAt) {
          // A device revoked while connected loses its stream at the next event or heartbeat.
          if (!trusted && !authenticate(gateway.credentials, token)) break;
          while (queue.length) {
            const event = queue.shift()!;
            await stream.writeSSE({ event: event.type, data: JSON.stringify(event) });
          }
          let timer: ReturnType<typeof setTimeout> | undefined;
          await new Promise<void>((resolve) => {
            wake = resolve;
            timer = setTimeout(resolve, options.heartbeatMs ?? 25_000);
          });
          clearTimeout(timer);
          wake = undefined;
          if (!queue.length && !aborted) await stream.write(": keepalive\n\n");
        }
      } finally {
        unsubscribe();
      }
    }),
  );

  app.all("/v1/*", (c) => c.json(errorBody("not_found", "No such route."), 404));

  mountWeb(app, options.webRoot);
  return app;
}

/** Serves the built web app with its CSP and SPA fallback; without one, a plain status line. */
export function mountWeb<E extends Env>(app: Hono<E>, webRoot: string | undefined): void {
  if (webRoot && existsSync(join(webRoot, "index.html"))) {
    const index = readFileSync(join(webRoot, "index.html"), "utf8");
    app.use(
      "/assets/*",
      async (c, next) => {
        await next();
        if (c.res.status === 200) c.header("cache-control", "public, max-age=31536000, immutable");
      },
      serveStatic({ root: webRoot }),
    );
    app.use("*", serveStatic({ root: webRoot, index: "__none__" }));
    app.get("*", (c) => {
      c.header("content-security-policy", PAGE_CSP);
      c.header("cache-control", "no-cache");
      return c.html(index);
    });
  } else {
    app.get("/", (c) =>
      c.text("Hark gateway is running. The web app was not built (pnpm build).", 200),
    );
  }
}

/**
 * The web app with no gateway behind it: every API route answers `503 gateway_down`. The desktop
 * app serves this while its gateway is blocked, so the page can load and say why.
 */
export function createStaticApp(webRoot: string | undefined): Hono<Env> {
  const app = new Hono<Env>();
  app.use("*", async (c, next) => {
    await next();
    for (const [key, value] of Object.entries(SECURITY_HEADERS)) c.header(key, value);
  });
  app.all("/v1/*", (c) => {
    c.header("cache-control", "no-store");
    return c.json(errorBody("gateway_down", "Hark isn't running its gateway right now."), 503);
  });
  mountWeb(app, webRoot);
  return app;
}
