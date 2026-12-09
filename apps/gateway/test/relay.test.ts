import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RELAY_FRAME } from "@hark/core/wire";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createPairingCode, revokeDevice } from "../src/devices.ts";
import { Gateway } from "../src/gateway.ts";
import type { HubEvent } from "../src/hub.ts";
import { AudioSequencer, frame, MAX_CHUNKS_AHEAD, relayView } from "../src/relay.ts";
import { createApp } from "../src/server.ts";
import { type Config, ConfigSchema, CredentialStore } from "../src/state.ts";
import {
  type FakeOpenAI,
  type FakeT3,
  sleep,
  startFakeOpenAI,
  startFakeT3,
  textResult,
  TOKEN,
  waitFor,
} from "./fakes.ts";

const {
  audio: AUDIO,
  session: SESSION,
  hub: HUB,
  flush: FLUSH,
  keepalive: KEEPALIVE,
} = RELAY_FRAME;

describe("relay frames", () => {
  it("are a type, a big-endian length and the payload", () => {
    expect([...frame(SESSION, Buffer.from("{}"))]).toEqual([2, 0, 0, 0, 2, 123, 125]);
    expect([...frame(FLUSH)]).toEqual([4, 0, 0, 0, 0]);
  });

  it("carry session events cut to what a client needs", () => {
    expect(
      relayView({
        type: "session.started",
        event_id: "e1",
        session: { id: "live_1", instructions: "…", delegation: { tools: [] } },
      }),
    ).toEqual({ type: "session.started", event_id: "e1", session: { id: "live_1" } });
    expect(
      relayView({
        type: "response.event",
        event_id: "e2",
        delegation_id: "d1",
        event: {
          type: "response.completed",
          response: { id: "r1", status: "completed", tools: [] },
        },
      }),
    ).toEqual({
      type: "response.event",
      event_id: "e2",
      delegation_id: "d1",
      event: { type: "response.completed", response: { id: "r1", status: "completed" } },
    });
    const delta = { type: "session.input_transcript.delta", event_id: "e3", delta: "Hi" };
    expect(relayView(delta)).toBe(delta);
    for (const type of ["session.usage.updated", "session.updated", "session.commentary.appended"])
      expect(relayView({ type })).toBeNull();
    expect(
      relayView({ type: "response.event", event: { type: "response.output_text.delta" } }),
    ).toBeNull();
  });
});

describe("AudioSequencer", () => {
  const chunk = (n: number) => new Uint8Array([n]);

  it("forwards in order, waits for a gap, then goes on without it", async () => {
    const out: number[] = [];
    const sequencer = new AudioSequencer((c) => out.push(c[0]!), 50);
    sequencer.push(1, chunk(1));
    sequencer.push(0, chunk(0));
    sequencer.push(3, chunk(3));
    expect(out).toEqual([0, 1]);
    await sleep(80);
    expect(out).toEqual([0, 1, 3]);
    // Older than what was forwarded, or a repeat: dropped.
    sequencer.push(2, chunk(2));
    sequencer.push(3, chunk(3));
    sequencer.push(4, chunk(4));
    expect(out).toEqual([0, 1, 3, 4]);
  });

  it("gives each missing chunk its own wait", async () => {
    const out: number[] = [];
    const sequencer = new AudioSequencer((c) => out.push(c[0]!), 60);
    sequencer.push(1, chunk(1));
    sequencer.push(3, chunk(3));
    await sleep(40);
    sequencer.push(0, chunk(0));
    // 2 became the one due only now; it gets the full wait.
    await sleep(40);
    expect(out).toEqual([0, 1]);
    sequencer.push(2, chunk(2));
    expect(out).toEqual([0, 1, 2, 3]);
    sequencer.stop();
  });

  it("refuses a number far ahead of the next one due, and goes on", () => {
    const out: number[] = [];
    const sequencer = new AudioSequencer((c) => out.push(c[0]!), 50);
    expect(sequencer.push(0, chunk(0))).toBe(true);
    expect(sequencer.push(1 + MAX_CHUNKS_AHEAD + 1, chunk(9))).toBe(false);
    // Late and repeated chunks are dropped, not refused.
    expect(sequencer.push(0, chunk(0))).toBe(true);
    expect(sequencer.push(1, chunk(1))).toBe(true);
    expect(out).toEqual([0, 1]);
    sequencer.stop();
  });
});

// ---------------------------------------------------------------------------

let openai: FakeOpenAI;
let t3: FakeT3;
let gateway: Gateway;
let home: string;
let app: ReturnType<typeof createApp>;
let token: string;
let events: HubEvent[];

const RELAY_TIMING = {
  keepaliveMs: 200,
  livenessMs: 500,
  reorderMs: 60,
  voiceGapMs: 100,
  interruptMs: 300,
};

function baseConfig(): Config {
  return ConfigSchema.parse({ live: { baseUrl: openai.baseUrl }, t3Origin: t3.origin });
}

async function useGateway(config = baseConfig()) {
  await gateway?.stop();
  gateway = new Gateway({
    config,
    home,
    env: {},
    callTiming: { goodbyeMs: 20, closeTimeoutMs: 400, reattachBaseMs: 10 },
    relayTiming: RELAY_TIMING,
  });
  gateway.hub.subscribe((event) => events.push(event));
  app = createApp(gateway);
  const { code } = createPairingCode(new CredentialStore(home));
  const response = await app.request("/v1/pair", {
    method: "POST",
    body: JSON.stringify({ code, device: "Watch" }),
  });
  token = ((await response.json()) as { token: string }).token;
}

beforeEach(async () => {
  openai = await startFakeOpenAI();
  t3 = await startFakeT3();
  home = mkdtempSync(join(tmpdir(), "hark-relay-"));
  new CredentialStore(home).update((c) => ({
    ...c,
    openaiApiKey: "sk-test",
    t3: {
      origin: t3.origin,
      accessToken: TOKEN,
      expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      clientId: "c",
      access: "auto",
    },
  }));
  events = [];
  await useGateway();
});

afterEach(async () => {
  await gateway.stop();
  await openai.close();
  await t3.close();
});

const auth = () => ({ authorization: `Bearer ${token}` });
const received = (type: string) => openai.received.filter((event) => event.type === type);
/** The microphone audio OpenAI got, chunk by chunk. */
const appended = () =>
  received("session.input_audio.append").map((event) => Buffer.from(String(event.audio), "base64"));
/** `ms` of PCM16 at 16 kHz, every byte `fill`, so a test can tell chunks apart. */
const pcm = (ms: number, fill: number) => Buffer.alloc(ms * 32, fill);
const voice = (bytes: Buffer) =>
  openai.emit({ type: "session.output_audio.delta", delta: bytes.toString("base64") });

/** Reads a relay stream's frames as they arrive. */
class Frames {
  readonly list: Array<{ type: number; payload: Buffer }> = [];
  ended = false;
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;

  constructor(body: ReadableStream<Uint8Array>) {
    this.reader = body.getReader();
    void this.pump();
  }

  private async pump(): Promise<void> {
    let buffer = Buffer.alloc(0);
    for (;;) {
      const next = await this.reader
        .read()
        .catch(() => ({ done: true as const, value: undefined }));
      if (next.done) {
        this.ended = true;
        return;
      }
      buffer = Buffer.concat([buffer, Buffer.from(next.value)]);
      while (buffer.length >= 5 && buffer.length >= 5 + buffer.readUInt32BE(1)) {
        const length = buffer.readUInt32BE(1);
        this.list.push({ type: buffer[0]!, payload: buffer.subarray(5, 5 + length) });
        buffer = buffer.subarray(5 + length);
      }
    }
  }

  of(type: number) {
    return this.list.filter((f) => f.type === type);
  }

  json(type: number): Array<Record<string, any>> {
    return this.of(type).map((f) => JSON.parse(f.payload.toString("utf8")));
  }

  sessionTypes(): string[] {
    return this.json(SESSION).map((event) => event.type);
  }

  stop(): Promise<void> {
    return this.reader.cancel();
  }
}

async function startRelay(as = token): Promise<string> {
  const response = await app.request("/v1/calls", {
    method: "POST",
    headers: { authorization: `Bearer ${as}`, "content-type": "application/json" },
    body: JSON.stringify({ transport: "relay", audio: { format: "pcm16", rate: 16000 } }),
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as { callId: string; audio: unknown };
  expect(body.audio).toEqual({ format: "pcm16", rate: 16000 });
  return body.callId;
}

async function stream(callId: string): Promise<Frames> {
  const response = await app.request(`/v1/calls/${callId}/stream`, { headers: auth() });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("application/octet-stream");
  return new Frames(response.body!);
}

const sendAudio = (callId: string, seq: number | null, bytes: Buffer) =>
  app.request(`/v1/calls/${callId}/audio`, {
    method: "POST",
    headers: {
      ...auth(),
      "content-type": "application/octet-stream",
      ...(seq === null ? {} : { "x-hark-seq": String(seq) }),
    },
    body: new Uint8Array(bytes),
  });

const mute = (callId: string, muted: unknown) =>
  app.request(`/v1/calls/${callId}/mute`, {
    method: "POST",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify({ muted }),
  });

const closedEvent = (callId: string) =>
  events.find((e) => e.type === "call" && e.callId === callId && e.state === "closed");

describe("a relay call", () => {
  it("starts on OpenAI's WebSocket and relays the audio both ways", async () => {
    const callId = await startRelay();
    expect(callId).toBe("live_1");
    // No WebRTC session and no sideband: the primary socket is the control connection.
    expect(openai.sessions).toHaveLength(0);
    expect(openai.attachCount()).toBe(0);
    const { session, headers } = openai.starts[0]!;
    expect(session.audio).toEqual({
      format: { type: "audio/pcm", rate: 16000 },
      output: { voice: "marin" },
    });
    expect(session).not.toHaveProperty("wake_policy");
    expect(session).not.toHaveProperty("idle_timeout_s");
    expect(session.input[0].content[0].text).toContain("Website");
    const tools = session.delegation.responses.tools.map(
      (t: { name?: string; type: string }) => t.name ?? t.type,
    );
    expect(tools).toContain("end_call");
    expect(tools).not.toContain("delegate_task");
    expect(headers["openai-safety-identifier"]).toMatch(/^[0-9a-f]{64}$/);
    expect(gateway.snapshot().call).toMatchObject({ callId, state: "active" });

    const frames = await stream(callId);
    // The call's state now, then what happened before the stream was attached, in order.
    await waitFor(() => frames.list.length >= 3);
    expect(frames.list.slice(0, 3).map((f) => f.type)).toEqual([HUB, SESSION, HUB]);
    expect(frames.json(HUB).slice(0, 2)).toEqual([
      { type: "call", callId, state: "active" },
      { type: "call", callId, state: "active" },
    ]);
    expect(frames.json(SESSION)[0]).toEqual({
      type: "session.started",
      event_id: "evt_started_live_1",
      session: { id: callId },
    });

    expect((await sendAudio(callId, 0, pcm(20, 1))).status).toBe(204);
    await waitFor(() => appended().length === 1);
    expect(appended()[0]).toEqual(pcm(20, 1));

    voice(pcm(40, 7));
    openai.emit({ type: "session.output_transcript.delta", event_id: "o1", delta: "Two threads." });
    openai.emit({
      type: "response.event",
      event_id: "r1",
      delegation_id: "d1",
      event: {
        type: "response.created",
        response: { id: "resp_1", status: "in_progress", instructions: "long", tools: [] },
      },
    });
    openai.emit({
      type: "response.event",
      event_id: "r2",
      delegation_id: "d1",
      event: { type: "response.output_text.delta", delta: "x" },
    });
    openai.emit({ type: "session.usage.updated", event_id: "u1", usage: { seconds: 3 } });
    await waitFor(() => frames.sessionTypes().includes("response.event"));
    expect(frames.of(AUDIO).map((f) => f.payload)).toEqual([pcm(40, 7)]);
    expect(frames.sessionTypes()).toEqual([
      "session.started",
      "session.output_transcript.delta",
      "response.event",
    ]);
    expect(frames.json(SESSION).at(-1)).toEqual({
      type: "response.event",
      event_id: "r1",
      delegation_id: "d1",
      event: { type: "response.created", response: { id: "resp_1", status: "in_progress" } },
    });

    // Quiet for a while: a keepalive.
    const before = frames.list.length;
    await waitFor(() => frames.of(KEEPALIVE).length > 0, 1_000);
    expect(frames.list.length).toBe(before + 1);

    // Announcements go to the session as in a WebRTC call.
    gateway.deliver('Thread "Fix the login bug" in Website completed.');
    await waitFor(() => received("session.commentary.append").length === 1);
  });

  it("answers a function call exactly as a WebRTC call does", async () => {
    const callId = await startRelay();
    const frames = await stream(callId);
    t3.handlers.t3_thread_list = () => textResult({ threads: [] });
    const backend = (eventId: string, event: Record<string, unknown>) =>
      openai.emit({ type: "response.event", event_id: eventId, delegation_id: "d1", event });
    backend("b1", { type: "response.created", response: { id: "r1" } });
    backend("b2", {
      type: "response.output_item.done",
      item: { type: "function_call", call_id: "c1", name: "t3_thread_list", arguments: "{}" },
    });
    backend("b3", { type: "response.completed", response: { id: "r1" } });
    await waitFor(() => received("response.create").length === 1);
    expect(received("response.item.create")[0]!.item).toEqual({
      type: "function_call_output",
      call_id: "c1",
      output: '{"threads":[]}',
    });
    // The client sees the tool's activity on its own stream.
    await waitFor(() => frames.json(HUB).filter((e) => e.type === "tool").length === 2);
    expect(frames.json(HUB).filter((e) => e.type === "tool")).toEqual([
      { type: "tool", name: "t3_thread_list", state: "running" },
      { type: "tool", name: "t3_thread_list", state: "done" },
    ]);
  });

  it("forwards the microphone in order, waits for a missing chunk, drops late ones", async () => {
    const callId = await startRelay();
    await stream(callId);
    for (const seq of [0, 2, 1]) await sendAudio(callId, seq, pcm(20, seq + 1));
    await waitFor(() => appended().length === 3);
    expect(appended().map((b) => b[0])).toEqual([1, 2, 3]);

    // 3 never comes: 4 waits for it, then goes on without it.
    await sendAudio(callId, 4, pcm(20, 5));
    await sleep(20);
    expect(appended()).toHaveLength(3);
    await waitFor(() => appended().length === 4);
    // Too late now, and a repeat: both dropped.
    await sendAudio(callId, 3, pcm(20, 4));
    await sendAudio(callId, 4, pcm(20, 5));
    await sendAudio(callId, 5, pcm(20, 6));
    await waitFor(() => appended().length === 5);
    expect(appended().map((b) => b[0])).toEqual([1, 2, 3, 5, 6]);
  });

  it("tells the client to drop its queued voice when the user talks over it, not on overlap", async () => {
    const callId = await startRelay();
    const frames = await stream(callId);

    // The voice keeps sending while the user says something short: overlap, no flush.
    const pump = setInterval(() => voice(pcm(100, 3)), 30);
    await sleep(60);
    openai.emit({ type: "session.input_transcript.delta", event_id: "i1", delta: "mm-hmm" });
    await sleep(500);
    clearInterval(pump);
    await sleep(300);
    expect(frames.of(FLUSH)).toHaveLength(0);

    // Three seconds of voice at once: the client has most of it still to play.
    voice(pcm(1_500, 1));
    voice(pcm(1_500, 2));
    await waitFor(() => frames.of(AUDIO).some((f) => f.payload[0] === 2));
    await sleep(150);
    openai.emit({ type: "session.input_transcript.delta", event_id: "i2", delta: "Wait, stop" });
    await waitFor(() => frames.of(FLUSH).length === 1);
    const types = frames.list.map((f) => f.type);
    expect(types.indexOf(FLUSH)).toBeGreaterThan(types.lastIndexOf(AUDIO));
    // Once flushed, more of the user's speech has nothing left to drop.
    openai.emit({ type: "session.input_transcript.delta", event_id: "i3", delta: " please" });
    await sleep(200);
    expect(frames.of(FLUSH)).toHaveLength(1);
  });

  it("mutes the microphone at OpenAI and stops sending it", async () => {
    const callId = await startRelay();
    const frames = await stream(callId);
    expect((await mute(callId, true)).status).toBe(204);
    await waitFor(() => received("session.input_audio.mute").length === 1);
    await sendAudio(callId, 0, pcm(20, 1));
    await sleep(50);
    expect(appended()).toHaveLength(0);
    openai.emit({ type: "session.input_audio.muted", event_id: "m1", client_event_id: "x" });
    await waitFor(() => frames.sessionTypes().includes("session.input_audio.muted"));

    expect((await mute(callId, false)).status).toBe(204);
    await waitFor(() => received("session.input_audio.unmute").length === 1);
    await sendAudio(callId, 1, pcm(20, 2));
    await waitFor(() => appended().length === 1);
    expect(appended()[0]![0]).toBe(2);
    expect((await mute(callId, "yes")).status).toBe(400);
  });

  it("opens every stream with the call's state now", async () => {
    const config = baseConfig();
    await useGateway({ ...config, live: { ...config.live, idleTimeoutS: 0.15 } });
    const callId = await startRelay();
    const first = await stream(callId);
    await waitFor(() => first.json(HUB).some((e) => e.state === "standby"));
    // As after a dead connection the gateway took for attached: its frames are gone, and the new
    // stream must not start from a stale state.
    const second = await stream(callId);
    await waitFor(() => second.list.length > 0);
    expect(second.list[0]!.type).toBe(HUB);
    expect(second.json(HUB)[0]).toEqual({ type: "call", callId, state: "standby" });
  });

  it("answers 405 to anything but GET on the stream, and leaves the stream alone", async () => {
    const callId = await startRelay();
    const frames = await stream(callId);
    for (const method of ["HEAD", "POST", "DELETE"]) {
      const response = await app.request(`/v1/calls/${callId}/stream`, { method, headers: auth() });
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("GET");
    }
    openai.emit({ type: "session.output_transcript.delta", event_id: "o1", delta: "Still here." });
    await waitFor(() => frames.sessionTypes().includes("session.output_transcript.delta"));
    expect(frames.ended).toBe(false);
  });

  it("refuses a chunk numbered far ahead, and the microphone goes on", async () => {
    const callId = await startRelay();
    await stream(callId);
    expect((await sendAudio(callId, 0, pcm(20, 1))).status).toBe(204);
    const far = await sendAudio(callId, 1 + MAX_CHUNKS_AHEAD + 1, pcm(20, 9));
    expect(far.status).toBe(400);
    expect(await far.json()).toMatchObject({ error: { code: "bad_request" } });
    expect((await sendAudio(callId, 1, pcm(20, 2))).status).toBe(204);
    await waitFor(() => appended().length === 2);
    expect(appended().map((b) => b[0])).toEqual([1, 2]);
  });

  it("keeps the inbox when OpenAI ends the session as it starts", async () => {
    gateway.store.state.inbox.push({
      at: new Date().toISOString(),
      text: 'Thread "Fix the login bug" in Website completed.',
    });
    openai.endAfterStart = true;
    const response = await app.request("/v1/calls", {
      method: "POST",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify({ transport: "relay", audio: { format: "pcm16", rate: 16000 } }),
    });
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: { code: "live_rejected" } });
    expect(gateway.store.state.inbox).toHaveLength(1);
    expect(events.some((e) => e.type === "inbox")).toBe(false);
    expect(gateway.snapshot().call).toBeNull();
  });

  it("gives a new stream the frames, and ends the one it replaced", async () => {
    const callId = await startRelay();
    const first = await stream(callId);
    await waitFor(() => first.list.length >= 2);
    const second = await stream(callId);
    await waitFor(() => first.ended);
    openai.emit({ type: "session.output_transcript.delta", event_id: "o1", delta: "Hello" });
    await waitFor(() => second.sessionTypes().includes("session.output_transcript.delta"));
    expect(first.sessionTypes()).not.toContain("session.output_transcript.delta");
    expect(second.ended).toBe(false);
  });

  it("ends with connection_lost when no stream is attached for the liveness time", async () => {
    const callId = await startRelay();
    // Never streamed.
    await waitFor(
      () =>
        events.some(
          (e) =>
            e.type === "call" &&
            e.callId === callId &&
            e.state === "closing" &&
            e.reason === "connection_lost",
        ),
      2_000,
    );
    await waitFor(() => closedEvent(callId));
    expect(received("session.close")).toHaveLength(1);

    // A stream that goes away starts the same clock; one that comes back in time stops it.
    const second = await startRelay();
    const frames = await stream(second);
    await frames.stop();
    await sleep(300);
    await stream(second);
    await sleep(400);
    expect(closedEvent(second)).toBeUndefined();
    const again = await stream(second);
    await again.stop();
    await waitFor(() => closedEvent(second), 2_000);
  });

  it("closes on OpenAI's confirmation, and the stream ends after it", async () => {
    const callId = await startRelay();
    const frames = await stream(callId);
    const ended = await app.request(`/v1/calls/${callId}`, { method: "DELETE", headers: auth() });
    expect(ended.status).toBe(202);
    await waitFor(() => frames.ended);
    expect(frames.json(SESSION).at(-1)).toMatchObject({
      type: "session.closed",
      reason: "close_requested",
    });
    expect(frames.list.at(-1)!.type).toBe(HUB);
    expect(frames.json(HUB).at(-1)).toEqual({
      type: "call",
      callId,
      state: "closed",
      reason: "close_requested",
      seconds: 42,
    });
    expect(gateway.store.state.usage[0]).toMatchObject({ confirmed: true, seconds: 42 });
    expect((await app.request(`/v1/calls/${callId}/stream`, { headers: auth() })).status).toBe(404);
    expect((await sendAudio(callId, 0, pcm(20, 1))).status).toBe(404);
  });

  it("closes unconfirmed when OpenAI never confirms, and when its socket drops", async () => {
    openai.autoClose = false;
    const callId = await startRelay();
    const frames = await stream(callId);
    await app.request(`/v1/calls/${callId}`, { method: "DELETE", headers: auth() });
    await waitFor(() => frames.ended, 2_000);
    expect(frames.sessionTypes()).not.toContain("session.closed");
    expect(frames.json(HUB).at(-1)).toMatchObject({ state: "closed", reason: "hung_up" });
    expect(gateway.store.state.usage[0]).toMatchObject({ confirmed: false, reason: "hung_up" });

    const second = await startRelay();
    const secondFrames = await stream(second);
    openai.dropSocket();
    await waitFor(() => secondFrames.ended);
    expect(secondFrames.json(HUB).at(-1)).toMatchObject({
      state: "closed",
      reason: "connection_lost",
    });
    expect(gateway.snapshot().call).toBeNull();
  });

  it("takes over from a WebRTC call, and a WebRTC call takes over from it", async () => {
    const webrtc = await gateway.startCall("offer", "phone");
    await waitFor(() => openai.attachCount() === 1);
    const relay = await startRelay();
    await waitFor(() => closedEvent(webrtc.callId));
    expect(gateway.snapshot().call?.callId).toBe(relay);

    const frames = await stream(relay);
    const next = await gateway.startCall("offer-2", "phone");
    await waitFor(() => frames.ended);
    expect(frames.json(HUB).some((e) => e.state === "closing" && e.reason === "replaced")).toBe(
      true,
    );
    expect(gateway.snapshot().call?.callId).toBe(next.callId);
  });

  it("ends the relay call of a device that was revoked", async () => {
    const callId = await startRelay();
    const frames = await stream(callId);
    const device = new CredentialStore(home).read().devices[0]!;
    gateway.endRevokedCall();
    expect(received("session.close")).toHaveLength(0);
    revokeDevice(new CredentialStore(home), device.id);
    gateway.endRevokedCall();
    await waitFor(() => frames.ended);
    expect(frames.json(HUB).some((e) => e.reason === "revoked")).toBe(true);
  });

  it("ends the stream of another device revoked while it listens, and keeps the call", async () => {
    const callId = await startRelay();
    const own = await stream(callId);
    const { code } = createPairingCode(new CredentialStore(home));
    const paired = (await (
      await app.request("/v1/pair", {
        method: "POST",
        body: JSON.stringify({ code, device: "Other" }),
      })
    ).json()) as { token: string; deviceId: string };
    const response = await app.request(`/v1/calls/${callId}/stream`, {
      headers: { authorization: `Bearer ${paired.token}` },
    });
    const other = new Frames(response.body!);
    await waitFor(() => own.ended);
    revokeDevice(new CredentialStore(home), paired.deviceId);
    // The next frame after a second: a keepalive at the latest.
    await waitFor(() => other.ended, 3_000);
    expect(gateway.snapshot().call?.callId).toBe(callId);
  });

  it("marks a quiet call standby, wakes it on speech, and closes it after the standby limit", async () => {
    const config = baseConfig();
    // Below what config.json accepts, to keep the test short.
    await useGateway({
      ...config,
      live: { ...config.live, idleTimeoutS: 0.15 },
      limits: { ...config.limits, standbyCloseMinutes: 0.01 },
    });
    const callId = await startRelay();
    const frames = await stream(callId);
    const states = () =>
      frames.json(HUB).flatMap((e) => (e.type === "call" ? [e.state as string] : []));
    await waitFor(() => states().includes("standby"));
    expect(frames.sessionTypes()).toContain("session.paused");

    openai.emit({ type: "session.input_transcript.delta", event_id: "i1", delta: "Hello?" });
    await waitFor(() => frames.sessionTypes().includes("session.resumed"));
    expect(states().slice(-1)).toEqual(["active"]);

    // Quiet again: standby, then the spoken notice and the close.
    await waitFor(
      () => received("session.commentary.append").some((e) => /hanging up/.test(String(e.content))),
      3_000,
    );
    await waitFor(() => frames.ended, 3_000);
    expect(frames.json(HUB).some((e) => e.reason === "standby_timeout")).toBe(true);
  });
});

describe("relay routes", () => {
  it("map OpenAI's refusals to the codes a WebRTC call gets", async () => {
    const start = () =>
      app.request("/v1/calls", {
        method: "POST",
        headers: { ...auth(), "content-type": "application/json" },
        body: JSON.stringify({ transport: "relay", audio: { format: "pcm16", rate: 16000 } }),
      });
    openai.primaryStatus = 429;
    let response = await start();
    expect([response.status, ((await response.json()) as any).error.code]).toEqual([
      502,
      "openai_quota",
    ]);
    openai.primaryStatus = 101;

    openai.startError = {
      type: "invalid_request_error",
      code: "unknown_parameter",
      message: "Unknown parameter: 'session.x'.",
    };
    response = await start();
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({
      error: { code: "live_rejected", message: expect.stringContaining("Unknown parameter") },
    });
    openai.startError = {
      type: "insufficient_quota",
      code: "insufficient_quota",
      message: "Quota.",
    };
    response = await start();
    expect(((await response.json()) as any).error.code).toBe("openai_quota");
    openai.startError = undefined;

    new CredentialStore(home).update((c) => ({ ...c, openaiApiKey: "sk-wrong" }));
    response = await start();
    expect([response.status, ((await response.json()) as any).error.code]).toEqual([
      503,
      "openai_auth",
    ]);
    expect(gateway.snapshot().call).toBeNull();
  });

  it("refuse what does not fit", async () => {
    const bad = await app.request("/v1/calls", {
      method: "POST",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify({ transport: "relay", audio: { format: "pcm16", rate: 24000 } }),
    });
    expect(bad.status).toBe(400);

    const webrtc = await gateway.startCall("offer", "phone");
    for (const id of ["nope", webrtc.callId]) {
      expect((await app.request(`/v1/calls/${id}/stream`, { headers: auth() })).status).toBe(404);
      expect((await sendAudio(id, 0, pcm(20, 1))).status).toBe(404);
      expect((await mute(id, true)).status).toBe(404);
    }

    const callId = await startRelay();
    for (const [seq, bytes] of [
      [null, pcm(20, 1)],
      [-1, pcm(20, 1)],
      [0, Buffer.alloc(641)],
      [0, pcm(10, 1)],
      [0, pcm(1_010, 1)],
    ] as const)
      expect((await sendAudio(callId, seq, bytes)).status).toBe(400);
    expect((await sendAudio(callId, 0, Buffer.alloc(70_000))).status).toBe(413);
    expect((await sendAudio(callId, 0, pcm(1_000, 1))).status).toBe(204);
    expect((await app.request(`/v1/calls/${callId}/stream`)).status).toBe(401);
  });
});
