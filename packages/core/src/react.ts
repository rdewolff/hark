import { useCallback, useEffect, useRef, useState } from "react";

import {
  type Audience,
  describeError,
  describeNotice,
  type HarkApi,
  HarkError,
  SETUP_NOTICES,
} from "./api.ts";
import { type Call, type CallPhase, type Rtc, startCall } from "./call.ts";
import type { GatewaySnapshot, HubEvent, InboxItem, ThreadCard, ThreadFocus } from "./wire.ts";

/** React bindings shared by the web and mobile apps. Platform pieces are passed in. */

export interface Notice {
  id: number;
  level: "info" | "warning" | "error";
  text: string;
}

export type Connection = "connecting" | "connected" | "reconnecting";

export interface GatewayOptions {
  onUnauthorized: () => void;
  /** True in the desktop app's own window: it shows setup instead of the setup notices. */
  app?: boolean;
}

/** Who reads this client's messages (see `Audience`). */
export function audienceFor(app: boolean, snapshot: GatewaySnapshot | null): Audience {
  if (app) return "app";
  return snapshot?.host === "app" ? "app-remote" : "cli";
}

/** The state snapshot, live events and notices for a paired device. */
export function useGateway(api: HarkApi, options: GatewayOptions) {
  const [snapshot, setSnapshot] = useState<GatewaySnapshot | null>(null);
  const [threads, setThreads] = useState<ThreadCard[]>([]);
  const [inbox, setInbox] = useState<InboxItem[]>([]);
  /** The thread the call is inside; `undefined` on a gateway that cannot enter one. */
  const [focus, setFocus] = useState<ThreadFocus | null | undefined>(undefined);
  const [notices, setNotices] = useState<Notice[]>([]);
  const [connection, setConnection] = useState<Connection>("connecting");
  const [toolActivity, setToolActivity] = useState<string | null>(null);
  const listeners = useRef(new Set<(event: HubEvent) => void>());
  const noticeId = useRef(0);
  const onUnauthorized = useRef(options.onUnauthorized);
  onUnauthorized.current = options.onUnauthorized;
  const app = options.app ?? false;
  const audience = audienceFor(app, snapshot);
  const audienceRef = useRef(audience);
  audienceRef.current = audience;

  const notify = useCallback((level: Notice["level"], text: string) => {
    setNotices((current) =>
      current.some((n) => n.text === text)
        ? current
        : [...current.slice(-2), { id: ++noticeId.current, level, text }],
    );
  }, []);
  const dismiss = useCallback(
    (id: number) => setNotices((current) => current.filter((n) => n.id !== id)),
    [],
  );

  /** The last read of the state failed: it is read again once the event stream connects. */
  const missed = useRef(false);
  const refresh = useCallback(async () => {
    try {
      const state = await api.state();
      missed.current = false;
      setSnapshot(state);
      setThreads(state.threads);
      setInbox(state.inbox);
      setFocus(state.focus);
      const reader = audienceFor(app, state);
      // The app's window shows setup instead of these.
      if (reader !== "app") {
        if (!state.environment.signedIn) notify("error", SETUP_NOTICES.notSignedIn[reader]);
        if (!state.voiceConfigured) notify("warning", SETUP_NOTICES.noKey[reader]);
      }
    } catch (error) {
      missed.current = true;
      if (error instanceof HarkError && error.code === "unauthorized") onUnauthorized.current();
      else notify("error", describeError(error, audienceRef.current));
    }
  }, [api, notify, app]);

  useEffect(() => {
    void refresh();
    const stop = api.subscribe(
      (event) => {
        if (event.type === "threads") setThreads(event.threads);
        else if (event.type === "inbox") setInbox(event.inbox);
        else if (event.type === "focus") setFocus(event.focus);
        else if (event.type === "notice")
          notify(event.level, describeNotice(event.code, audienceRef.current, event.text));
        else if (event.type === "tool")
          setToolActivity(event.state === "running" ? event.name : null);
        for (const listener of listeners.current) listener(event);
      },
      (status) => {
        if (status === "unauthorized") {
          onUnauthorized.current();
          return;
        }
        setConnection(status);
        if (status === "connected" && missed.current) void refresh();
      },
    );
    return stop;
  }, [api, notify, refresh]);

  const onEvent = useCallback((listener: (event: HubEvent) => void) => {
    listeners.current.add(listener);
    return () => {
      listeners.current.delete(listener);
    };
  }, []);

  return {
    api,
    audience,
    snapshot,
    threads,
    inbox,
    focus,
    notices,
    notify,
    dismiss,
    connection,
    toolActivity,
    onEvent,
    refresh,
  };
}

export type GatewayState = ReturnType<typeof useGateway>;

export interface Caption {
  role: "user" | "assistant";
  text: string;
  /** The speaker changed, so this line is complete. */
  closed: boolean;
}

/** Updates the line being spoken, or starts a new one; keeps the last two. */
export function nextCaptions(
  current: Caption[],
  event: { role: Caption["role"]; text: string; final: boolean },
): Caption[] {
  const last = current.at(-1);
  const open = last && last.role === event.role && !last.closed;
  const line = { role: event.role, text: event.text, closed: event.final };
  return (open ? [...current.slice(0, -1), line] : [...current, line]).slice(-2);
}

/** Why a call ended, for the reasons worth telling the user about. */
export const CLOSE_MESSAGES: Record<string, string> = {
  replaced: "This call was replaced by a call from another device.",
  revoked: "This device was unpaired, so the call ended.",
  standby_timeout: "Hung up after a quiet while.",
  max_duration: "Hung up at the call time limit.",
  control_lost: "Lost the connection to T3 Code. Call again.",
  connection_lost: "The connection dropped. Call again.",
  connection_failed: "The connection failed. Check the network and call again.",
  disconnected: "The connection dropped. Call again.",
  t3_auth_expired: "T3 Code sign-in expired. Run `hark login` on the host.",
  configuration_rejected: "OpenAI rejected the call setup. See the gateway log.",
  content: "The call was ended by OpenAI's safety filter.",
  expired: "The call reached OpenAI's session limit.",
};

/** Why a call ended, worded for the reader; `undefined` for reasons not worth a notice. */
export function closeMessage(reason: string, audience: Audience): string | undefined {
  if (audience !== "cli") {
    if (reason === "t3_auth_expired") return describeNotice("t3_auth_expired", audience, "");
    if (reason === "configuration_rejected")
      return audience === "app"
        ? "OpenAI rejected the call setup. See the log (Settings → About)."
        : "OpenAI rejected the call setup. See the log in Hark on the computer.";
  }
  return CLOSE_MESSAGES[reason];
}

export const MICROPHONE_LOST = "The microphone was disconnected. Plug it back in, or hang up.";

export interface CallHooks {
  /** Runs before the microphone opens (mobile: audio routing, background service). */
  beforeStart?: () => Promise<void> | void;
  /** Runs once the call is over, however it ended. */
  afterEnd?: () => void;
}

/** One voice call at a time, with what the UI needs to draw it. */
export function useCall(gateway: GatewayState, rtc: Rtc, hooks: CallHooks = {}) {
  const [phase, setPhase] = useState<CallPhase | "idle">("idle");
  const [captions, setCaptions] = useState<Caption[]>([]);
  const [muted, setMuted] = useState(false);
  const [ending, setEnding] = useState(false);
  const callRef = useRef<Call | null>(null);
  /** The call a move into or out of a thread is under way in. */
  const moving = useRef<Call | null>(null);
  /** The thread being entered, `null` while leaving one, `undefined` when neither. */
  const [movingTo, setMovingTo] = useState<string | null | undefined>(undefined);
  const hooksRef = useRef(hooks);
  hooksRef.current = hooks;
  const { onEvent, notify, api, audience } = gateway;
  const audienceRef = useRef(audience);
  audienceRef.current = audience;

  useEffect(() => onEvent((event) => callRef.current?.handleGatewayEvent(event)), [onEvent]);

  // The screen that owns the call went away (setup took its place, the device was unpaired): the
  // call ends with it, rather than run on with an open microphone and no control on screen.
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      void callRef.current?.hangUp();
    };
  }, []);

  const starting = useRef(false);
  const start = useCallback(async () => {
    if (callRef.current || starting.current) return;
    starting.current = true;
    setPhase("connecting");
    setCaptions([]);
    setMuted(false);
    setEnding(false);
    moving.current = null;
    setMovingTo(undefined);
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      hooksRef.current.afterEnd?.();
    };
    try {
      await hooksRef.current.beforeStart?.();
      callRef.current = await startCall(api, rtc, (event) => {
        if (event.type === "mute") {
          setMuted(event.muted);
          return;
        }
        if (event.type === "caption") {
          setCaptions((current) => nextCaptions(current, event));
          return;
        }
        if (event.type === "notice") {
          notify("warning", MICROPHONE_LOST);
          return;
        }
        setPhase(event.phase);
        if (event.phase !== "closed") return;
        callRef.current = null;
        setEnding(false);
        end();
        const message = event.reason ? closeMessage(event.reason, audienceRef.current) : undefined;
        if (message) notify("info", message);
        setTimeout(() => setPhase((current) => (current === "closed" ? "idle" : current)), 1_200);
      });
      // Unmounted while the call was connecting.
      if (gone.current) void callRef.current?.hangUp();
    } catch (error) {
      callRef.current = null;
      setPhase("idle");
      end();
      notify("error", describeError(error, audienceRef.current));
    } finally {
      starting.current = false;
    }
  }, [api, rtc, notify]);

  /** The call being hung up: moving it is pointless, and a move that fails is no news. */
  const hangingUp = useRef<Call | null>(null);
  const hangUp = useCallback(async () => {
    const call = callRef.current;
    if (!call) return;
    hangingUp.current = call;
    setEnding(true);
    await call.hangUp();
  }, []);

  const toggleMute = useCallback(() => {
    const call = callRef.current;
    if (!call) return;
    call.mute(!call.muted);
  }, []);

  const sendText = useCallback(
    async (text: string) => {
      const call = callRef.current;
      const trimmed = text.trim();
      if (!call || !trimmed) return;
      try {
        await call.sendText(trimmed);
        setCaptions((current) =>
          [...current, { role: "user" as const, text: trimmed, closed: true }].slice(-2),
        );
      } catch (error) {
        notify("error", describeError(error, audienceRef.current));
      }
    },
    [notify],
  );

  /**
   * Goes into a thread, or back to all of them. `gateway.focus` changes once it is done. Resolves
   * to whether it worked.
   */
  const move = useCallback(
    async (threadId: string | null): Promise<boolean> => {
      const call = callRef.current;
      if (!call || moving.current || hangingUp.current === call) return false;
      moving.current = call;
      setMovingTo(threadId);
      try {
        await api.focus(call.callId, threadId);
        return true;
      } catch (error) {
        if (callRef.current === call && hangingUp.current !== call)
          notify("error", describeError(error, audienceRef.current));
        return false;
      } finally {
        // The answer can come after the next call started: that one has its own moves.
        if (moving.current === call) {
          moving.current = null;
          setMovingTo(undefined);
        }
      }
    },
    [api, notify],
  );
  const enterThread = useCallback((threadId: string) => move(threadId), [move]);
  const leaveThread = useCallback(() => move(null), [move]);

  const levels = useCallback(() => callRef.current?.levels() ?? { mic: 0, voice: 0 }, []);
  /** Ends the call without waiting, for page unload and app teardown. */
  const abandon = useCallback(() => {
    if (callRef.current) void api.endCall(callRef.current.callId).catch(() => {});
  }, [api]);

  const inCall = phase !== "idle" && phase !== "closed";
  // While this call is being set up, the gateway may still be in another device's call.
  const connected = inCall && phase !== "connecting";
  return {
    phase,
    inCall,
    /** The thread this call is inside. */
    focus: (connected && gateway.focus) || null,
    /** Whether this call can go into a thread: older gateways can't. */
    canEnter: connected && gateway.focus !== undefined,
    captions,
    muted,
    ending,
    start,
    hangUp,
    toggleMute,
    sendText,
    enterThread,
    leaveThread,
    movingTo,
    levels,
    abandon,
  };
}
