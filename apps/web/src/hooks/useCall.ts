import { type GatewayState, useCall } from "@hark/core/react";
import { useEffect } from "react";

import { browserRtc } from "../lib/rtc";

/** The shared call hook, plus what a browser tab needs: a screen wake lock and hang-up on unload. */
export function useBrowserCall(gateway: GatewayState) {
  const call = useCall(gateway, browserRtc);
  const { inCall, abandon } = call;

  useEffect(() => {
    if (!inCall) return;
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
  }, [inCall]);

  useEffect(() => {
    window.addEventListener("pagehide", abandon);
    return () => window.removeEventListener("pagehide", abandon);
  }, [abandon]);

  return call;
}
