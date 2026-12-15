#!/usr/bin/env node
// A stand-in for `hark serve` that speaks the part of the contract the Apple Watch uses (see
// SPEC-WATCH.md): pairing, health, state, events, turns, the inbox and relay calls. It has no
// OpenAI and no T3 Code behind it: answers are canned, and a relay call plays a fixed script of
// frames. For tests on this machine only; it listens on 127.0.0.1.
//
//   node stub-gateway.mjs [--port 8787] [--tls <dir with cert.pem and key.pem>] [--code ABCD2345]
//                         [--token <a token to accept>] [--gateway-host cli|app]
//                         [--reply-audio <mp3 file>]
//
// The first line it prints is "listening <url>". Tests steer it without a token:
//   POST /__stub/scenario  {"turn": "no_speech", "turnDelayMs": 3000, "refuseWatch": true, ...}
//   GET  /__stub/log       every request so far: method, path, user agent, sizes, x-hark-seq, and
//                          for turns the `answers` sent and the `turnId` answered
//   GET  /__stub/calls     relay calls: sequence numbers and audio received, mute, attaches
//   POST /__stub/reset

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { join } from "node:path";

const args = new Map();
for (let index = 2; index < process.argv.length; index += 2) {
  args.set(process.argv[index].replace(/^--/, ""), process.argv[index + 1]);
}

const PAIRING_CODE = (args.get("code") ?? "ABCD2345").replace("-", "").toUpperCase();
const GATEWAY_HOST = args.get("gateway-host") ?? "cli";
const REPLY_AUDIO = args.has("reply-audio") ? readFileSync(args.get("reply-audio")) : null;
const INSTANCE = randomBytes(8).toString("hex");
const MAX_TURN_BYTES = 2 * 1024 * 1024;
const AUDIO_TYPES = new Set([
  "audio/mp4",
  "audio/m4a",
  "audio/x-m4a",
  "audio/aac",
  "audio/mpeg",
  "audio/wav",
  "audio/x-wav",
]);

const tokens = new Set(args.has("token") ? [args.get("token")] : []);
const log = [];
const eventStreams = new Set();
let scenario = defaultScenario();
let state = defaultState();
let prompt = { base: "", revision: "1" };
let turnQueue = Promise.resolve();
const calls = new Map();
let callCount = 0;

function defaultScenario() {
  return {
    // "ok" or an error code the next turns answer with.
    turn: "ok",
    turnDelayMs: 1200,
    speak: true,
    // A turn's connection is closed once its body has arrived: it reached the gateway, and no
    // answer comes back.
    dropTurn: false,
    // Requests from the watch app (user agent HarkWatch/…) get their connection closed, as if
    // the watch could not reach the gateway.
    refuseWatch: false,
    // Every request gets its connection closed, as if the gateway were not running.
    down: false,
    signedIn: true,
    voiceConfigured: true,
    // "ok", or an error code POST /v1/calls answers with.
    call: "ok",
    // How long POST /v1/calls takes to answer (the gateway waits for OpenAI's session).
    callDelayMs: 0,
    // "normal" plays the script; "silent" sends nothing at all after the response starts; "drop"
    // breaks the first stream after its first frames, with the gateway unreachable for a second.
    callScript: "normal",
  };
}

function defaultState() {
  const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  return {
    threads: [
      card("t1", "Fix the login redirect", "website", "running", ago(2)),
      card("t2", "Add a dark mode toggle to settings", "website", "needs_input", ago(14)),
      card("t3", "Migrate the billing tables", "api", "completed", ago(38)),
      card("t4", "Update the onboarding docs", "docs", "failed", ago(180)),
    ],
    inbox: [
      { at: ago(40), text: 'Thread "Migrate the billing tables" in api completed.' },
      { at: ago(90), text: 'Thread "Update the onboarding docs" in docs failed.' },
    ],
  };
}

function card(threadId, title, project, status, updatedAt) {
  return { threadId, title, project, link: null, status, updatedAt };
}

function snapshot() {
  return {
    version: "0.2.0-stub",
    host: GATEWAY_HOST,
    environment: {
      origin: "http://127.0.0.1:3773",
      signedIn: scenario.signedIn,
      expiresAt: null,
      access: "auto",
    },
    voiceConfigured: scenario.voiceConfigured,
    call: null,
    threads: state.threads,
    inbox: state.inbox,
    minutesToday: 3,
  };
}

function broadcast(event) {
  for (const stream of eventStreams)
    stream.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

function send(response, status, body, headers = {}) {
  if (body === undefined) {
    response.writeHead(status, { "cache-control": "no-store", ...headers });
    response.end();
    return;
  }
  response.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    ...headers,
  });
  response.end(JSON.stringify(body));
}

function fail(response, status, code, message) {
  send(response, status, { error: { code, message } });
}

const ERRORS = {
  no_speech: [422, "Nothing intelligible was heard in the recording."],
  turn_failed: [502, "OpenAI could not answer."],
  openai_auth: [503, "OpenAI rejected the API key."],
  openai_quota: [502, "OpenAI's quota is reached."],
  live_rejected: [502, "OpenAI refused the voice session."],
  t3_unreachable: [503, "T3 Code isn't reachable."],
  t3_auth_expired: [503, "The T3 Code sign-in expired."],
  unauthorized: [401, "This device is not paired. Pair it again."],
};

function readBody(request, limit) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let over = false;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) over = true;
      else chunks.push(chunk);
    });
    request.on("end", () => resolve({ body: Buffer.concat(chunks), size, over }));
  });
}

/**
 * MPEG-1 Layer III frames of silence: 128 kbit/s, 44.1 kHz, mono, 417 bytes and 26 ms each. A
 * real reply would be speech; the size is what matters to the transfer, so the length follows the
 * text at about 15 characters a second.
 */
function silentMp3(seconds) {
  const frame = Buffer.alloc(417);
  frame.set([0xff, 0xfb, 0x90, 0xc4]);
  const count = Math.max(1, Math.round(seconds / (1152 / 44_100)));
  return Buffer.concat(Array.from({ length: count }, () => frame));
}

async function turn(request, response, url, entry) {
  const type = (request.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
  const { body, size, over } = await readBody(request, MAX_TURN_BYTES);
  if (over) return fail(response, 413, "bad_request", "The recording is over 2 MB.");
  if (scenario.dropTurn) {
    entry.dropped = true;
    request.socket.destroy();
    return;
  }
  let transcript;
  let speak;
  if (type === "application/json") {
    let parsed;
    try {
      parsed = JSON.parse(body.toString("utf8"));
    } catch {
      return fail(response, 400, "bad_request", "The body is not JSON.");
    }
    const text = typeof parsed.text === "string" ? parsed.text.trim() : "";
    if (!text || text.length > 4000)
      return fail(response, 400, "bad_request", "Text must be 1 to 4000 characters.");
    transcript = text;
    speak = parsed.speak === true;
    entry.answers = typeof parsed.answers === "string" ? parsed.answers : null;
  } else if (AUDIO_TYPES.has(type)) {
    if (size === 0) return fail(response, 400, "bad_request", "The recording is empty.");
    transcript = "What's running right now?";
    speak = url.searchParams.get("speak") !== "0";
    entry.answers = url.searchParams.get("answers");
  } else {
    return fail(response, 400, "bad_request", "Send JSON text or one recording.");
  }
  // One turn at a time: a second waits for the first.
  const done = turnQueue.then(async () => {
    await new Promise((resolve) => setTimeout(resolve, scenario.turnDelayMs));
    const error = ERRORS[scenario.turn];
    if (error) return fail(response, error[0], scenario.turn, error[1]);
    const reply =
      "Two threads are working: the login redirect fix and the dark mode toggle, which has a question for you. The billing migration finished half an hour ago.";
    const audio = speak && scenario.speak ? (REPLY_AUDIO ?? silentMp3(reply.length / 15)) : null;
    entry.turnId = `turn_${randomBytes(6).toString("hex")}`;
    send(response, 200, {
      turnId: entry.turnId,
      transcript,
      reply,
      audio: audio ? { mime: "audio/mpeg", base64: audio.toString("base64") } : null,
      threads: state.threads,
      inbox: state.inbox,
    });
  });
  turnQueue = done.catch(() => undefined);
  return done;
}

// Relay calls -----------------------------------------------------------------------------------

function frame(type, payload = Buffer.alloc(0)) {
  const header = Buffer.alloc(5);
  header.writeUInt8(type, 0);
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

const json = (type, value) => frame(type, Buffer.from(JSON.stringify(value), "utf8"));

/** Runs of equal bytes, `[byte, count]`: what a test's marked audio chunks arrived as. */
function runs(buffer) {
  const out = [];
  for (const byte of buffer) {
    const last = out.at(-1);
    if (last && last[0] === byte) last[1]++;
    else out.push([byte, 1]);
  }
  return out;
}

/** 100 ms of a soft tone, PCM16 little-endian, mono, 16 kHz: the assistant's "voice". */
function tone(index) {
  const samples = 1600;
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const t = (index * samples + i) / 16_000;
    pcm.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 330 * t) * 3000), i * 2);
  }
  return pcm;
}

function startCall() {
  const callId = `relay_${++callCount}_${randomBytes(4).toString("hex")}`;
  const call = {
    callId,
    stream: null,
    timers: [],
    seqs: [],
    bytes: 0,
    uploads: [],
    muted: false,
    texts: [],
    closed: false,
    started: false,
    lastFrameAt: Date.now(),
    detachedAt: Date.now(),
  };
  calls.set(callId, call);
  call.liveness = setInterval(() => {
    // Liveness: no stream attached for 20 seconds ends the call.
    if (!call.stream && Date.now() - call.detachedAt > 20_000) closeCall(call, "connection_lost");
  }, 1_000);
  broadcast({ type: "call", callId, state: "connecting" });
  return call;
}

function write(call, buffer) {
  if (!call.stream) return;
  call.stream.write(buffer);
  call.lastFrameAt = Date.now();
}

function later(call, ms, action) {
  call.timers.push(setTimeout(action, ms));
}

function playScript(call) {
  const session = (value) => write(call, json(0x02, value));
  const hub = (value) => write(call, json(0x03, value));
  if (!call.started) {
    call.started = true;
    // As the gateway sends it: cut down to its ids.
    session({ type: "session.started", event_id: "evt_1", session: { id: `live_${call.callId}` } });
    hub({ type: "call", callId: call.callId, state: "active" });
  }
  later(call, 300, () => {
    session({ type: "session.input_transcript.delta", delta: "What's " });
    session({ type: "session.input_transcript.delta", delta: "running?" });
    session({ type: "session.delegation.created", delegation: { id: "d1" } });
    hub({ type: "tool", name: "t3_thread_list", state: "running" });
    session({ type: "response.event", delegation_id: "d1", event: { type: "response.created" } });
    // A frame type this client does not know: it must be skipped.
    write(call, frame(0x7f, Buffer.from("future")));
  });
  later(call, 900, () => {
    hub({ type: "tool", name: "t3_thread_list", state: "done" });
    session({
      type: "response.event",
      delegation_id: "d1",
      event: { type: "response.completed" },
    });
    session({ type: "session.output_transcript.delta", delta: "Two threads are working." });
    for (let index = 0; index < 15; index++) write(call, frame(0x01, tone(index)));
  });
  later(call, 1_400, () => {
    // The user spoke over the voice: what is queued is dropped.
    write(call, frame(0x04));
    session({ type: "session.input_transcript.delta", delta: "Thanks." });
    session({ type: "session.output_transcript.delta", delta: " You're welcome." });
    for (let index = 0; index < 5; index++) write(call, frame(0x01, tone(index)));
  });
  // The gateway's own standby on a relay call (its events start with hark_).
  later(call, 4_000, () => session({ type: "session.paused", event_id: "hark_1" }));
  call.keepalive = setInterval(() => {
    if (Date.now() - call.lastFrameAt >= 5_000) write(call, frame(0x05));
  }, 1_000);
}

function attachStream(call, response) {
  // One stream per call: a new GET replaces the previous one.
  if (call.stream) {
    const old = call.stream;
    call.stream = null;
    old.end();
  }
  for (const timer of call.timers) clearTimeout(timer);
  call.timers = [];
  clearInterval(call.keepalive);
  response.writeHead(200, {
    "content-type": "application/octet-stream",
    "cache-control": "no-store",
  });
  response.flushHeaders();
  call.stream = response;
  call.attaches = (call.attaches ?? 0) + 1;
  response.on("close", () => {
    if (call.stream === response) {
      call.stream = null;
      call.detachedAt = Date.now();
      clearInterval(call.keepalive);
    }
  });
  if (scenario.callScript === "silent") return;
  playScript(call);
  if (scenario.callScript === "drop" && call.attaches === 1) {
    // The network goes away for a second: the stream breaks, and nothing connects meanwhile.
    later(call, 300, () => {
      scenario.down = true;
      setTimeout(() => (scenario.down = false), 1_000);
      response.destroy();
    });
  }
}

function closeCall(call, reason) {
  if (call.closed) return;
  call.closed = true;
  for (const timer of call.timers) clearTimeout(timer);
  clearInterval(call.keepalive);
  clearInterval(call.liveness);
  write(call, json(0x02, { type: "session.closed", reason }));
  write(call, json(0x03, { type: "call", callId: call.callId, state: "closed", reason }));
  call.stream?.end();
  call.stream = null;
  broadcast({ type: "call", callId: call.callId, state: "closed", reason });
}

async function callRoute(request, response, parts) {
  const [, , , callId, action] = parts;
  const call = calls.get(callId);
  if (!call || call.closed) return fail(response, 404, "not_found", "No such call.");
  if (request.method === "GET" && action === "stream") return attachStream(call, response);
  if (request.method === "POST" && action === "audio") {
    const { body, size, over } = await readBody(request, 64 * 1024);
    const seq = Number(request.headers["x-hark-seq"]);
    // 20 ms to 1 s of 16 kHz PCM16.
    if (over || size < 640 || size > 32_000 || size % 2 || !Number.isInteger(seq) || seq < 0)
      return fail(response, 400, "bad_request", "Send 20 ms to 1 s of PCM16 with x-hark-seq.");
    call.seqs.push(seq);
    call.bytes += body.length;
    call.uploads.push({ seq, runs: runs(body) });
    return send(response, 204);
  }
  if (request.method === "POST" && action === "mute") {
    const { body } = await readBody(request, 1024);
    call.muted = JSON.parse(body.toString("utf8") || "{}").muted === true;
    write(
      call,
      json(0x02, {
        type: call.muted ? "session.input_audio.muted" : "session.input_audio.unmuted",
      }),
    );
    return send(response, 204);
  }
  if (request.method === "POST" && action === "text") {
    const { body } = await readBody(request, 64 * 1024);
    call.texts.push(JSON.parse(body.toString("utf8") || "{}").text);
    return send(response, 202);
  }
  if (request.method === "DELETE" && !action) {
    send(response, 202);
    // The gateway closes the session and the stream carries its confirmation.
    setTimeout(() => closeCall(call, "close_requested"), 150);
    return;
  }
  return fail(response, 404, "not_found", "No such route.");
}

// The server ---------------------------------------------------------------------------------------

async function handle(request, response) {
  const url = new URL(request.url ?? "/", "http://stub");
  const userAgent = request.headers["user-agent"] ?? "";
  const entry = {
    at: new Date().toISOString(),
    method: request.method,
    path: url.pathname,
    query: url.search,
    userAgent,
    contentType: request.headers["content-type"] ?? null,
    bytes: Number(request.headers["content-length"] ?? 0),
    seq: request.headers["x-hark-seq"] ?? null,
  };
  if (url.pathname.startsWith("/__stub/")) return control(request, response, url);
  log.push(entry);

  if (scenario.down || (scenario.refuseWatch && userAgent.startsWith("HarkWatch/"))) {
    entry.refused = true;
    request.socket.destroy();
    return;
  }
  const origin = request.headers.origin;
  if (origin && new URL(origin).host !== request.headers.host)
    return fail(response, 403, "forbidden", "Cross-origin requests are not allowed.");

  if (request.method === "GET" && url.pathname === "/v1/health")
    return send(response, 200, {
      ok: true,
      version: "0.2.0-stub",
      host: GATEWAY_HOST,
      instance: INSTANCE,
    });

  if (request.method === "POST" && url.pathname === "/v1/pair") {
    const { body } = await readBody(request, 4096);
    const code = String(JSON.parse(body.toString("utf8") || "{}").code ?? "")
      .replace("-", "")
      .toUpperCase();
    if (code !== PAIRING_CODE)
      return fail(
        response,
        401,
        "invalid_code",
        "That code is wrong or expired. Run `hark pair` for a new one.",
      );
    const token = randomBytes(32).toString("hex");
    tokens.add(token);
    return send(response, 200, { token, deviceId: `dev_${tokens.size}` });
  }

  const header = request.headers.authorization ?? "";
  const token = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  if (!tokens.has(token))
    return fail(response, 401, "unauthorized", "This device is not paired. Pair it again.");
  entry.authorized = true;

  const parts = url.pathname.split("/");
  if (url.pathname === "/v1/base-prompt") {
    if (request.method === "PUT") {
      const { body } = await readBody(request, 65536);
      const data = JSON.parse(body.toString());
      if (data.revision !== prompt.revision)
        return fail(response, 409, "bad_request", "Stale revision");
      prompt = { base: data.base, revision: String(Number(prompt.revision) + 1) };
    }
    return send(response, 200, prompt);
  }
  if (request.method === "GET" && url.pathname === "/v1/state")
    return send(response, 200, snapshot());
  if (request.method === "POST" && url.pathname === "/v1/turns")
    return turn(request, response, url, entry);
  if (request.method === "DELETE" && url.pathname === "/v1/inbox") {
    state.inbox = [];
    broadcast({ type: "inbox", inbox: [] });
    return send(response, 204);
  }
  if (request.method === "GET" && url.pathname === "/v1/events") {
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    eventStreams.add(response);
    response.write(
      `event: threads\ndata: ${JSON.stringify({ type: "threads", threads: state.threads })}\n\n`,
    );
    response.write(
      `event: inbox\ndata: ${JSON.stringify({ type: "inbox", inbox: state.inbox })}\n\n`,
    );
    response.write(
      `event: call\ndata: ${JSON.stringify({ type: "call", callId: null, state: "closed" })}\n\n`,
    );
    const keepalive = setInterval(() => response.write(": keepalive\n\n"), 25_000);
    response.on("close", () => {
      clearInterval(keepalive);
      eventStreams.delete(response);
    });
    return;
  }
  if (request.method === "POST" && url.pathname === "/v1/calls") {
    const { body } = await readBody(request, 64 * 1024);
    let parsed = {};
    try {
      parsed = JSON.parse(body.toString("utf8") || "{}");
    } catch {
      return fail(response, 400, "bad_request", "The body is not JSON.");
    }
    if (typeof parsed.sdp === "string")
      return fail(response, 400, "bad_request", "This stub has no WebRTC calls.");
    if (
      parsed.transport !== "relay" ||
      parsed.audio?.format !== "pcm16" ||
      parsed.audio?.rate !== 16_000
    )
      return fail(response, 400, "bad_request", "Relay calls carry PCM16 at 16 kHz.");
    if (scenario.callDelayMs)
      await new Promise((resolve) => setTimeout(resolve, scenario.callDelayMs));
    const error = ERRORS[scenario.call];
    if (error) return fail(response, error[0], scenario.call, error[1]);
    for (const open of calls.values()) closeCall(open, "replaced");
    const call = startCall();
    return send(response, 201, { callId: call.callId, audio: { format: "pcm16", rate: 16_000 } });
  }
  if (parts[1] === "v1" && parts[2] === "calls" && parts[3])
    return callRoute(request, response, parts);
  return fail(response, 404, "not_found", "No such route.");
}

async function control(request, response, url) {
  if (request.method === "POST" && url.pathname === "/__stub/scenario") {
    const { body } = await readBody(request, 64 * 1024);
    scenario = { ...scenario, ...JSON.parse(body.toString("utf8") || "{}") };
    return send(response, 200, scenario);
  }
  if (request.method === "GET" && url.pathname === "/__stub/log") return send(response, 200, log);
  if (request.method === "GET" && url.pathname === "/__stub/calls")
    return send(
      response,
      200,
      [...calls.values()].map(
        ({ callId, seqs, bytes, uploads, muted, texts, closed, attaches }) => ({
          callId,
          seqs,
          bytes,
          uploads,
          muted,
          texts,
          closed,
          attaches: attaches ?? 0,
        }),
      ),
    );
  if (request.method === "POST" && url.pathname === "/__stub/reset") {
    scenario = defaultScenario();
    state = defaultState();
    log.length = 0;
    for (const call of calls.values()) closeCall(call, "replaced");
    calls.clear();
    return send(response, 200, scenario);
  }
  return fail(response, 404, "not_found", "No such control route.");
}

const tls = args.get("tls");
const server = tls
  ? createHttpsServer(
      { cert: readFileSync(join(tls, "cert.pem")), key: readFileSync(join(tls, "key.pem")) },
      (request, response) => void handle(request, response),
    )
  : createHttpServer((request, response) => void handle(request, response));

server.listen(Number(args.get("port") ?? 0), "127.0.0.1", () => {
  const { port } = server.address();
  process.stdout.write(`listening ${tls ? "https" : "http"}://127.0.0.1:${port}\n`);
});
