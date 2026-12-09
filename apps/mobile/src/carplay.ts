import {
  type CallPhase,
  CARPLAY_PROBLEM,
  CARPLAY_READY,
  type CarPlayProblem,
  carPlayStateAt,
  carPlayVoice,
  decideCarPlayStart,
  type HarkApi,
  HarkError,
  PHASE_LABEL,
} from "@hark/core";
import type { GatewayState, useCall } from "@hark/core/react";
import { requireOptionalNativeModule } from "expo";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Platform } from "react-native";

/**
 * Hark on the CarPlay screen (SPEC-CARPLAY.md). The car shows the phone's one call and works as a
 * remote for it: modules/hark-carplay draws the templates and reports the car's events and buttons,
 * this decides what they show and does what they ask. Opening Hark in the car starts a call
 * (`decideCarPlayStart` in @hark/core).
 */

type Command = "call" | "mute" | "unmute" | "end";

/** What the car shows; modules/hark-carplay's `CarPlayState`. */
interface Screen {
  status: string;
  action: string | null;
  call: {
    state: string;
    titles: Record<string, string>;
    muted: boolean;
    ending: boolean;
  } | null;
}

interface CarPlayModule {
  isConnected(): Promise<boolean>;
  /** Milliseconds since Hark came to the front of the car's screen; taking it clears it. */
  takeOpeningAge(): Promise<number | null>;
  show(screen: Screen): Promise<void>;
  microphonePermission(): Promise<"granted" | "denied" | "undetermined">;
  addListener(event: "onConnection", listener: (body: { connected: boolean }) => void): unknown;
  addListener(event: "onOpen", listener: () => void): unknown;
  addListener(event: "onCommand", listener: (body: { command: Command }) => void): unknown;
}

const native =
  Platform.OS === "ios" ? requireOptionalNativeModule<CarPlayModule>("HarkCarPlay") : null;

/** A car is connected now. Asked when a call starts, to route its audio (callService.ts). */
export async function carPlayConnected(): Promise<boolean> {
  return (await native?.isConnected()) ?? false;
}

interface Car {
  connected: boolean;
  /** When Hark came to the front of the car's screen and nothing has acted on it yet (epoch ms). */
  openedAt: number | null;
}

let car: Car = { connected: false, openedAt: null };
const listeners = new Set<() => void>();
const commandListeners = new Set<(command: Command) => void>();

function set(next: Partial<Car>) {
  car = { ...car, ...next };
  for (const listener of listeners) listener();
}

// From the moment the app loads: CarPlay may have opened Hark before JavaScript ran (it starts the
// app by itself), and the first screen must already know, or it would offer Call for a moment.
if (native) {
  const take = () =>
    void native.takeOpeningAge().then((age) => age !== null && set({ openedAt: Date.now() - age }));
  native.addListener("onConnection", ({ connected }) => set({ connected }));
  native.addListener("onOpen", take);
  native.addListener("onCommand", ({ command }) => {
    for (const listener of commandListeners) listener(command);
  });
  void native.isConnected().then((connected) => set({ connected }));
  take();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function useCar(): Car {
  return useSyncExternalStore(subscribe, () => car);
}

/** Acts on an opening of Hark in the car once, as `decideCarPlayStart` says. */
function useOpening(paired: boolean, phase: CallPhase | "idle", start: () => void) {
  const { openedAt } = useCar();
  const startRef = useRef(start);
  startRef.current = start;
  useEffect(() => {
    if (openedAt === null) return;
    const decision = decideCarPlayStart({ ageMs: Date.now() - openedAt, paired, phase });
    if (decision === "wait") return;
    set({ openedAt: null });
    if (decision === "start") startRef.current();
  }, [openedAt, paired, phase]);
}

/**
 * Sends `screen` to the car, spaced out: the voice control template ignores changes that come too
 * fast, so the car is told at most once per `CARPLAY_STATE_GAP_MS`, and always the latest.
 */
function useMirror(screen: Screen) {
  const key = JSON.stringify(screen);
  const latest = useRef(screen);
  latest.current = screen;
  const shown = useRef<{ key: string; at: number } | null>(null);
  useEffect(() => {
    if (!native) return;
    const at = carPlayStateAt(shown.current, key, Date.now());
    if (at === null) return;
    const send = () => {
      shown.current = { key: JSON.stringify(latest.current), at: Date.now() };
      void native.show(latest.current);
    };
    const wait = at - Date.now();
    if (wait <= 0) return send();
    const timer = setTimeout(send, wait);
    return () => clearTimeout(timer);
  }, [key]);
}

/** How long the gateway gets to answer the check below; the car shows "Connecting" meanwhile. */
const CHECK_TIMEOUT_MS = 8_000;

/** Why a call from the car can't start, before trying: the car can show no prompt or setup. */
async function checkBeforeCall(api: HarkApi): Promise<CarPlayProblem | null> {
  if ((await native?.microphonePermission()) !== "granted") return "microphone";
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // A computer that is asleep answers nothing, and the request alone would wait a minute to say so.
    const state = await Promise.race([
      api.state(),
      new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), CHECK_TIMEOUT_MS))),
    ]);
    if (!state) return "unreachable";
    if (!state.environment.signedIn) return "signed_out";
    if (!state.voiceConfigured) return "no_key";
    return null;
  } catch (error) {
    if (!(error instanceof HarkError)) return "failed";
    // With the gateway down, the HTTPS proxy in front of it (`tailscale serve`) answers 502 itself.
    const proxied = error.code === "internal" && error.status >= 502 && error.status <= 504;
    return error.code === "network" || proxied ? "unreachable" : "failed";
  } finally {
    clearTimeout(timer);
  }
}

const UNPAIRED: Screen = { status: CARPLAY_PROBLEM.unpaired, action: null, call: null };

/** On the pairing screen: the car says so, and opening Hark there starts nothing. */
export function useCarPlayUnpaired() {
  useOpening(false, "idle", () => undefined);
  useMirror(UNPAIRED);
}

type CallState = ReturnType<typeof useCall>;

/** On the home screen: the car shows the call, starts it when opened, and controls it. */
export function useCarPlay(gateway: GatewayState, call: CallState) {
  const { connected, openedAt } = useCar();
  const [problem, setProblem] = useState<CarPlayProblem | null>(null);
  const [starting, setStarting] = useState(false);
  const startingRef = useRef(false);
  /** The running call was started from the car, so it ends when the car goes. */
  const fromCar = useRef(false);
  /** It got past connecting: a call that never did failed to start. */
  const wentLive = useRef(false);
  const callRef = useRef(call);
  callRef.current = call;
  const { api } = gateway;
  /**
   * End was pressed while the call was still being checked or set up, when there is nothing to
   * hang up yet: the call is not started, or ends as soon as it can be.
   */
  const [endWanted, setEndWanted] = useState(false);
  const endWantedRef = useRef(false);
  const wantEnd = useCallback((wanted: boolean) => {
    endWantedRef.current = wanted;
    setEndWanted(wanted);
  }, []);

  const start = useCallback(async () => {
    if (startingRef.current || callRef.current.phase !== "idle") return;
    startingRef.current = true;
    setStarting(true);
    setProblem(null);
    wantEnd(false);
    let started = false;
    try {
      const found = await checkBeforeCall(api);
      if (found) {
        // After End, the car goes back to Call rather than to a problem nobody is waiting for.
        if (!endWantedRef.current) setProblem(found);
        return;
      }
      // End was pressed, the car left, or a call started from the phone, while this checked.
      if (endWantedRef.current || !car.connected || callRef.current.phase !== "idle") return;
      fromCar.current = true;
      wentLive.current = false;
      started = true;
      await callRef.current.start();
    } finally {
      startingRef.current = false;
      setStarting(false);
      // Nothing was started, so nothing is left to end.
      if (!started) wantEnd(false);
    }
  }, [api, wantEnd]);

  useOpening(true, call.phase, () => void start());

  useEffect(() => {
    const onCommand = (command: Command) => {
      const current = callRef.current;
      if (command === "call") void start();
      else if (command === "end") {
        if (startingRef.current || current.phase === "connecting") wantEnd(true);
        void current.hangUp();
      } else if ((command === "mute") !== current.muted) current.toggleMute();
    };
    commandListeners.add(onCommand);
    return () => {
      commandListeners.delete(onCommand);
    };
  }, [start, wantEnd]);

  const { phase, inCall, ending, hangUp } = call;
  useEffect(() => {
    if (phase !== "idle" && phase !== "connecting" && phase !== "closed") wentLive.current = true;
    if (phase !== "idle") {
      setProblem(null);
      return;
    }
    // A call the driver ended before it went live did not fail.
    if (fromCar.current && !wentLive.current && !endWantedRef.current) setProblem("failed");
    fromCar.current = false;
    wantEnd(false);
  }, [phase, wantEnd]);

  // A call from the car must not carry on from the phone's loudspeaker in a pocket, and one the
  // driver ended while it was being set up must not go on. `hangUp` does nothing until the call is
  // set up, so this runs again as the call moves on.
  useEffect(() => {
    const carLeft = !connected && fromCar.current;
    if ((carLeft || endWanted) && inCall && !ending) void hangUp();
  }, [connected, endWanted, inCall, ending, phase, hangUp]);

  useEffect(() => {
    if (!connected) setProblem(null);
  }, [connected]);

  // Opening Hark shows the call screen at once, while the call is checked and set up.
  const connecting = phase === "idle" && (starting || openedAt !== null);
  const voice = carPlayVoice(connecting ? "connecting" : phase, gateway.toolActivity);
  // The working title stays the last tool's until the next tool, so the template is not rebuilt
  // each time a tool ends while the work goes on.
  const workingTitle = useRef(PHASE_LABEL.working);
  if (voice?.state === "working" && gateway.toolActivity) workingTitle.current = voice.title;
  useMirror(
    voice
      ? {
          status: CARPLAY_READY,
          action: null,
          call: {
            state: voice.state,
            titles: {
              connecting: PHASE_LABEL.connecting,
              listening: PHASE_LABEL.listening,
              speaking: PHASE_LABEL.speaking,
              working: workingTitle.current,
            },
            muted: call.muted,
            ending: ending || endWanted,
          },
        }
      : {
          status: problem ? CARPLAY_PROBLEM[problem] : CARPLAY_READY,
          action: problem ? "Try again" : "Call",
          call: null,
        },
  );
}
