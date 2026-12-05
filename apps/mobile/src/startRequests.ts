import { type CallPhase, decideStart } from "@hark/core";
import { requireOptionalNativeModule } from "expo";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AppState } from "react-native";

/**
 * Requests to start a call that come from outside the app: a tap on the Home Screen widget or on
 * the app icon's "Start a call" quick action (iOS). Both are taps only the user can make, and
 * modules/hark-trigger receives them inside the app's own process. A link can't make one:
 * `hark://call` only shows the app. `decideStart` in @hark/core says what happens to a request.
 */

interface TriggerModule {
  /** Milliseconds since the tap that is still pending; taking it clears it. */
  takeRequestAge(): Promise<number | null>;
  addListener(event: "onStartCall", listener: () => void): { remove(): void };
}

/** When the pending tap happened (epoch ms). In memory only, so it never outlives the process. */
let requestedAt: number | null = null;
let connected = false;
const listeners = new Set<() => void>();

function set(at: number | null) {
  requestedAt = at;
  for (const listener of listeners) listener();
}

function connect() {
  if (connected) return;
  connected = true;
  const trigger = requireOptionalNativeModule<TriggerModule>("HarkTrigger");
  if (!trigger) return;
  const take = () =>
    void trigger.takeRequestAge().then((age) => age !== null && set(Date.now() - age));
  trigger.addListener("onStartCall", take);
  // A tap that launched the app arrived before this code ran.
  take();
}

function subscribe(listener: () => void) {
  connect();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function useAppActive(): boolean {
  const [active, setActive] = useState(AppState.currentState === "active");
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) =>
      setActive(state === "active"),
    );
    return () => subscription.remove();
  }, []);
  return active;
}

/**
 * Acts on a pending request once: starts the call, keeps waiting, or lets it go. The screens that
 * use it exist only after the app has loaded, so a request that launched the app waits until then.
 */
export function useStartRequest(
  state: { paired: boolean; phase: CallPhase | "idle" },
  start: () => void,
) {
  const at = useSyncExternalStore(subscribe, () => requestedAt);
  const active = useAppActive();
  const startRef = useRef(start);
  startRef.current = start;
  const { paired, phase } = state;

  useEffect(() => {
    if (at === null) return;
    const decision = decideStart({ ageMs: Date.now() - at, paired, active, phase });
    if (decision === "wait") return;
    set(null);
    if (decision === "start") startRef.current();
  }, [at, active, paired, phase]);
}
