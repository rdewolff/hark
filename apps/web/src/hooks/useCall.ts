import type { DesktopBridge } from "@hark/core";
import { type GatewayState, useCall } from "@hark/core/react";
import { useEffect, useMemo, useRef } from "react";

import { audioPrefs, createBrowserRtc } from "../lib/rtc";

const FALLBACK = {
  microphone: "The chosen microphone isn't connected, so Hark uses the default one.",
  speaker: "The chosen speaker isn't connected, so Hark uses the default one.",
};

/**
 * The shared call hook, plus what a page needs. In a browser tab: a screen wake lock and hang-up
 * on unload. In the desktop app: no wake lock; the call is reported to the main process (tray,
 * sleep blocker) and run by its commands (tray, shortcuts).
 */
export function useBrowserCall(gateway: GatewayState, bridge?: DesktopBridge | null) {
  const { notify } = gateway;
  const rtc = useMemo(
    () =>
      createBrowserRtc({
        prefs: () => audioPrefs.get(),
        onFallback: (kind) => notify("warning", FALLBACK[kind]),
      }),
    [notify],
  );
  const call = useCall(gateway, rtc);
  const { inCall, abandon, phase, muted } = call;

  useEffect(() => {
    if (!inCall || bridge) return;
    let lock: WakeLockSentinel | undefined;
    const acquire = () => {
      if (document.visibilityState !== "visible" || !("wakeLock" in navigator)) return;
      navigator.wakeLock.request("screen").then(
        (sentinel) => (lock = sentinel),
        () => {},
      );
    };
    acquire();
    document.addEventListener("visibilitychange", acquire);
    return () => {
      document.removeEventListener("visibilitychange", acquire);
      void lock?.release().catch(() => {});
    };
  }, [inCall, bridge]);

  useEffect(() => {
    window.addEventListener("pagehide", abandon);
    return () => window.removeEventListener("pagehide", abandon);
  }, [abandon]);

  // On every change, and every 2 seconds during a call: the main process trusts a report for 5
  // seconds, then falls back to what the gateway knows (a page that stopped answering).
  useEffect(() => {
    if (!bridge) return;
    bridge.call.report({ phase, muted });
    if (phase === "idle" || phase === "closed") return;
    const timer = setInterval(() => bridge.call.report({ phase, muted }), 2_000);
    return () => clearInterval(timer);
  }, [bridge, phase, muted]);

  const latest = useRef(call);
  latest.current = call;
  useEffect(() => {
    if (!bridge) return;
    return bridge.call.onCommand((command) => {
      const current = latest.current;
      if (command === "start") {
        // A start while a call is open is ignored.
        if (current.phase === "idle") void current.start();
      } else if (command === "hang-up") void current.hangUp();
      else if (command === "toggle-mute") current.toggleMute();
    });
  }, [bridge]);

  return call;
}
