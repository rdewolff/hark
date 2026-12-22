import { randomBytes } from "node:crypto";
import type { HubEvent } from "@hark/core/wire";

import { ENTER_THREAD, LEAVE_THREAD } from "./focus.ts";
import { createSession, type LiveEndpoint, type LiveEvent, LiveSocket } from "./live.ts";
import { log } from "./log.ts";
import { backendPrompt, livePrompt, threadPrompt } from "./prompts.ts";
import { RELAY_AUDIO, RELAY_TIMING, RelayLink } from "./relay.ts";
import type { Config, Turn } from "./state.ts";
import type { McpCallResult } from "./t3.ts";
import { type BackendTool, CallGate, type ToolPolicy, ToolRunner, truncate } from "./tools.ts";
import { TurnBuilder } from "./turns.ts";

export type CallState = "connecting" | "active" | "standby" | "closing" | "closed";

/** How the call's audio travels: client ↔ OpenAI over WebRTC, or through the gateway (relay). */
export type CallTransport = "webrtc" | "relay";

export interface CallSummary {
  callId: string;
  startedAt: string;
  seconds: number;
  reason: string | null;
  confirmed: boolean;
  /** Announcements that never reached the session; the gateway keeps them for later. */
  unsent: string[];
}

export interface CallDeps {
  endpoint: LiveEndpoint;
  config: Config;
  tools: BackendTool[];
  /** The backend's tools while the call is inside a thread. */
  threadTools: BackendTool[];
  policy: ToolPolicy;
  input: LiveInputMessage[];
  safetyId?: string;
  fetchImpl?: typeof fetch;
  callTool: (name: string, args: Record<string, unknown>) => Promise<McpCallResult>;
  onState: (
    callId: string,
    state: CallState,
    detail?: { reason?: string; seconds?: number },
  ) => void;
  /** The session is running; anything to say can be said now. */
  onStarted: (call: { announce: (text: string) => void }) => void;
  onTurn: (turn: Turn) => void;
  /** The backend enters a thread, or leaves it (`null`); resolves with what it is told. */
  onMove: (call: CallSession, threadId: string | null) => Promise<string>;
  /** OpenAI refused, after the fact, the settings of the thread the call is inside. */
  onThreadRefused: (call: CallSession) => void;
  onToolActivity: (name: string, state: "running" | "done" | "failed") => void;
  onToolResult: (name: string, args: Record<string, unknown>, result: McpCallResult) => void;
  onNotice: (level: "info" | "warning" | "error", text: string) => void;
  onAuthExpired: () => void;
  onClosed: (summary: CallSummary) => void;
  /** Whether a watched thread is still running; a call in standby stays open while one is. */
  hasRunningWork: () => boolean;
  /** Overridable for tests. */
  timing?: Partial<typeof DEFAULT_TIMING>;
  relayTiming?: Partial<typeof RELAY_TIMING>;
}

export const DEFAULT_TIMING = {
  goodbyeMs: 4_500,
  closeTimeoutMs: 15_000,
  reattachBaseMs: 200,
  reattachAttempts: 5,
  /** How long OpenAI has to take new settings; it does not wait for them to be validated. */
  moveMs: 5_000,
};

export interface LiveInputMessage {
  type: "message";
  role: "developer" | "user" | "assistant";
  content: Array<{ type: "input_text" | "output_text"; text: string }>;
}

/** About 500 tokens, the documented limit for one context append. */
export const APPEND_CHARS = 1_600;
/** Event ids of the settings sent when the call enters or leaves a thread. */
const MOVE_PREFIX = "hark_move_";

export function sessionConfig(
  config: Config,
  tools: BackendTool[],
  input: LiveInputMessage[],
  transport: CallTransport = "webrtc",
): Record<string, unknown> {
  const { instructions } = config;
  return {
    model: config.live.model,
    instructions: livePrompt("Hark", instructions.base, instructions.live),
    audio:
      transport === "relay"
        ? {
            // Only a WebSocket names its format; WebRTC negotiates one.
            format: { type: "audio/pcm", rate: RELAY_AUDIO.rate },
            output: { voice: config.live.voice },
          }
        : { output: { voice: config.live.voice } },
    input,
    // Standby is documented for WebRTC sessions only, and `session.start` on a WebSocket has no
    // such fields: a relay call's standby is the gateway's own (see `CallSession.heard`).
    ...(transport === "webrtc"
      ? { wake_policy: { type: "speech" }, idle_timeout_s: config.live.idleTimeoutS }
      : {}),
    delegation: {
      type: "responses",
      responses: {
        model: config.backend.model,
        instructions: backendPrompt(instructions.base, instructions.backend),
        reasoning: { effort: config.backend.reasoningEffort },
        tools,
        tool_choice: "auto",
        parallel_tool_calls: true,
        ...(config.backend.serviceTier === "auto"
          ? {}
          : { service_tier: config.backend.serviceTier }),
      },
    },
  };
}

/** A change of the backend's settings that OpenAI has not acknowledged yet. */
interface Move {
  eventId: string;
  taken: () => void;
  failed: (reason: string) => void;
}

interface PendingResponse {
  responseId: string | null;
  /** The thread the call was inside when the request began: its calls act there, even if the call
   * has moved on since. */
  threadId: string | null;
  /** Where the rest of the request goes on: the same, unless this response itself moved the call. */
  next: string | null;
  calls: Array<{ callId: string; output: Promise<string> }>;
}

/** A response the gateway asked for and that has not begun, with the thread it is for. */
interface AskedResponse {
  eventId: string;
  /** The delegation it goes on with; `null` for a text typed in the app, which opens its own. */
  delegationId: string | null;
  threadId: string | null;
}

const FINISHED = new Set(["response.completed", "response.done", "response.incomplete"]);
const ABANDONED = new Set(["response.failed", "response.cancelled"]);

/** One voice call, from session creation to `session.closed`. */
export class CallSession {
  readonly callId: string;
  readonly transport: CallTransport;
  readonly startedAt = new Date().toISOString();
  state: CallState = "connecting";

  /** The sideband of a WebRTC call, or a relay call's own socket to OpenAI. */
  private control: LiveSocket | undefined;
  /** A relay call's client: its stream of frames and its microphone. */
  private readonly relay: RelayLink | undefined;
  private muted = false;
  private readonly timing: typeof DEFAULT_TIMING;
  private readonly runner: ToolRunner;
  private readonly turns: TurnBuilder;
  private readonly seen = new Set<string>();
  private readonly pending = new Map<string, PendingResponse>();
  private readonly asked: AskedResponse[] = [];
  /** Events waiting for a connection; `keep` is what is left to say if there never is one. */
  private readonly outbox: Array<{ event: Record<string, unknown>; keep?: string }> = [];
  private readonly gate = new CallGate();
  /** The thread the call is inside, from the moment OpenAI runs the backend with its settings. */
  private threadId: string | null = null;
  private moving: Move | undefined;
  /** The settings now in use, by the id of the event that set them; unset for the first ones. */
  private settings: string | undefined;
  private seconds = 0;
  private sessionStarted = false;
  private startedAtMs = Date.now();
  private closing = false;
  private finalized = false;
  private reattaching = false;
  private closeWaiter: (() => void) | undefined;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private standbyTimer: ReturnType<typeof setTimeout> | undefined;
  private quietTimer: ReturnType<typeof setTimeout> | undefined;

  private readonly deps: CallDeps;

  private constructor(deps: CallDeps, sessionId: string, socket?: LiveSocket) {
    this.deps = deps;
    this.callId = sessionId;
    this.transport = socket ? "relay" : "webrtc";
    this.timing = { ...DEFAULT_TIMING, ...deps.timing };
    if (socket) {
      this.control = socket;
      this.relay = new RelayLink({
        onAudio: (chunk) => this.forwardAudio(chunk),
        onLost: () => void this.close("connection_lost"),
        ...(deps.relayTiming ? { timing: deps.relayTiming } : {}),
      });
    }
    this.turns = new TurnBuilder(
      (turn) => deps.onTurn(turn),
      (role) => this.gate.turn(role),
    );
    this.runner = new ToolRunner(deps.policy, {
      callTool: deps.callTool,
      // A yes counts only as a new user turn after the voice asked: never the tail of the request
      // that was refused, and never the model retrying on its own.
      gate: this.gate,
      onMove: (threadId) => deps.onMove(this, threadId),
      onEndCall: () => this.later(this.timing.goodbyeMs, () => void this.close("ended_by_voice")),
      onActivity: deps.onToolActivity,
      onResult: deps.onToolResult,
      onAuthExpired: () => {
        deps.onAuthExpired();
        this.later(this.timing.goodbyeMs, () => void this.close("t3_auth_expired"));
      },
    });
  }

  /** Creates the Live session from the client's offer and starts attaching the sideband. */
  static async start(
    deps: CallDeps,
    offerSdp: string,
  ): Promise<{ call: CallSession; sdp: string }> {
    const created = await createSession(
      deps.endpoint,
      sessionConfig(deps.config, deps.tools, deps.input),
      offerSdp,
      {
        ...(deps.safetyId ? { safetyId: deps.safetyId } : {}),
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      },
    );
    const call = new CallSession(deps, created.sessionId);
    log.info(`call ${call.callId} created`);
    call.armCallLimit();
    void call.attach(0);
    return { call, sdp: created.sdp };
  }

  /**
   * Starts a relay call on OpenAI's WebSocket, which carries the audio and is also the call's
   * control connection: OpenAI's guide says to use the primary socket for events and commands when
   * it streams the audio, so there is no sideband. Resolves once the session has started.
   */
  static async startRelay(deps: CallDeps): Promise<CallSession> {
    let call: CallSession | undefined;
    // Events up to `session.started` arrive before the call exists; it handles them first.
    const early: LiveEvent[] = [];
    let closed: [number, string] | undefined;
    const { socket, sessionId } = await LiveSocket.start(
      deps.endpoint,
      sessionConfig(deps.config, deps.tools, deps.input, "relay"),
      {
        onEvent: (event) => {
          if (call) call.handle(event);
          else early.push(event);
        },
        onClose: (code, reason) => {
          if (call) call.onControlClosed(code, reason);
          else closed = [code, reason];
        },
      },
      deps.safetyId ? { safetyId: deps.safetyId } : {},
    );
    call = new CallSession(deps, sessionId, socket);
    log.info(`call ${call.callId} created (relay)`);
    call.armCallLimit();
    for (const event of early) call.handle(event);
    if (closed) call.onControlClosed(...closed);
    return call;
  }

  private later(ms: number, run: () => void): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      run();
    }, ms);
    this.timers.add(timer);
    return timer;
  }

  private cancel(timer: ReturnType<typeof setTimeout> | undefined): void {
    if (!timer) return;
    clearTimeout(timer);
    this.timers.delete(timer);
  }

  private async attach(attempt: number): Promise<void> {
    if (this.finalized) return;
    try {
      this.control = await LiveSocket.attach(this.deps.endpoint, this.callId, {
        onEvent: (event) => this.handle(event),
        onClose: (code, reason) => this.onControlClosed(code, reason),
      });
      this.reattaching = false;
      if (this.finalized) {
        this.control.close();
        return;
      }
      for (const { event } of this.outbox.splice(0)) this.control.send(event);
    } catch (error) {
      if (attempt + 1 < this.timing.reattachAttempts && !this.finalized) {
        await new Promise((resolve) =>
          this.later(this.timing.reattachBaseMs * 2 ** attempt, () => resolve(undefined)),
        );
        return this.attach(attempt + 1);
      }
      log.warn(`call ${this.callId}: control connection lost: ${(error as Error).message}`);
      this.deps.onNotice(
        "error",
        "Lost the control connection to the voice session, so T3 Code can't be reached from this call. Hanging up.",
      );
      this.finalize("control_lost", false);
    }
  }

  private onControlClosed(code: number, reason: string): void {
    if (this.finalized) return;
    if (this.closing) {
      // OpenAI closes the socket after session.closed; anything else is an unconfirmed end.
      this.finalize("closed", false);
      return;
    }
    if (this.relay) {
      // The socket carried the audio as well: there is no session left to reattach to.
      log.warn(`call ${this.callId}: OpenAI's socket closed (${code} ${reason})`);
      this.finalize("connection_lost", false);
      return;
    }
    log.warn(`call ${this.callId}: sideband closed (${code} ${reason}); reattaching`);
    if (this.reattaching) return;
    this.reattaching = true;
    void this.attach(0);
  }

  private send(event: Record<string, unknown>, keep?: string): void {
    if (this.control?.send(event)) return;
    this.outbox.push({ event, ...(keep ? { keep } : {}) });
  }

  private eventId(prefix: string): string {
    return `hark_${prefix}_${randomBytes(5).toString("hex")}`;
  }

  // -------------------------------------------------------------------------
  // Events from the session

  /** Exposed for tests; production events arrive through the control connection. */
  handle(event: LiveEvent): void {
    if (event.event_id) {
      if (this.seen.has(event.event_id)) return; // attach replays the last 3 seconds
      this.seen.add(event.event_id);
      if (this.seen.size > 5_000) this.seen.delete(this.seen.values().next().value as string);
    }
    this.relay?.session(event);
    const now = Date.now();
    switch (event.type) {
      case "session.started":
        if (!this.sessionStarted) {
          this.sessionStarted = true;
          this.startedAtMs = now;
          if (this.relay) {
            // A WebSocket session listens from the start.
            this.setState("active");
            this.armQuiet();
          } else {
            // With `wake_policy: speech` the session waits in standby until the user speaks.
            this.setState("standby");
          }
          this.deps.onStarted(this);
          this.recheckStandby();
        }
        return;
      case "session.resumed":
        this.clearStandbyTimer();
        this.setState("active");
        return;
      case "session.paused":
        this.setState("standby");
        this.recheckStandby();
        return;
      case "session.input_transcript.delta":
        if (typeof event.delta === "string") this.turns.push("user", event.delta, now);
        this.heard();
        return;
      case "session.output_transcript.delta":
        if (typeof event.delta === "string") this.turns.push("assistant", event.delta, now);
        this.heard();
        return;
      case "session.usage.updated": {
        const seconds = (event.usage as { seconds?: unknown } | undefined)?.seconds;
        if (typeof seconds === "number") this.seconds = seconds;
        return;
      }
      case "session.updated":
        if (this.moving && event.client_event_id === this.moving.eventId) this.moving.taken();
        return;
      case "response.event":
        this.handleBackend(
          String(event.delegation_id ?? ""),
          (event.event ?? {}) as LiveEvent,
          event.client_event_id,
        );
        return;
      case "error":
        this.handleError(event);
        return;
      case "session.closed": {
        const usage = (event.usage as { seconds?: unknown } | undefined)?.seconds;
        if (typeof usage === "number") this.seconds = usage;
        this.finalize(typeof event.reason === "string" ? event.reason : "closed", true);
        return;
      }
      default:
        return;
    }
  }

  /**
   * A response begins. A request often takes several (find the thread, then write to it), and the
   * user may enter or leave a thread in between: the ones that follow stay with the thread of the
   * first. OpenAI names the command that asked for a response, or else its delegation.
   */
  private begin(delegationId: string, responseId: string | null, askedBy?: unknown) {
    let at = this.asked.findIndex((asked) => asked.eventId === askedBy);
    if (at < 0) at = this.asked.findIndex((asked) => asked.delegationId === delegationId);
    const asked = at < 0 ? undefined : this.asked.splice(at, 1)[0];
    const threadId = asked ? asked.threadId : this.threadId;
    const record: PendingResponse = { responseId, threadId, next: threadId, calls: [] };
    this.pending.set(delegationId, record);
    return record;
  }

  private handleBackend(delegationId: string, inner: LiveEvent, askedBy?: unknown): void {
    switch (inner.type) {
      case "response.created": {
        const response = inner.response as { id?: string } | undefined;
        this.begin(delegationId, response?.id ?? null, askedBy);
        return;
      }
      case "response.output_item.done": {
        const item = inner.item as
          | { type?: string; call_id?: string; name?: string; arguments?: string }
          | undefined;
        if (item?.type !== "function_call" || !item.call_id || !item.name) return;
        const record = this.pending.get(delegationId) ?? this.begin(delegationId, null, askedBy);
        if (record.calls.some((call) => call.callId === item.call_id)) return;
        log.debug(`call ${this.callId}: ${item.name}(${truncate(item.arguments ?? "", 200)})`);
        const { name } = item;
        const run = this.runner.run(
          { callId: item.call_id, name, arguments: item.arguments ?? "{}" },
          record.threadId,
          this.threadId,
        );
        record.calls.push({
          callId: item.call_id,
          output: run.then((output) => {
            // Read as the move ends: the user may move again before the other calls are done.
            if (name === ENTER_THREAD) record.next = this.threadId;
            if (name === LEAVE_THREAD) record.next = null;
            return output;
          }),
        });
        return;
      }
      default:
        if (FINISHED.has(inner.type) || ABANDONED.has(inner.type)) {
          const record = this.pending.get(delegationId);
          this.pending.delete(delegationId);
          // Calls of a cancelled response may already have run: their results still go back, so
          // the backend knows, but the cancelled response is not resumed.
          if (record?.calls.length)
            void this.answer(delegationId, record, FINISHED.has(inner.type));
        }
        return;
    }
  }

  /** Every pending function result goes back, then one `response.create` resumes the backend. */
  private async answer(
    delegationId: string,
    record: PendingResponse,
    resume: boolean,
  ): Promise<void> {
    const outputs = await Promise.all(
      record.calls.map(async (call) => ({ callId: call.callId, output: await call.output })),
    );
    if (this.closing || this.finalized) return;
    for (const { callId, output } of outputs) {
      this.send({
        type: "response.item.create",
        event_id: this.eventId("out"),
        item: { type: "function_call_output", call_id: callId, output },
      });
    }
    if (!resume) return;
    this.askResponse("cont", delegationId, record.next);
  }

  private askResponse(prefix: string, delegationId: string | null, threadId: string | null): void {
    const eventId = this.eventId(prefix);
    this.asked.push({ eventId, delegationId, threadId });
    this.send({ type: "response.create", event_id: eventId });
  }

  private handleError(event: LiveEvent): void {
    const error = (event.error ?? {}) as {
      code?: string | null;
      message?: string;
      client_event_id?: string;
    };
    log.warn(`call ${this.callId}: ${error.code ?? "error"}: ${error.message ?? ""}`);
    const refused = this.asked.findIndex((asked) => asked.eventId === error.client_event_id);
    if (refused >= 0) this.asked.splice(refused, 1);
    if (this.moving && error.client_event_id === this.moving.eventId) {
      this.moving.failed(
        `OpenAI refused to switch the call: ${error.message ?? "no reason given"}`,
      );
      return;
    }
    if (error.code === "responses_validation_failed") {
      // OpenAI checks new settings after it takes them, and keeps them even when they are refused.
      if (error.client_event_id?.startsWith(MOVE_PREFIX)) {
        if (error.client_event_id !== this.settings) return; // already replaced
        if (this.threadId !== null) {
          this.deps.onThreadRefused(this);
          return;
        }
      }
      const early = Date.now() - this.startedAtMs < 20_000;
      this.deps.onNotice(
        "error",
        `OpenAI rejected the backend configuration: ${error.message ?? "unknown reason"}`,
      );
      if (early) void this.close("configuration_rejected");
    }
  }

  private setState(state: CallState): void {
    if (this.state === state || this.state === "closing" || this.state === "closed") return;
    this.state = state;
    this.emitState(state);
  }

  /** A relay client reads its call's state on its own stream, as other clients do on SSE. */
  private emitState(state: CallState, detail?: { reason?: string; seconds?: number }): void {
    this.deps.onState(this.callId, state, detail);
    this.relay?.hub({ type: "call", callId: this.callId, state, ...detail });
  }

  // -------------------------------------------------------------------------
  // A relay call's standby. GPT-Live documents standby for WebRTC only, so a relay session is
  // billed as active throughout. The gateway still marks the call standby after `idleTimeoutS`
  // without a transcript either way, and tells the client with the events a WebRTC client would
  // get, so that the standby close (§5.7) ends a relay call left open as it ends any other.

  private heard(): void {
    if (!this.relay || this.closing) return;
    if (this.state === "standby") {
      this.clearStandbyTimer();
      this.setState("active");
      this.relay.session({ type: "session.resumed", event_id: this.eventId("resumed") });
    }
    this.armQuiet();
  }

  private armQuiet(): void {
    this.cancel(this.quietTimer);
    this.quietTimer = this.later(this.deps.config.live.idleTimeoutS * 1_000, () => {
      this.quietTimer = undefined;
      if (this.closing) return;
      this.setState("standby");
      this.relay?.session({ type: "session.paused", event_id: this.eventId("paused") });
      this.recheckStandby();
    });
  }

  // -------------------------------------------------------------------------
  // Commands from the gateway and the client

  /**
   * Something the voice should say: a thread finished, asked something, or failed. `keep` is how to
   * put it in a later call, when it cannot be said in this one.
   */
  announce(text: string, keep = text): void {
    if (this.closing || this.finalized) return;
    this.send(
      {
        type: "session.commentary.append",
        event_id: this.eventId("say"),
        delegation_id: null,
        content: truncate(text, APPEND_CHARS),
      },
      keep,
    );
  }

  /** How the voice must behave from now on. Only words of Hark's own: never a thread's text. */
  instruct(text: string): void {
    if (this.closing || this.finalized) return;
    this.send({
      type: "session.instructions.append",
      event_id: this.eventId("rule"),
      delegation_id: null,
      content: text,
    });
  }

  /**
   * Gives the backend the instructions and tools for one thread, or for all of them (`null`).
   * Resolves once OpenAI has taken them; if it does not, the call stays where it was. One move at a
   * time: the gateway queues them.
   */
  setThread(threadId: string | null): Promise<void> {
    if (!this.sessionStarted) return Promise.reject(new Error("The call is still connecting."));
    if (this.closing || this.finalized) return Promise.reject(new Error("The call is ending."));
    return new Promise((resolve, reject) => {
      const eventId = this.configure(threadId);
      const settle = () => {
        this.cancel(timer);
        this.moving = undefined;
      };
      const failed = (reason: string) => {
        settle();
        // OpenAI may still take them, or keep settings it refused: put back the ones in use.
        if (!this.closing) this.settings = this.configure(this.threadId);
        reject(new Error(reason));
      };
      const timer = this.later(this.timing.moveMs, () =>
        failed("OpenAI did not switch the call in time. Try again."),
      );
      this.moving = {
        eventId,
        taken: () => {
          settle();
          this.threadId = threadId;
          this.settings = eventId;
          resolve();
        },
        failed,
      };
    });
  }

  private configure(threadId: string | null): string {
    const { base, backend } = this.deps.config.instructions;
    const eventId = this.eventId("move");
    this.send({
      type: "session.update",
      event_id: eventId,
      session: {
        delegation: {
          type: "responses",
          responses:
            threadId === null
              ? { instructions: backendPrompt(base, backend), tools: this.deps.tools }
              : { instructions: threadPrompt(base, backend), tools: this.deps.threadTools },
        },
      },
    });
    return eventId;
  }

  /** Text typed in the app goes to the backend as the user's message, and to the voice as context. */
  sendText(text: string): void {
    if (this.closing || this.finalized) throw new Error("The call is ending.");
    const now = Date.now();
    this.turns.flush();
    this.gate.turn("user");
    this.deps.onTurn({ role: "user", text, at: new Date(now).toISOString() });
    this.send({
      type: "session.thinking.append",
      event_id: this.eventId("typed"),
      delegation_id: null,
      content: truncate(`The user typed in the app: ${text}`, APPEND_CHARS),
    });
    this.send({
      type: "response.item.create",
      event_id: this.eventId("text"),
      item: { type: "message", role: "user", content: [{ type: "input_text", text }] },
    });
    this.askResponse("run", null, this.threadId);
  }

  /** A relay client's stream of frames, opening with the call's state; it replaces the one before. */
  relayStream(): ReadableStream<Uint8Array> {
    if (!this.relay) throw new Error("Not a relay call.");
    return this.relay.attach({ type: "call", callId: this.callId, state: this.state });
  }

  /** A chunk of a relay client's microphone, numbered from 0; false if its number is refused. */
  relayAudio(seq: number, chunk: Uint8Array): boolean {
    return this.relay?.audio(seq, chunk) ?? true;
  }

  /** Gateway events a relay client gets on its stream: tool activity and notices. */
  relayHub(event: HubEvent): void {
    this.relay?.hub(event);
  }

  /**
   * Mutes a relay call's microphone at OpenAI, and stops sending it at all: what the user says
   * while muted does not leave the gateway.
   */
  mute(muted: boolean): void {
    if (this.closing || this.finalized) return;
    this.muted = muted;
    this.send({
      type: muted ? "session.input_audio.mute" : "session.input_audio.unmute",
      event_id: this.eventId("mute"),
    });
  }

  private forwardAudio(chunk: Uint8Array): void {
    if (this.muted || this.closing || this.finalized) return;
    // Audio is never queued for a later socket: late speech is worse than lost speech.
    this.control?.send({
      type: "session.input_audio.append",
      audio: Buffer.from(chunk).toString("base64"),
    });
  }

  /** Called by the gateway when watched threads change, so standby can close an idle call. */
  recheckStandby(): void {
    if (this.state !== "standby" || !this.sessionStarted || this.closing) return;
    if (this.deps.hasRunningWork()) {
      this.clearStandbyTimer();
      return;
    }
    if (this.standbyTimer) return;
    this.standbyTimer = this.later(this.deps.config.limits.standbyCloseMinutes * 60_000, () => {
      this.standbyTimer = undefined;
      this.goodbye(
        "standby_timeout",
        "Nothing has happened for a while, so I'm hanging up. Call again whenever you need me.",
      );
    });
  }

  private clearStandbyTimer(): void {
    this.cancel(this.standbyTimer);
    this.standbyTimer = undefined;
  }

  private armCallLimit(): void {
    const minutes = this.deps.config.limits.maxCallMinutes;
    this.later(minutes * 60_000, () =>
      this.goodbye(
        "max_duration",
        `This call reached its ${minutes}-minute limit, so I'm hanging up. Call again any time.`,
      ),
    );
  }

  private goodbye(reason: string, text: string): void {
    // Not an update worth keeping if it is never said, so it does not go through announce().
    this.send({
      type: "session.commentary.append",
      event_id: this.eventId("bye"),
      delegation_id: null,
      content: text,
    });
    this.later(this.timing.goodbyeMs, () => void this.close(reason));
  }

  /** Graceful close: `session.close`, then wait for `session.closed` to confirm final usage. */
  async close(reason: string): Promise<void> {
    if (this.closing || this.finalized) return;
    this.closing = true;
    this.moving?.failed("The call is ending.");
    this.state = "closing";
    this.emitState("closing", { reason });
    log.info(`call ${this.callId}: closing (${reason})`);
    if (!this.control?.send({ type: "session.close", event_id: this.eventId("close") })) {
      this.finalize(reason, false);
      return;
    }
    await new Promise<void>((resolve) => {
      this.closeWaiter = resolve;
      this.later(this.timing.closeTimeoutMs, () => {
        log.warn(`call ${this.callId}: no session.closed within ${this.timing.closeTimeoutMs} ms`);
        this.finalize(reason, false);
      });
    });
  }

  private finalize(reason: string, confirmed: boolean): void {
    if (this.finalized) return;
    this.finalized = true;
    this.closing = true;
    this.moving?.failed("The call ended.");
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.turns.flush();
    this.control?.close();
    this.state = "closed";
    const unsent = this.outbox.flatMap(({ keep }) => (keep ? [keep] : []));
    this.outbox.length = 0;
    const summary: CallSummary = {
      callId: this.callId,
      startedAt: this.startedAt,
      seconds: this.seconds,
      reason,
      confirmed,
      unsent,
    };
    log.info(
      `call ${this.callId}: closed (${reason}, ${this.seconds}s, ${confirmed ? "confirmed" : "unconfirmed"})`,
    );
    this.emitState("closed", { reason, seconds: this.seconds });
    // The relay client's stream ends after this call's `closed` event.
    this.relay?.end();
    this.deps.onClosed(summary);
    this.closeWaiter?.();
  }

  get isOpen(): boolean {
    return !this.finalized;
  }
}
