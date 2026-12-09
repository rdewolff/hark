import { randomBytes } from "node:crypto";

import { createSession, type LiveEndpoint, type LiveEvent, Sideband } from "./live.ts";
import { log } from "./log.ts";
import { backendPrompt, livePrompt } from "./prompts.ts";
import type { Config, Turn } from "./state.ts";
import type { McpCallResult } from "./t3.ts";
import { type BackendTool, CallGate, type ToolPolicy, ToolRunner, truncate } from "./tools.ts";
import { TurnBuilder } from "./turns.ts";

export type CallState = "connecting" | "active" | "standby" | "closing" | "closed";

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
  onToolActivity: (name: string, state: "running" | "done" | "failed") => void;
  onToolResult: (name: string, args: Record<string, unknown>, result: McpCallResult) => void;
  onNotice: (level: "info" | "warning" | "error", text: string) => void;
  onAuthExpired: () => void;
  onClosed: (summary: CallSummary) => void;
  /** Whether a watched thread is still running; a call in standby stays open while one is. */
  hasRunningWork: () => boolean;
  /** Overridable for tests. */
  timing?: Partial<typeof DEFAULT_TIMING>;
}

export const DEFAULT_TIMING = {
  goodbyeMs: 4_500,
  closeTimeoutMs: 15_000,
  reattachBaseMs: 200,
  reattachAttempts: 5,
};

export interface LiveInputMessage {
  type: "message";
  role: "developer" | "user" | "assistant";
  content: Array<{ type: "input_text" | "output_text"; text: string }>;
}

/** About 500 tokens, the documented limit for one context append. */
const APPEND_CHARS = 1_600;
/** Event ids of announcements worth keeping if they are never sent. */
const ANNOUNCE_PREFIX = "hark_say_";

export function sessionConfig(
  config: Config,
  tools: BackendTool[],
  input: LiveInputMessage[],
): Record<string, unknown> {
  return {
    model: config.live.model,
    instructions: livePrompt("Hark", config.instructions.live),
    audio: { output: { voice: config.live.voice } },
    input,
    wake_policy: { type: "speech" },
    idle_timeout_s: config.live.idleTimeoutS,
    delegation: {
      type: "responses",
      responses: {
        model: config.backend.model,
        instructions: backendPrompt(config.instructions.backend),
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

interface PendingResponse {
  responseId: string | null;
  calls: Array<{ callId: string; output: Promise<string> }>;
}

const FINISHED = new Set(["response.completed", "response.done", "response.incomplete"]);
const ABANDONED = new Set(["response.failed", "response.cancelled"]);

/** One voice call, from session creation to `session.closed`. */
export class CallSession {
  readonly callId: string;
  readonly answerSdp: string;
  readonly startedAt = new Date().toISOString();
  state: CallState = "connecting";

  private sideband: Sideband | undefined;
  private readonly timing: typeof DEFAULT_TIMING;
  private readonly runner: ToolRunner;
  private readonly turns: TurnBuilder;
  private readonly seen = new Set<string>();
  private readonly pending = new Map<string, PendingResponse>();
  private readonly outbox: Array<Record<string, unknown>> = [];
  /** When the latest user turn and voice turn began, for the confirm gate. */
  private userTurnAt = 0;
  private voiceTurnAt = 0;
  private seconds = 0;
  private sessionStarted = false;
  private startedAtMs = Date.now();
  private closing = false;
  private finalized = false;
  private reattaching = false;
  private closeWaiter: (() => void) | undefined;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private standbyTimer: ReturnType<typeof setTimeout> | undefined;

  private readonly deps: CallDeps;

  private constructor(deps: CallDeps, sessionId: string, answer: string) {
    this.deps = deps;
    this.callId = sessionId;
    this.answerSdp = answer;
    this.timing = { ...DEFAULT_TIMING, ...deps.timing };
    this.turns = new TurnBuilder(
      (turn) => deps.onTurn(turn),
      (role, at) => {
        if (role === "user") this.userTurnAt = at;
        else this.voiceTurnAt = at;
      },
    );
    this.runner = new ToolRunner(deps.policy, {
      callTool: deps.callTool,
      // A yes counts only as a new user turn after the voice asked: never the tail of the request
      // that was refused, and never the model retrying on its own.
      gate: new CallGate((at) => this.voiceTurnAt > at && this.userTurnAt > this.voiceTurnAt),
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
  static async start(deps: CallDeps, offerSdp: string): Promise<CallSession> {
    const created = await createSession(
      deps.endpoint,
      sessionConfig(deps.config, deps.tools, deps.input),
      offerSdp,
      {
        ...(deps.safetyId ? { safetyId: deps.safetyId } : {}),
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      },
    );
    const call = new CallSession(deps, created.sessionId, created.sdp);
    log.info(`call ${call.callId} created`);
    call.armCallLimit();
    void call.attach(0);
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

  private async attach(attempt: number): Promise<void> {
    if (this.finalized) return;
    try {
      this.sideband = await Sideband.connect(this.deps.endpoint, this.callId, {
        onEvent: (event) => this.handle(event),
        onClose: (code, reason) => this.onSidebandClosed(code, reason),
      });
      this.reattaching = false;
      if (this.finalized) {
        this.sideband.close();
        return;
      }
      for (const event of this.outbox.splice(0)) this.sideband.send(event);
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

  private onSidebandClosed(code: number, reason: string): void {
    if (this.finalized) return;
    if (this.closing) {
      // OpenAI closes the socket after session.closed; anything else is an unconfirmed end.
      this.finalize("closed", false);
      return;
    }
    log.warn(`call ${this.callId}: sideband closed (${code} ${reason}); reattaching`);
    if (this.reattaching) return;
    this.reattaching = true;
    void this.attach(0);
  }

  private send(event: Record<string, unknown>): void {
    if (this.sideband?.send(event)) return;
    this.outbox.push(event);
  }

  private eventId(prefix: string): string {
    return `hark_${prefix}_${randomBytes(5).toString("hex")}`;
  }

  // -------------------------------------------------------------------------
  // Events from the session

  /** Exposed for tests; production events arrive through the sideband. */
  handle(event: LiveEvent): void {
    if (event.event_id) {
      if (this.seen.has(event.event_id)) return; // attach replays the last 3 seconds
      this.seen.add(event.event_id);
      if (this.seen.size > 5_000) this.seen.delete(this.seen.values().next().value as string);
    }
    const now = Date.now();
    switch (event.type) {
      case "session.started":
        if (!this.sessionStarted) {
          this.sessionStarted = true;
          this.startedAtMs = now;
          // With `wake_policy: speech` the session waits in standby until the user speaks.
          this.setState("standby");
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
        return;
      case "session.output_transcript.delta":
        if (typeof event.delta === "string") this.turns.push("assistant", event.delta, now);
        return;
      case "session.usage.updated": {
        const seconds = (event.usage as { seconds?: unknown } | undefined)?.seconds;
        if (typeof seconds === "number") this.seconds = seconds;
        return;
      }
      case "response.event":
        this.handleBackend(String(event.delegation_id ?? ""), (event.event ?? {}) as LiveEvent);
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

  private handleBackend(delegationId: string, inner: LiveEvent): void {
    switch (inner.type) {
      case "response.created": {
        const response = inner.response as { id?: string } | undefined;
        this.pending.set(delegationId, { responseId: response?.id ?? null, calls: [] });
        return;
      }
      case "response.output_item.done": {
        const item = inner.item as
          | { type?: string; call_id?: string; name?: string; arguments?: string }
          | undefined;
        if (item?.type !== "function_call" || !item.call_id || !item.name) return;
        let record = this.pending.get(delegationId);
        if (!record) {
          record = { responseId: null, calls: [] };
          this.pending.set(delegationId, record);
        }
        if (record.calls.some((call) => call.callId === item.call_id)) return;
        log.debug(`call ${this.callId}: ${item.name}(${truncate(item.arguments ?? "", 200)})`);
        record.calls.push({
          callId: item.call_id,
          output: this.runner.run({
            callId: item.call_id,
            name: item.name,
            arguments: item.arguments ?? "{}",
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
          if (record?.calls.length) void this.answer(record, FINISHED.has(inner.type));
        }
        return;
    }
  }

  /** Every pending function result goes back, then one `response.create` resumes the backend. */
  private async answer(record: PendingResponse, resume: boolean): Promise<void> {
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
    if (resume) this.send({ type: "response.create", event_id: this.eventId("cont") });
  }

  private handleError(event: LiveEvent): void {
    const error = (event.error ?? {}) as {
      code?: string | null;
      message?: string;
      client_event_id?: string;
    };
    log.warn(`call ${this.callId}: ${error.code ?? "error"}: ${error.message ?? ""}`);
    if (error.code === "responses_validation_failed") {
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
    this.deps.onState(this.callId, state);
  }

  // -------------------------------------------------------------------------
  // Commands from the gateway and the client

  /** Something the voice should say: a thread finished, asked something, or failed. */
  announce(text: string): void {
    if (this.closing || this.finalized) return;
    this.send({
      type: "session.commentary.append",
      event_id: this.eventId("say"),
      delegation_id: null,
      content: truncate(text, APPEND_CHARS),
    });
  }

  /** Text typed in the app goes to the backend as the user's message, and to the voice as context. */
  sendText(text: string): void {
    if (this.closing || this.finalized) throw new Error("The call is ending.");
    const now = Date.now();
    this.turns.flush();
    this.userTurnAt = now;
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
    this.send({ type: "response.create", event_id: this.eventId("run") });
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
    if (!this.standbyTimer) return;
    clearTimeout(this.standbyTimer);
    this.timers.delete(this.standbyTimer);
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
    this.state = "closing";
    this.deps.onState(this.callId, "closing", { reason });
    log.info(`call ${this.callId}: closing (${reason})`);
    if (!this.sideband?.send({ type: "session.close", event_id: this.eventId("close") })) {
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
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.turns.flush();
    this.sideband?.close();
    this.state = "closed";
    const unsent = this.outbox
      .filter((event) => String(event.event_id ?? "").startsWith(ANNOUNCE_PREFIX))
      .map((event) => String(event.content));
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
    this.deps.onState(this.callId, "closed", { reason, seconds: this.seconds });
    this.deps.onClosed(summary);
    this.closeWaiter?.();
  }

  get isOpen(): boolean {
    return !this.finalized;
  }
}
