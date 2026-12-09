import { type HubEvent, RELAY_FRAME, type RelayAudio } from "@hark/core/wire";

import type { LiveEvent } from "./live.ts";

/**
 * The client's side of a relay call (experimental). A client without WebRTC (the watch, which
 * watchOS limits to plain HTTP(S)) gets the call as one long response of frames
 * (`GET /v1/calls/:id/stream`) and sends its microphone in short numbered chunks
 * (`POST /v1/calls/:id/audio`). The gateway passes the audio to and from OpenAI's WebSocket in
 * memory; none of it is stored or logged.
 */

export const RELAY_AUDIO: RelayAudio = { format: "pcm16", rate: 16000 };
/** 16-bit mono at 16 kHz. */
const BYTES_PER_MS = 32;
/** A client's chunk: 20 ms to 1 s of audio. */
export const RELAY_CHUNK = { minBytes: 20 * BYTES_PER_MS, maxBytes: 1_000 * BYTES_PER_MS };

export const RELAY_TIMING = {
  /** A keepalive frame after this long with nothing else sent. */
  keepaliveMs: 5_000,
  /** A call with no stream attached for this long ends (`connection_lost`). */
  livenessMs: 20_000,
  /** How long a missing chunk is waited for before the ones after it go on without it. */
  reorderMs: 300,
  /** The voice counts as having stopped once none of its audio came for this long. */
  voiceGapMs: 300,
  /** How long after the user was last heard their speech can still interrupt the voice. */
  interruptMs: 1_000,
};

/** About 15 seconds of audio, kept for a client that is away or reads too slowly. */
const BACKLOG_BYTES = 512 * 1024;
/** Chunks waiting behind a gap. A client that races this far ahead skips the gap at once. */
const MAX_PENDING_CHUNKS = 64;
/**
 * How far ahead of the next chunk due a number may be. Past it the chunk is refused: taken, it
 * would make every chunk after the true next one "older" and silence the microphone for good.
 */
export const MAX_CHUNKS_AHEAD = 1_000;

export function frame(type: number, payload?: Uint8Array): Uint8Array {
  const length = payload?.length ?? 0;
  const out = Buffer.allocUnsafe(5 + length);
  out.writeUInt8(type, 0);
  out.writeUInt32BE(length, 1);
  if (payload) out.set(payload, 5);
  return out;
}

const jsonFrame = (type: number, value: unknown) =>
  frame(type, Buffer.from(JSON.stringify(value), "utf8"));

/** Session events a relay client gets, besides the voice's audio, which has frames of its own. */
const SESSION_EVENTS = new Set([
  "session.started",
  "session.paused",
  "session.resumed",
  "session.input_transcript.delta",
  "session.output_transcript.delta",
  "session.delegation.created",
  "session.input_audio.muted",
  "session.input_audio.unmuted",
  "session.closed",
  "error",
]);
/** A backend response's lifecycle, which a client shows as "working". */
const RESPONSE_EVENTS = new Set([
  "response.created",
  "response.completed",
  "response.done",
  "response.failed",
  "response.incomplete",
  "response.cancelled",
]);

/**
 * A session event as a relay client gets it, or `null` for one it does not. `session.started` and
 * a backend response's events keep only their ids: in full they repeat the session's whole
 * configuration, prompts and tool schemas included, hundreds of kilobytes a watch has no use for.
 */
export function relayView(event: LiveEvent): Record<string, unknown> | null {
  if (event.type === "session.started") {
    const id = (event.session as { id?: unknown } | undefined)?.id;
    return { type: event.type, event_id: event.event_id, session: { id } };
  }
  if (event.type === "response.event") {
    const inner = (event.event ?? {}) as {
      type?: unknown;
      response?: { id?: unknown; status?: unknown };
    };
    if (typeof inner.type !== "string" || !RESPONSE_EVENTS.has(inner.type)) return null;
    return {
      type: event.type,
      event_id: event.event_id,
      delegation_id: event.delegation_id,
      event: {
        type: inner.type,
        ...(inner.response
          ? { response: { id: inner.response.id, status: inner.response.status } }
          : {}),
      },
    };
  }
  return SESSION_EVENTS.has(event.type) ? event : null;
}

/**
 * Puts a client's audio chunks back in order. A chunk older than one already forwarded is dropped;
 * a missing one is waited for `waitMs`, then the chunks after it go on without it.
 */
export class AudioSequencer {
  private next = 0;
  private readonly pending = new Map<number, Uint8Array>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private waitingFor = -1;
  private readonly forward: (chunk: Uint8Array) => void;
  private readonly waitMs: number;

  constructor(forward: (chunk: Uint8Array) => void, waitMs: number) {
    this.forward = forward;
    this.waitMs = waitMs;
  }

  /** False for a number too far ahead, which is refused; a late or repeated one is just dropped. */
  push(seq: number, chunk: Uint8Array): boolean {
    if (seq - this.next > MAX_CHUNKS_AHEAD) return false;
    if (seq < this.next || this.pending.has(seq)) return true;
    this.pending.set(seq, chunk);
    this.drain();
    return true;
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pending.clear();
  }

  private drain(): void {
    for (let chunk = this.pending.get(this.next); chunk; chunk = this.pending.get(this.next)) {
      this.pending.delete(this.next);
      this.next += 1;
      this.forward(chunk);
    }
    if (!this.pending.size) {
      clearTimeout(this.timer);
      this.timer = undefined;
      return;
    }
    if (this.pending.size > MAX_PENDING_CHUNKS) {
      this.skip();
      return;
    }
    // Each missing chunk gets its own wait, counted from when it became the next one due.
    if (this.timer && this.waitingFor === this.next) return;
    clearTimeout(this.timer);
    this.waitingFor = this.next;
    this.timer = setTimeout(() => this.skip(), this.waitMs);
  }

  private skip(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.next = Math.min(...this.pending.keys());
    this.drain();
  }
}

export interface RelayLinkDeps {
  /** A chunk of the client's microphone, in sequence order. */
  onAudio: (chunk: Uint8Array) => void;
  /** No stream has been attached for `livenessMs`. */
  onLost: () => void;
  timing?: Partial<typeof RELAY_TIMING>;
}

/** The client's stream of frames and its audio, for one relay call. */
export class RelayLink {
  private stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  /** Frames for a client that has no stream attached, kept for the next one. */
  private backlog: Uint8Array[] = [];
  private backlogBytes = 0;
  private ended = false;
  private keepaliveTimer: ReturnType<typeof setTimeout> | undefined;
  private livenessTimer: ReturnType<typeof setTimeout> | undefined;
  private interruptTimer: ReturnType<typeof setTimeout> | undefined;
  /** When the client will have played the voice's audio sent so far, as far as the gateway knows. */
  private playedBy = 0;
  private lastVoiceAt = 0;
  private userHeardAt = 0;
  private readonly sequencer: AudioSequencer;
  private readonly timing: typeof RELAY_TIMING;
  private readonly deps: RelayLinkDeps;

  constructor(deps: RelayLinkDeps) {
    this.deps = deps;
    this.timing = { ...RELAY_TIMING, ...deps.timing };
    this.sequencer = new AudioSequencer(deps.onAudio, this.timing.reorderMs);
    this.armLiveness();
  }

  /**
   * A stream for the client. It replaces the one before, which ends. It opens with `state`, the
   * call's state now, then the backlog: a connection that died without closing still counted as
   * attached, so what was sent to it is lost, and the new one must not start from a stale state.
   */
  attach(state: HubEvent): ReadableStream<Uint8Array> {
    this.closeStream();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>(
      {
        start: (c) => {
          controller = c;
        },
        cancel: () => {
          // The client went away (or was replaced, which already detached it).
          if (this.stream !== controller) return;
          this.stream = undefined;
          clearTimeout(this.keepaliveTimer);
          this.armLiveness();
        },
      },
      // Counted in bytes, so `desiredSize` says how much the client has not read yet.
      { highWaterMark: 0, size: (chunk) => chunk.byteLength },
    );
    if (this.ended) {
      controller.close();
      return stream;
    }
    this.stream = controller;
    clearTimeout(this.livenessTimer);
    controller.enqueue(jsonFrame(RELAY_FRAME.hub, state));
    for (const kept of this.backlog) controller.enqueue(kept);
    this.backlog = [];
    this.backlogBytes = 0;
    this.armKeepalive();
    return stream;
  }

  /** A session event: the voice to play, or one the client shows. */
  session(event: LiveEvent): void {
    if (event.type === "session.output_audio.delta") {
      if (typeof event.delta === "string") this.voice(Buffer.from(event.delta, "base64"));
      return;
    }
    if (event.type === "session.input_transcript.delta") {
      this.userHeardAt = Date.now();
      this.checkInterrupt();
    }
    const view = relayView(event);
    if (view) this.push(jsonFrame(RELAY_FRAME.session, view));
  }

  /** A gateway event for the client: this call's state, tool activity, notices. */
  hub(event: HubEvent): void {
    this.push(jsonFrame(RELAY_FRAME.hub, event));
  }

  /** A chunk of the client's microphone, numbered by the client; false if its number is refused. */
  audio(seq: number, chunk: Uint8Array): boolean {
    return this.ended || this.sequencer.push(seq, chunk);
  }

  /** The call is over: what was queued still reaches the client, then its stream ends. */
  end(): void {
    if (this.ended) return;
    this.ended = true;
    this.sequencer.stop();
    clearTimeout(this.keepaliveTimer);
    clearTimeout(this.livenessTimer);
    clearTimeout(this.interruptTimer);
    this.backlog = [];
    this.closeStream();
  }

  private voice(pcm: Uint8Array): void {
    const now = Date.now();
    this.lastVoiceAt = now;
    this.playedBy = Math.max(this.playedBy, now) + pcm.length / BYTES_PER_MS;
    this.push(frame(RELAY_FRAME.audio, pcm), true);
  }

  /**
   * GPT-Live's WebSocket transport has no event for "the user interrupted": the voice just stops
   * sending audio, and what the client has queued would play on over the user. So when the user is
   * heard, the voice has sent nothing for `voiceGapMs` and the client still has audio to play, the
   * client is told to drop it. While the voice keeps sending, the user's speech is overlap (a
   * backchannel), not an interruption; a look `voiceGapMs` later catches a voice that then stops.
   */
  private checkInterrupt(): void {
    clearTimeout(this.interruptTimer);
    this.interruptTimer = undefined;
    const now = Date.now();
    if (this.ended || this.playedBy <= now || now - this.userHeardAt > this.timing.interruptMs)
      return;
    const quiet = now - this.lastVoiceAt;
    if (quiet < this.timing.voiceGapMs) {
      this.interruptTimer = setTimeout(() => this.checkInterrupt(), this.timing.voiceGapMs - quiet);
      return;
    }
    this.playedBy = now;
    // The voice still waiting here never reaches the client.
    this.backlog = this.backlog.filter((kept) => kept[0] !== RELAY_FRAME.audio);
    this.backlogBytes = this.backlog.reduce((sum, kept) => sum + kept.length, 0);
    this.push(frame(RELAY_FRAME.flush));
  }

  private push(bytes: Uint8Array, voice = false): void {
    if (this.ended) return;
    const stream = this.stream;
    if (stream) {
      // A client that stopped reading loses the voice, not the events.
      if (voice && (stream.desiredSize ?? 0) < -BACKLOG_BYTES) return;
      stream.enqueue(bytes);
      this.armKeepalive();
      return;
    }
    this.backlog.push(bytes);
    this.backlogBytes += bytes.length;
    // Over the limit, the oldest audio goes first: the events are small and all matter.
    while (this.backlogBytes > BACKLOG_BYTES) {
      const oldest = this.backlog.findIndex((kept) => kept[0] === RELAY_FRAME.audio);
      if (oldest < 0) break;
      this.backlogBytes -= this.backlog[oldest]!.length;
      this.backlog.splice(oldest, 1);
    }
  }

  private armKeepalive(): void {
    clearTimeout(this.keepaliveTimer);
    this.keepaliveTimer = setTimeout(
      () => this.push(frame(RELAY_FRAME.keepalive)),
      this.timing.keepaliveMs,
    );
  }

  private armLiveness(): void {
    clearTimeout(this.livenessTimer);
    if (!this.ended)
      this.livenessTimer = setTimeout(() => this.deps.onLost(), this.timing.livenessMs);
  }

  private closeStream(): void {
    const stream = this.stream;
    this.stream = undefined;
    clearTimeout(this.keepaliveTimer);
    try {
      stream?.close();
    } catch {
      // already cancelled by the client
    }
  }
}
