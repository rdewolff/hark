import { useCallback, useEffect, useRef, useState } from "react";

import { describeError, type HarkApi, HarkError } from "./api.ts";
import { type Call, type CallPhase, type Rtc, startCall } from "./call.ts";
import type { GatewaySnapshot, HubEvent, InboxItem, ThreadCard } from "./wire.ts";

/** React bindings shared by the web and mobile apps. Platform pieces are passed in. */

export interface Notice {
  id: number;
  level: "info" | "warning" | "error";
  text: string;
}

export type Connection = "connecting" | "connected" | "reconnecting";

/** The state snapshot, live events and notices for a paired device. */
export function useGateway(api: HarkApi, options: { onUnauthorized: () => void }) {
  const [snapshot, setSnapshot] = useState<GatewaySnapshot | null>(null);
  const [threads, setThreads] = useState<ThreadCard[]>([]);
  const [inbox, setInbox] = useState<InboxItem[]>([]);
  const [notices, setNotices] = useState<Notice[]>([]);
  const [connection, setConnection] = useState<Connection>("connecting");
  const [toolActivity, setToolActivity] = useState<string | null>(null);
  const listeners = useRef(new Set<(event: HubEvent) => void>());
  const noticeId = useRef(0);
  const onUnauthorized = useRef(options.onUnauthorized);
  onUnauthorized.current = options.onUnauthorized;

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

  const refresh = useCallback(async () => {
    try {
      const state = await api.state();
      setSnapshot(state);
      setThreads(state.threads);
      setInbox(state.inbox);
      if (!state.environment.signedIn)
        notify("error", "The gateway isn't signed in to T3 Code. Run `hark login` on the host.");
      if (!state.voiceConfigured)
        notify(
          "warning",
          "The gateway has no OpenAI API key, so calls can't start. Run `hark login` on the host, or set OPENAI_API_KEY.",
        );
    } catch (error) {
      if (error instanceof HarkError && error.code === "unauthorized") onUnauthorized.current();
      else notify("error", describeError(error));
    }
  }, [api, notify]);

  useEffect(() => {
    void refresh();
    const stop = api.subscribe(
      (event) => {
        if (event.type === "threads") setThreads(event.threads);
        else if (event.type === "inbox") setInbox(event.inbox);
        else if (event.type === "notice") notify(event.level, event.text);
        else if (event.type === "tool")
          setToolActivity(event.state === "running" ? event.name : null);
        for (const listener of listeners.current) listener(event);
      },
      (status) => {
        if (status === "unauthorized") onUnauthorized.current();
        else setConnection(status);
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
    snapshot,
    threads,
    inbox,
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
  const hooksRef = useRef(hooks);
  hooksRef.current = hooks;
  const { onEvent, notify, api } = gateway;

  useEffect(() => onEvent((event) => callRef.current?.handleGatewayEvent(event)), [onEvent]);

  const start = useCallback(async () => {
    if (callRef.current) return;
    setPhase("connecting");
    setCaptions([]);
    setMuted(false);
    setEnding(false);
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      hooksRef.current.afterEnd?.();
    };
    try {
      await hooksRef.current.beforeStart?.();
      callRef.current = await startCall(api, rtc, (event) => {
        if (event.type === "caption") {
          setCaptions((current) => nextCaptions(current, event));
          return;
        }
        setPhase(event.phase);
        if (event.phase !== "closed") return;
        callRef.current = null;
        setEnding(false);
        end();
        const message = event.reason ? CLOSE_MESSAGES[event.reason] : undefined;
        if (message) notify("info", message);
        setTimeout(() => setPhase((current) => (current === "closed" ? "idle" : current)), 1_200);
      });
    } catch (error) {
      callRef.current = null;
      setPhase("idle");
      end();
      notify("error", describeError(error));
    }
  }, [api, rtc, notify]);

  const hangUp = useCallback(async () => {
    const call = callRef.current;
    if (!call) return;
    setEnding(true);
    await call.hangUp();
  }, []);

  const toggleMute = useCallback(() => {
    const call = callRef.current;
    if (!call) return;
    call.mute(!call.muted);
    setMuted(call.muted);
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
        notify("error", describeError(error));
      }
    },
    [notify],
  );

  const levels = useCallback(() => callRef.current?.levels() ?? { mic: 0, voice: 0 }, []);
  /** Ends the call without waiting, for page unload and app teardown. */
  const abandon = useCallback(() => {
    if (callRef.current) void api.endCall(callRef.current.callId).catch(() => {});
  }, [api]);

  const inCall = phase !== "idle" && phase !== "closed";
  return {
    phase,
    inCall,
    captions,
    muted,
    ending,
    start,
    hangUp,
    toggleMute,
    sendText,
    levels,
    abandon,
  };
}
