import { HarkError, type HarkApi } from "./api.ts";
import type { HubEvent } from "./wire.ts";

/*
 * WebRTC typed structurally, so the browser's implementation and react-native-webrtc both fit
 * without either platform's type definitions leaking into this package.
 */
export interface TrackLike {
  kind: string;
  enabled: boolean;
  readonly readyState?: string;
  stop(): void;
  /** Where present, `ended` fires when the device goes away (a headset unplugged). */
  addEventListener?(type: "ended", listener: () => void): void;
}
/** What `addTrack` returns; where it can swap tracks, a lost microphone is replaced in place. */
export interface SenderLike {
  replaceTrack?(track: TrackLike | null): Promise<void>;
}
export interface MediaStreamLike {
  getTracks(): TrackLike[];
  getAudioTracks(): TrackLike[];
}
export interface DataChannelLike {
  readonly readyState: string;
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
}
export interface StatsReportLike {
  forEach(callback: (report: Record<string, unknown>) => void): void;
}
export interface PeerLike {
  readonly localDescription: { sdp: string } | null;
  readonly iceGatheringState: string;
  readonly connectionState?: string;
  addTrack(track: TrackLike, stream: MediaStreamLike): unknown;
  createDataChannel(label: string): DataChannelLike;
  createOffer(options?: Record<string, unknown>): Promise<{ type: string; sdp?: string }>;
  setLocalDescription(description: { type: string; sdp?: string }): Promise<void>;
  setRemoteDescription(description: { type: "answer"; sdp: string }): Promise<void>;
  addEventListener(type: string, listener: (event: any) => void): void;
  removeEventListener(type: string, listener: (event: any) => void): void;
  getStats(): Promise<StatsReportLike>;
  close(): void;
}

export interface Rtc {
  /** Optional platform input mute control, scoped to the lifetime of the microphone. */
  inputMute?: {
    observe(changed: (muted: boolean) => void): () => void;
    /** Returns the effective mute state. */
    set(muted: boolean): boolean;
  };
  createPeer(): PeerLike;
  getUserMedia(): Promise<MediaStreamLike>;
  /** Plays the voice. Browsers route it to an audio element; React Native plays remote tracks itself. */
  playRemote?(stream: MediaStreamLike): () => void;
  /** Optional level meter (0–1) for a stream; without it, levels come from WebRTC stats. */
  meter?(stream: MediaStreamLike): { read(): number; stop(): void };
}

export type CallPhase = "connecting" | "standby" | "listening" | "speaking" | "working" | "closed";

export type CallEvent =
  | { type: "phase"; phase: CallPhase; reason?: string }
  | { type: "caption"; role: "user" | "assistant"; text: string; final: boolean }
  | { type: "mute"; muted: boolean }
  | { type: "notice"; code: "microphone_lost" };

export interface Call {
  readonly callId: string;
  readonly phase: CallPhase;
  mute(muted: boolean): void;
  readonly muted: boolean;
  sendText(text: string): Promise<void>;
  hangUp(): Promise<void>;
  /** Smoothed microphone and voice levels, 0–1. */
  levels(): { mic: number; voice: number };
  /** Feed gateway events in, so a call the gateway ended closes here too. */
  handleGatewayEvent(event: HubEvent): void;
}

const ICE_TIMEOUT_MS = 10_000;
const CLOSE_TIMEOUT_MS = 15_000;
const SPEAKING_HOLD_MS = 700;
const WORKING_HOLD_MS = 1_500;
/** No T3 tool call runs this long (the gateway times them out at 30 s). */
const TOOLS_QUIET_MS = 45_000;

/** Attack/release smoothing for the orb: 40 ms rising, 200 ms falling. */
export function smooth(previous: number, target: number, dtMs: number): number {
  const tau = target > previous ? 40 : 200;
  return previous + (target - previous) * (1 - Math.exp(-dtMs / tau));
}

function waitForIce(peer: PeerLike): Promise<void> {
  if (peer.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      // Proceed with the candidates gathered so far rather than failing outright.
      if (peer.localDescription?.sdp) resolve();
      else reject(new HarkError("webrtc", "Timed out while preparing the connection."));
    }, ICE_TIMEOUT_MS);
    const onState = () => {
      if (peer.iceGatheringState === "complete") done();
    };
    const onCandidate = (event: { candidate?: unknown }) => {
      if (!event.candidate) done();
    };
    const done = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      clearTimeout(timer);
      peer.removeEventListener("icegatheringstatechange", onState);
      peer.removeEventListener("icecandidate", onCandidate);
    };
    peer.addEventListener("icegatheringstatechange", onState);
    peer.addEventListener("icecandidate", onCandidate);
  });
}

export async function startCall(
  api: HarkApi,
  rtc: Rtc,
  onEvent: (event: CallEvent) => void,
): Promise<Call> {
  let microphone: MediaStreamLike;
  try {
    microphone = await rtc.getUserMedia();
  } catch (error) {
    const name = (error as { name?: string }).name;
    throw new HarkError(
      name === "NotAllowedError" || name === "SecurityError" ? "microphone_denied" : "webrtc",
      error instanceof Error ? error.message : "The microphone could not be opened.",
    );
  }

  const peer = rtc.createPeer();
  let stopPlayback: (() => void) | undefined;
  let remote: MediaStreamLike | undefined;
  let micMeter: ReturnType<NonNullable<Rtc["meter"]>> | undefined;
  let voiceMeter: ReturnType<NonNullable<Rtc["meter"]>> | undefined;

  peer.addEventListener("track", (event: { streams?: MediaStreamLike[] }) => {
    const stream = event.streams?.[0];
    if (!stream || stream === remote) return;
    remote = stream;
    stopPlayback?.();
    stopPlayback = rtc.playRemote?.(stream);
    voiceMeter?.stop();
    voiceMeter = rtc.meter?.(stream);
  });
  micMeter = rtc.meter?.(microphone);
  let muted = false;
  let disposed = false;
  // A microphone that goes away mid-call (a headset unplugged) is replaced by the default one,
  // once, without renegotiating. Where the platform cannot, nothing changes.
  const watchTrack = (track: TrackLike, sender: SenderLike | undefined) => {
    let replaced = false;
    track.addEventListener?.("ended", () => {
      if (disposed || replaced || !sender?.replaceTrack) return;
      replaced = true;
      void (async () => {
        let next: MediaStreamLike | undefined;
        const release = () => {
          for (const t of next?.getTracks() ?? []) t.stop();
        };
        try {
          next = await rtc.getUserMedia();
          const nextTrack = next.getAudioTracks()[0];
          if (!nextTrack) throw new Error("no microphone");
          if (disposed) return release();
          nextTrack.enabled = !muted;
          await sender.replaceTrack!(nextTrack);
          // The call ended while the track was being replaced: `dispose` stopped only the old one.
          if (disposed) return release();
          microphone = next;
          // Mute may have changed during the replacement, when it could only reach the old track.
          nextTrack.enabled = !muted;
          micMeter?.stop();
          micMeter = rtc.meter?.(next);
          watchTrack(nextTrack, sender);
        } catch {
          release();
          if (!disposed) onEvent({ type: "notice", code: "microphone_lost" });
        }
      })();
    });
  };
  for (const track of microphone.getAudioTracks())
    watchTrack(track, peer.addTrack(track, microphone) as SenderLike | undefined);

  // The event channel must exist before the offer is created.
  const channel = peer.createDataChannel("oai-events");
  const state = new CallStateMachine(onEvent);
  let closedResolve: (() => void) | undefined;
  const closed = new Promise<void>((resolve) => (closedResolve = resolve));

  let callId = "";
  const levelState = { mic: 0, voice: 0, at: Date.now() };
  let levelTimer: ReturnType<typeof setInterval> | undefined;

  let stopObservingMute: (() => void) | undefined;
  const applyMute = (next: boolean) => {
    if (disposed || muted === next) return;
    muted = next;
    for (const track of microphone.getAudioTracks()) track.enabled = !next;
    onEvent({ type: "mute", muted });
  };

  const dispose = (reason?: string) => {
    if (disposed) return;
    disposed = true;
    if (levelTimer) clearInterval(levelTimer);
    for (const track of microphone.getTracks()) track.stop();
    micMeter?.stop();
    voiceMeter?.stop();
    stopPlayback?.();
    try {
      channel.close();
    } catch {
      // already closed
    }
    peer.close();
    stopObservingMute?.();
    state.close(reason);
    closedResolve?.();
  };

  channel.addEventListener("message", (event) => {
    if (typeof event.data !== "string") return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(event.data) as Record<string, unknown>;
    } catch {
      return;
    }
    state.handle(parsed);
    if (parsed.type === "session.closed")
      dispose(typeof parsed.reason === "string" ? parsed.reason : undefined);
  });
  channel.addEventListener("close", () => {
    if (!disposed && state.started) dispose("disconnected");
  });
  peer.addEventListener("connectionstatechange", () => {
    if (peer.connectionState === "failed") dispose("connection_failed");
  });

  try {
    stopObservingMute = rtc.inputMute?.observe(applyMute);
    const offer = await peer.createOffer();
    await peer.setLocalDescription(offer);
    await waitForIce(peer);
    const sdp = peer.localDescription?.sdp;
    if (!sdp) throw new HarkError("webrtc", "The connection offer is missing.");
    const answer = await api.createCall(sdp);
    callId = answer.callId;
    await peer.setRemoteDescription({ type: "answer", sdp: answer.sdp });
    // The connection can fail while the answer is applied; that ends the call before it starts.
    if (disposed)
      throw new HarkError("webrtc", "The connection failed while the call was starting.");
  } catch (error) {
    dispose("failed");
    // The gateway already opened a session for this offer: end it rather than leave it running.
    if (callId) void api.endCall(callId).catch(() => undefined);
    throw error;
  }

  // Levels: an injected meter when available, else WebRTC stats.
  levelTimer = setInterval(async () => {
    const now = Date.now();
    const dt = now - levelState.at;
    levelState.at = now;
    let mic = micMeter?.read();
    let voice = voiceMeter?.read();
    if (mic === undefined || voice === undefined) {
      try {
        const stats = await peer.getStats();
        stats.forEach((report) => {
          if (
            mic === undefined &&
            report.type === "media-source" &&
            report.kind === "audio" &&
            typeof report.audioLevel === "number"
          )
            mic = report.audioLevel;
          if (
            voice === undefined &&
            report.type === "inbound-rtp" &&
            report.kind === "audio" &&
            typeof report.audioLevel === "number"
          )
            voice = report.audioLevel;
        });
      } catch {
        // stats unavailable while closing
      }
    }
    levelState.mic = smooth(levelState.mic, muted ? 0 : Math.min(1, (mic ?? 0) * 1.6), dt);
    levelState.voice = smooth(levelState.voice, Math.min(1, (voice ?? 0) * 1.6), dt);
  }, 50);

  return {
    get callId() {
      return callId;
    },
    get phase() {
      return state.phase;
    },
    get muted() {
      return muted;
    },
    mute(next: boolean) {
      if (disposed) return;
      const effective = rtc.inputMute?.set(next);
      // A failed platform write must never open a microphone the user wanted muted.
      applyMute(next || effective === true);
    },
    sendText: (text: string) => api.sendText(callId, text),
    async hangUp() {
      if (disposed) return;
      try {
        await api.endCall(callId);
      } catch {
        // The gateway is unreachable: close the session over the data channel instead.
        if (channel.readyState === "open") channel.send(JSON.stringify({ type: "session.close" }));
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<void>(
        (resolve) => (timer = setTimeout(resolve, CLOSE_TIMEOUT_MS)),
      );
      await Promise.race([closed, timeout]);
      clearTimeout(timer);
      dispose("hung_up");
    },
    levels: () => ({ mic: levelState.mic, voice: levelState.voice }),
    handleGatewayEvent(event: HubEvent) {
      if (event.type === "call" && event.callId === callId && event.state === "closed")
        dispose(event.reason);
      if (event.type === "call" && event.callId === callId && event.state === "standby")
        state.handle({ type: "session.paused" });
      if (event.type === "call" && event.callId === callId && event.state === "active")
        state.handle({ type: "session.resumed" });
      if (event.type === "tool") state.tool(event.state);
    },
  };
}

/**
 * Turns session events into what the UI shows: one phase, and captions per speaker.
 * Exported for tests.
 */
export class CallStateMachine {
  phase: CallPhase = "connecting";
  started = false;
  private ready: "standby" | "listening" = "standby";
  private speakingUntil = 0;
  private readonly working = new Set<string>();
  private tools = 0;
  private toolsTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private captionRole: "user" | "assistant" | undefined;
  private captionText = "";
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly releases = new Map<string, ReturnType<typeof setTimeout>>();

  private readonly emit: (event: CallEvent) => void;
  private readonly now: () => number;

  constructor(emit: (event: CallEvent) => void, now: () => number = Date.now) {
    this.emit = emit;
    this.now = now;
  }

  handle(event: Record<string, unknown>): void {
    if (this.closed) return;
    switch (event.type) {
      case "session.started":
        this.started = true;
        break;
      case "session.resumed":
        this.ready = "listening";
        break;
      case "session.paused":
        this.ready = "standby";
        break;
      case "session.input_transcript.delta":
        this.ready = "listening";
        this.caption("user", String(event.delta ?? ""));
        break;
      case "session.output_transcript.delta":
        this.ready = "listening";
        this.speakingUntil = this.now() + SPEAKING_HOLD_MS;
        this.caption("assistant", String(event.delta ?? ""));
        this.schedule(SPEAKING_HOLD_MS + 10);
        break;
      case "session.delegation.created": {
        const delegation = event.delegation as { id?: string } | undefined;
        if (delegation?.id) this.busy(delegation.id);
        break;
      }
      case "response.event": {
        const inner = (event.event ?? {}) as { type?: string };
        const id = String(event.delegation_id ?? "");
        if (inner.type === "response.created") this.busy(id);
        else if (
          inner.type &&
          /^response\.(completed|done|failed|incomplete|cancelled)$/.test(inner.type)
        )
          this.release(id);
        break;
      }
      default:
        return;
    }
    this.update();
  }

  /**
   * Tool activity reported by the gateway also counts as working. A missed "done" (the event
   * stream reconnecting) must not leave the call looking busy, so the count resets after a quiet
   * spell.
   */
  tool(state: "running" | "done" | "failed"): void {
    this.tools = Math.max(0, this.tools + (state === "running" ? 1 : -1));
    if (this.toolsTimer) clearTimeout(this.toolsTimer);
    this.toolsTimer = this.tools
      ? setTimeout(() => {
          this.tools = 0;
          this.update();
        }, TOOLS_QUIET_MS)
      : undefined;
    this.update();
  }

  close(reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    for (const timer of this.releases.values()) clearTimeout(timer);
    if (this.toolsTimer) clearTimeout(this.toolsTimer);
    this.phase = "closed";
    this.emit({ type: "phase", phase: "closed", ...(reason ? { reason } : {}) });
  }

  private busy(id: string): void {
    const pending = this.releases.get(id);
    if (pending) clearTimeout(pending);
    this.releases.delete(id);
    this.working.add(id);
  }

  /** A finished response may be followed by its continuation, so leaving "working" waits a moment. */
  private release(id: string): void {
    const pending = this.releases.get(id);
    if (pending) clearTimeout(pending);
    this.releases.set(
      id,
      setTimeout(() => {
        this.releases.delete(id);
        this.working.delete(id);
        this.update();
      }, WORKING_HOLD_MS),
    );
  }

  private caption(role: "user" | "assistant", delta: string): void {
    if (this.captionRole !== role) {
      if (this.captionRole && this.captionText.trim())
        this.emit({
          type: "caption",
          role: this.captionRole,
          text: this.captionText.trim(),
          final: true,
        });
      this.captionRole = role;
      this.captionText = "";
    }
    this.captionText += delta;
    this.emit({ type: "caption", role, text: this.captionText.trim(), final: false });
  }

  private schedule(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.update(), ms);
  }

  private update(): void {
    if (this.closed) return;
    let next: CallPhase;
    if (!this.started) next = "connecting";
    else if (this.now() < this.speakingUntil) next = "speaking";
    else if (this.working.size > 0 || this.tools > 0) next = "working";
    else next = this.ready;
    if (next !== this.phase) {
      this.phase = next;
      this.emit({ type: "phase", phase: next });
    }
  }
}
