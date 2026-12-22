import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { followEvents, HarkApi, HarkError, parsePairingUrl, parseSseChunk } from "../src/api.ts";
import {
  type CallEvent,
  CallStateMachine,
  type DataChannelLike,
  type PeerLike,
  smooth,
  startCall,
} from "../src/call.ts";
import { relativeTime, toolLabel } from "../src/labels.ts";
import { RELAY_FRAME } from "../src/wire.ts";

describe("parsing", () => {
  it("splits SSE frames and keeps the remainder", () => {
    const { events, rest } = parseSseChunk(
      'event: threads\ndata: {"a":1}\n\n: keepalive\n\nevent: tool\r\ndata: {"b"',
    );
    expect(events).toEqual([{ event: "threads", data: '{"a":1}' }]);
    expect(rest).toBe('event: tool\ndata: {"b"');
  });

  it("reads pairing links", () => {
    expect(parsePairingUrl("https://mac.tail.ts.net:8443/#pair=ABCD1234")).toEqual({
      baseUrl: "https://mac.tail.ts.net:8443",
      code: "ABCD1234",
    });
    expect(parsePairingUrl("https://x.example/")).toBeNull();
    expect(parsePairingUrl("not a url")).toBeNull();
  });

  it("labels tools and times", () => {
    expect(toolLabel("t3_thread_launch")).toBe("Starting a thread");
    expect(toolLabel("pull_request_merge")).toBe("Working on a pull request");
    expect(relativeTime(new Date(Date.now() - 5 * 60_000).toISOString())).toBe("5m ago");
  });

  it("smooths up fast and down slowly", () => {
    expect(smooth(0, 1, 40)).toBeCloseTo(0.632, 2);
    expect(smooth(1, 0, 40)).toBeCloseTo(0.819, 2);
  });
});

describe("HarkApi", () => {
  it("sends the token and maps errors", async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect((init?.headers as Record<string, string> | undefined)?.authorization).toBe(
        "Bearer tok",
      );
      return new Response(
        JSON.stringify({ error: { code: "t3_auth_expired", message: "expired" } }),
        { status: 503 },
      );
    });
    const api = new HarkApi({
      baseUrl: "http://gw/",
      token: "tok",
      fetchImpl: fetchImpl as typeof fetch,
    });
    await expect(api.state()).rejects.toMatchObject({ code: "t3_auth_expired", status: 503 });
    expect(fetchImpl.mock.calls[0]![0]).toBe("http://gw/v1/state");
  });

  it("reports network failures", async () => {
    const api = new HarkApi({
      baseUrl: "http://gw",
      fetchImpl: (async () => Promise.reject(new TypeError("offline"))) as typeof fetch,
    });
    await expect(api.state()).rejects.toMatchObject({ code: "network" });
  });

  it("gives up on a move into a thread that is never answered", async () => {
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      expect(ms).toBeGreaterThan(30_000); // longer than the gateway's own wait for T3 Code
      return AbortSignal.abort(new DOMException("timed out", "TimeoutError"));
    });
    const api = new HarkApi({
      baseUrl: "http://gw",
      fetchImpl: ((_url: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          if (init?.signal?.aborted) reject(init.signal.reason as Error);
        })) as typeof fetch,
    });
    await expect(api.focus("call", "thread")).rejects.toMatchObject({ code: "network" });
    vi.restoreAllMocks();
  });

  it("sends a turn as JSON text or as a recording", async () => {
    const sent: Array<{ url: string; init: RequestInit }> = [];
    const api = new HarkApi({
      baseUrl: "http://gw",
      token: "tok",
      fetchImpl: (async (url: string, init: RequestInit) => {
        sent.push({ url, init });
        return new Response(JSON.stringify({ turnId: "turn_1", reply: "Done." }));
      }) as typeof fetch,
    });
    expect(await api.turn({ text: "What's running?" })).toMatchObject({ reply: "Done." });
    await api.turn({ text: "Hi", speak: true });
    const recording = new Uint8Array([0, 0, 0, 0x18]).buffer;
    await api.turn({ audio: recording, type: "audio/mp4" });
    await api.turn({ audio: recording, type: "audio/x-m4a", speak: false });
    // The reply the user answers: in the body for text, in the query for a recording.
    await api.turn({ text: "Yes, delete it.", answers: "turn_1" });
    await api.turn({ audio: recording, type: "audio/mp4", speak: false, answers: "turn_1" });

    expect(sent.map((s) => s.url)).toEqual([
      "http://gw/v1/turns",
      "http://gw/v1/turns",
      "http://gw/v1/turns",
      "http://gw/v1/turns?speak=0",
      "http://gw/v1/turns",
      "http://gw/v1/turns?speak=0&answers=turn_1",
    ]);
    expect(sent[0]!.init.body).toBe('{"text":"What\'s running?"}');
    expect(sent[1]!.init.body).toBe('{"text":"Hi","speak":true}');
    expect(sent[4]!.init.body).toBe('{"text":"Yes, delete it.","answers":"turn_1"}');
    expect(sent[2]!.init).toMatchObject({
      method: "POST",
      body: recording,
      headers: { "content-type": "audio/mp4", authorization: "Bearer tok" },
    });
  });

  it("empties the inbox and maps a turn's errors", async () => {
    const calls: string[] = [];
    const api = new HarkApi({
      baseUrl: "http://gw",
      fetchImpl: (async (url: string, init: RequestInit) => {
        calls.push(`${init.method} ${url}`);
        return url.endsWith("/v1/inbox")
          ? new Response(null, { status: 204 })
          : new Response(
              JSON.stringify({ error: { code: "no_speech", message: "Nothing was said." } }),
              { status: 422 },
            );
      }) as typeof fetch,
    });
    await expect(api.clearInbox()).resolves.toBeUndefined();
    expect(calls).toEqual(["DELETE http://gw/v1/inbox"]);
    await expect(api.turn({ text: "x" })).rejects.toMatchObject({ code: "no_speech", status: 422 });
  });

  it("takes a call into a thread and back", async () => {
    const calls: string[] = [];
    const api = new HarkApi({
      baseUrl: "http://gw",
      fetchImpl: (async (url: string, init: RequestInit) => {
        calls.push(`${init.method} ${url} ${init.body}`);
        return new Response(null, { status: 204 });
      }) as typeof fetch,
    });
    await api.focus("live_1", "t1");
    await api.focus("live_1", null);
    expect(calls).toEqual([
      'PUT http://gw/v1/calls/live_1/focus {"threadId":"t1"}',
      'PUT http://gw/v1/calls/live_1/focus {"threadId":null}',
    ]);
  });

  it("numbers relay frames as the contract does", () => {
    expect(RELAY_FRAME).toEqual({
      audio: 0x01,
      session: 0x02,
      hub: 0x03,
      flush: 0x04,
      keepalive: 0x05,
    });
  });

  it("stores the token after pairing", async () => {
    const api = new HarkApi({
      baseUrl: "http://gw",
      fetchImpl: (async () => new Response(JSON.stringify({ token: "new" }))) as typeof fetch,
    });
    expect(await api.pair("CODE", "Phone")).toBe("new");
    expect(api.token).toBe("new");
  });
});

class FakeXhr {
  static instances: FakeXhr[] = [];
  readyState = 0;
  status = 0;
  responseText = "";
  headers: Record<string, string> = {};
  onreadystatechange: (() => void) | null = null;
  onprogress: (() => void) | null = null;
  onerror: (() => void) | null = null;
  aborted = false;
  constructor() {
    FakeXhr.instances.push(this);
  }
  open() {}
  setRequestHeader(key: string, value: string) {
    this.headers[key] = value;
  }
  send() {}
  abort() {
    this.aborted = true;
  }
  feed(text: string) {
    this.status = 200;
    this.readyState = 3;
    this.responseText += text;
    this.onreadystatechange?.();
  }
  end(status = 200) {
    this.status = status;
    this.readyState = 4;
    this.onreadystatechange?.();
  }
}

describe("followEvents", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeXhr.instances = [];
  });
  afterEach(() => vi.useRealTimers());

  it("parses streamed events and reconnects when the stream ends", () => {
    const events: unknown[] = [];
    const statuses: string[] = [];
    const stop = followEvents({
      url: "u",
      token: () => "t",
      onEvent: (e) => events.push(e),
      onStatus: (s) => statuses.push(s),
      XMLHttpRequestImpl: FakeXhr as never,
    });
    const first = FakeXhr.instances[0]!;
    expect(first.headers.authorization).toBe("Bearer t");
    first.feed(
      'event: notice\ndata: {"type":"notice","level":"info","text":"a"}\n\ndata: {"type":"no',
    );
    first.feed('tice","level":"info","text":"b"}\n\n');
    expect(events).toEqual([
      { type: "notice", level: "info", text: "a" },
      { type: "notice", level: "info", text: "b" },
    ]);
    first.end();
    vi.advanceTimersByTime(300);
    expect(FakeXhr.instances).toHaveLength(2);
    expect(statuses).toEqual(["connected", "reconnecting"]);
    stop();
    expect(FakeXhr.instances[1]!.aborted).toBe(true);
  });

  it("replaces a stream that went silent", () => {
    const statuses: string[] = [];
    followEvents({
      url: "u",
      token: () => "t",
      onEvent: () => {},
      onStatus: (s) => statuses.push(s),
      XMLHttpRequestImpl: FakeXhr as never,
    });
    FakeXhr.instances[0]!.feed(": keepalive\n\n");
    vi.advanceTimersByTime(50_000);
    expect(FakeXhr.instances).toHaveLength(1);
    vi.advanceTimersByTime(30_000);
    expect(FakeXhr.instances[0]!.aborted).toBe(true);
    expect(FakeXhr.instances).toHaveLength(2);
    expect(statuses).toEqual(["connected", "reconnecting"]);
  });

  it("stops on 401", () => {
    const statuses: string[] = [];
    followEvents({
      url: "u",
      token: () => "t",
      onEvent: () => {},
      onStatus: (s) => statuses.push(s),
      XMLHttpRequestImpl: FakeXhr as never,
    });
    FakeXhr.instances[0]!.end(401);
    vi.advanceTimersByTime(60_000);
    expect(FakeXhr.instances).toHaveLength(1);
    expect(statuses).toEqual(["unauthorized"]);
  });
});

describe("CallStateMachine", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("derives phases and captions from session events", () => {
    const events: CallEvent[] = [];
    const machine = new CallStateMachine((e) => events.push(e));
    const phases = () =>
      events.filter((e) => e.type === "phase").map((e) => (e as { phase: string }).phase);
    machine.handle({ type: "session.started" });
    machine.handle({ type: "session.input_transcript.delta", delta: "Start a " });
    machine.handle({ type: "session.input_transcript.delta", delta: "thread" });
    machine.handle({ type: "session.delegation.created", delegation: { id: "d1" } });
    machine.handle({ type: "session.output_transcript.delta", delta: "On it." });
    vi.advanceTimersByTime(800);
    machine.handle({
      type: "response.event",
      delegation_id: "d1",
      event: { type: "response.completed" },
    });
    vi.advanceTimersByTime(1_600);
    machine.handle({ type: "session.paused" });
    expect(phases()).toEqual([
      "standby",
      "listening",
      "working",
      "speaking",
      "working",
      "listening",
      "standby",
    ]);
    const captions = events.filter((e) => e.type === "caption");
    expect(captions.at(-1)).toEqual({
      type: "caption",
      role: "assistant",
      text: "On it.",
      final: false,
    });
    expect(captions).toContainEqual({
      type: "caption",
      role: "user",
      text: "Start a thread",
      final: true,
    });
    machine.close("hung_up");
    expect(events.at(-1)).toEqual({ type: "phase", phase: "closed", reason: "hung_up" });
  });

  it("stays working while a continuation follows", () => {
    const events: CallEvent[] = [];
    const machine = new CallStateMachine((e) => events.push(e));
    machine.handle({ type: "session.started" });
    machine.handle({
      type: "response.event",
      delegation_id: "d",
      event: { type: "response.created" },
    });
    machine.handle({
      type: "response.event",
      delegation_id: "d",
      event: { type: "response.completed" },
    });
    vi.advanceTimersByTime(500);
    machine.handle({
      type: "response.event",
      delegation_id: "d",
      event: { type: "response.created" },
    });
    vi.advanceTimersByTime(2_000);
    expect(machine.phase).toBe("working");
  });
});

describe("startCall", () => {
  function fakeRtc(options: { denied?: boolean } = {}) {
    const listeners = new Map<string, Array<(event: any) => void>>();
    const channelListeners = new Map<string, Array<(event: any) => void>>();
    const track = { kind: "audio", enabled: true, stop: vi.fn() };
    const mic = { getTracks: () => [track], getAudioTracks: () => [track] };
    const channel: DataChannelLike & { sent: string[] } = {
      readyState: "open",
      sent: [],
      send(data) {
        this.sent.push(data);
      },
      close: vi.fn(),
      addEventListener: (type, listener) =>
        channelListeners.set(type, [...(channelListeners.get(type) ?? []), listener]),
    };
    const peer: PeerLike & { remote?: string } = {
      localDescription: null,
      iceGatheringState: "new",
      addTrack: vi.fn(),
      createDataChannel: () => channel,
      createOffer: async () => ({ type: "offer", sdp: "offer" }),
      async setLocalDescription(d) {
        (this as { localDescription: unknown }).localDescription = { sdp: d.sdp! };
        (this as { iceGatheringState: string }).iceGatheringState = "complete";
      },
      async setRemoteDescription(d) {
        this.remote = d.sdp;
      },
      addEventListener: (type, listener) =>
        listeners.set(type, [...(listeners.get(type) ?? []), listener]),
      removeEventListener: () => {},
      getStats: async () => ({
        forEach: (cb: (r: Record<string, unknown>) => void) =>
          cb({ type: "media-source", kind: "audio", audioLevel: 0.5 }),
      }),
      close: vi.fn(),
    };
    return {
      track,
      channel,
      peer,
      dispatch: (type: string, data: unknown) =>
        channelListeners.get(type)?.forEach((l) => l({ data: JSON.stringify(data) })),
      rtc: {
        createPeer: () => peer,
        getUserMedia: async () => {
          if (options.denied) throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
          return mic;
        },
      },
    };
  }

  function fakeApi() {
    return {
      createCall: vi.fn(async (sdp: string) => ({ callId: "live_1", sdp: `answer:${sdp}` })),
      sendText: vi.fn(async () => {}),
      endCall: vi.fn(async () => {}),
    } as unknown as HarkApi & { endCall: ReturnType<typeof vi.fn> };
  }

  it("negotiates through the gateway and closes on session.closed", async () => {
    const fake = fakeRtc();
    const api = fakeApi();
    const events: CallEvent[] = [];
    const call = await startCall(api, fake.rtc, (e) => events.push(e));
    expect(call.callId).toBe("live_1");
    expect(fake.peer.remote).toBe("answer:offer");
    call.mute(true);
    expect(fake.track.enabled).toBe(false);
    fake.dispatch("message", { type: "session.started" });
    expect(call.phase).toBe("standby");
    const hangUp = call.hangUp();
    fake.dispatch("message", { type: "session.closed", reason: "close_requested" });
    await hangUp;
    expect(api.endCall).toHaveBeenCalledWith("live_1");
    expect(fake.track.stop).toHaveBeenCalled();
    expect(events.at(-1)).toEqual({ type: "phase", phase: "closed", reason: "close_requested" });
  });

  it("synchronizes platform mute and local controls without echoing or toggling twice", async () => {
    const fake = fakeRtc();
    const events: CallEvent[] = [];
    let change!: (value: boolean) => void;
    const stop = vi.fn();
    const inputMute = {
      observe(listener: typeof change) {
        change = listener;
        change(true);
        return stop;
      },
      set: vi.fn((value: boolean) => value),
    };
    const call = await startCall(fakeApi(), { ...fake.rtc, inputMute }, (e) => events.push(e));
    expect(call.muted).toBe(true);
    expect(fake.track.enabled).toBe(false);
    change(true);
    change(false);
    expect(fake.track.enabled).toBe(true);
    expect(inputMute.set).not.toHaveBeenCalled();
    call.mute(true);
    expect(inputMute.set).toHaveBeenCalledWith(true);
    change(true);
    expect(events.filter((e) => e.type === "mute")).toEqual([
      { type: "mute", muted: true },
      { type: "mute", muted: false },
      { type: "mute", muted: true },
    ]);
    inputMute.set.mockReturnValueOnce(true);
    call.mute(false);
    expect(fake.track.enabled).toBe(false);
    call.mute(false);
    expect(fake.track.enabled).toBe(true);
    inputMute.set.mockReturnValueOnce(false);
    call.mute(true);
    expect(fake.track.enabled).toBe(false);
    fake.dispatch("message", { type: "session.closed" });
    expect(stop).toHaveBeenCalledTimes(1);
    change(false);
    expect(fake.track.enabled).toBe(false);
  });

  it("closes when the gateway reports the call closed", async () => {
    const fake = fakeRtc();
    const call = await startCall(fakeApi(), fake.rtc, () => {});
    call.handleGatewayEvent({
      type: "call",
      callId: "live_1",
      state: "closed",
      reason: "control_lost",
    });
    expect(call.phase).toBe("closed");
    expect(fake.peer.close).toHaveBeenCalled();
  });

  it("ends the gateway's session when setup fails after the offer was answered", async () => {
    const fake = fakeRtc();
    fake.peer.setRemoteDescription = async () => {
      throw new Error("bad answer");
    };
    const api = fakeApi();
    const stop = vi.fn();
    const rtc = { ...fake.rtc, inputMute: { observe: () => stop, set: (value: boolean) => value } };
    await expect(startCall(api, rtc, () => {})).rejects.toThrow("bad answer");
    expect(stop).toHaveBeenCalledTimes(1);
    expect(api.endCall).toHaveBeenCalledWith("live_1");
    expect(fake.peer.close).toHaveBeenCalled();
  });

  it("replaces a microphone that goes away, once, without renegotiating", async () => {
    const fake = fakeRtc();
    let ended: (() => void) | undefined;
    const lost = {
      kind: "audio",
      enabled: true,
      stop: vi.fn(),
      addEventListener: (_type: string, listener: () => void) => (ended = listener),
    };
    const replacement = { kind: "audio", enabled: true, stop: vi.fn() };
    const replaceTrack = vi.fn(async () => {});
    let opened = 0;
    fake.rtc.getUserMedia = async () => {
      opened += 1;
      const track = opened === 1 ? lost : replacement;
      return { getTracks: () => [track], getAudioTracks: () => [track] };
    };
    fake.peer.addTrack = vi.fn(() => ({ replaceTrack }));
    const events: CallEvent[] = [];
    const call = await startCall(fakeApi(), fake.rtc, (e) => events.push(e));
    call.mute(true);
    ended!();
    await vi.waitFor(() => expect(replaceTrack).toHaveBeenCalledWith(replacement));
    expect(replacement.enabled).toBe(false);
    expect(events.some((e) => e.type === "notice")).toBe(false);
  });

  it("closes the new microphone when the call ends while it is being swapped in", async () => {
    const fake = fakeRtc();
    let ended: (() => void) | undefined;
    const lost = {
      kind: "audio",
      enabled: true,
      stop: vi.fn(),
      addEventListener: (_type: string, listener: () => void) => (ended = listener),
    };
    const replacement = { kind: "audio", enabled: true, stop: vi.fn() };
    let swapped: (() => void) | undefined;
    const replaceTrack = vi.fn(() => new Promise<void>((resolve) => (swapped = resolve)));
    let opened = 0;
    fake.rtc.getUserMedia = async () => {
      opened += 1;
      const track = opened === 1 ? lost : replacement;
      return { getTracks: () => [track], getAudioTracks: () => [track] };
    };
    fake.peer.addTrack = vi.fn(() => ({ replaceTrack }));
    const call = await startCall(fakeApi(), fake.rtc, () => {});
    ended!();
    await vi.waitFor(() => expect(replaceTrack).toHaveBeenCalled());
    call.handleGatewayEvent({ type: "call", callId: "live_1", state: "closed", reason: "ended" });
    expect(call.phase).toBe("closed");
    expect(replacement.stop).not.toHaveBeenCalled();
    swapped!();
    await vi.waitFor(() => expect(replacement.stop).toHaveBeenCalled());
  });

  it("says so when the microphone cannot be replaced", async () => {
    const fake = fakeRtc();
    let ended: (() => void) | undefined;
    const lost = {
      kind: "audio",
      enabled: true,
      stop: vi.fn(),
      addEventListener: (_type: string, listener: () => void) => (ended = listener),
    };
    let opened = 0;
    fake.rtc.getUserMedia = async () => {
      opened += 1;
      if (opened > 1) throw Object.assign(new Error("none"), { name: "NotFoundError" });
      return { getTracks: () => [lost], getAudioTracks: () => [lost] };
    };
    fake.peer.addTrack = vi.fn(() => ({ replaceTrack: vi.fn() }));
    const events: CallEvent[] = [];
    const call = await startCall(fakeApi(), fake.rtc, (e) => events.push(e));
    ended!();
    await vi.waitFor(() =>
      expect(events).toContainEqual({ type: "notice", code: "microphone_lost" }),
    );
    expect(call.phase).not.toBe("closed");
  });

  it("reports a blocked microphone", async () => {
    await expect(
      startCall(fakeApi(), fakeRtc({ denied: true }).rtc, () => {}),
    ).rejects.toMatchObject({ code: "microphone_denied" });
    expect(new HarkError("network", "x")).toBeInstanceOf(Error);
  });
});

describe("nextCaptions", async () => {
  const { nextCaptions } = await import("../src/react.ts");
  it("updates the open line and starts a new one per speaker", () => {
    let lines = nextCaptions([], { role: "user", text: "Start", final: false });
    lines = nextCaptions(lines, { role: "user", text: "Start a thread", final: false });
    lines = nextCaptions(lines, { role: "user", text: "Start a thread", final: true });
    lines = nextCaptions(lines, { role: "assistant", text: "On it", final: false });
    expect(lines).toEqual([
      { role: "user", text: "Start a thread", closed: true },
      { role: "assistant", text: "On it", closed: false },
    ]);
    lines = nextCaptions(lines, { role: "user", text: "Thanks", final: false });
    expect(lines.map((line) => line.text)).toEqual(["On it", "Thanks"]);
  });
});
