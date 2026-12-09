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

/** Why a call from the car can't start, before trying: the car can show no prompt or setup. */
async function checkBeforeCall(api: HarkApi): Promise<CarPlayProblem | null> {
  if ((await native?.microphonePermission()) !== "granted") return "microphone";
  try {
    const state = await api.state();
    if (!state.environment.signedIn) return "signed_out";
    if (!state.voiceConfigured) return "no_key";
    return null;
  } catch (error) {
    if (!(error instanceof HarkError)) return "failed";
    // With the gateway down, the HTTPS proxy in front of it (`tailscale serve`) answers 502 itself.
    const proxied = error.code === "internal" && error.status >= 502 && error.status <= 504;
    return error.code === "network" || proxied ? "unreachable" : "failed";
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

  const start = useCallback(async () => {
    if (startingRef.current || callRef.current.phase !== "idle") return;
    startingRef.current = true;
    setStarting(true);
    setProblem(null);
    try {
      const found = await checkBeforeCall(api);
      if (found) {
        setProblem(found);
        return;
      }
      // The car left, or a call started from the phone, while this checked.
      if (!car.connected || callRef.current.phase !== "idle") return;
      fromCar.current = true;
      wentLive.current = false;
      await callRef.current.start();
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  }, [api]);

  useOpening(true, call.phase, () => void start());

  useEffect(() => {
    const onCommand = (command: Command) => {
      const current = callRef.current;
      if (command === "call") void start();
      else if (command === "end") void current.hangUp();
      else if ((command === "mute") !== current.muted) current.toggleMute();
    };
    commandListeners.add(onCommand);
    return () => {
      commandListeners.delete(onCommand);
    };
  }, [start]);

  const { phase, inCall, ending, hangUp } = call;
  useEffect(() => {
    if (phase !== "idle" && phase !== "connecting" && phase !== "closed") wentLive.current = true;
    if (phase !== "idle") {
      setProblem(null);
      return;
    }
    if (fromCar.current && !wentLive.current) setProblem("failed");
    fromCar.current = false;
  }, [phase]);

  // A call from the car must not carry on from the phone's loudspeaker in a pocket. `hangUp` does
  // nothing until the call is set up, so this runs again as the call moves on.
  useEffect(() => {
    if (!connected && fromCar.current && inCall && !ending) void hangUp();
  }, [connected, inCall, ending, phase, hangUp]);

  useEffect(() => {
    if (!connected) setProblem(null);
  }, [connected]);

  // Opening Hark shows the call screen at once, while the call is checked and set up.
  const connecting = phase === "idle" && (starting || openedAt !== null);
  const voice = carPlayVoice(connecting ? "connecting" : phase, gateway.toolActivity);
  // The working title stays until the next tool, so the template is not rebuilt when a tool ends.
  const workingTitle = useRef(PHASE_LABEL.working);
  if (voice?.state === "working") workingTitle.current = voice.title;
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
            ending,
          },
        }
      : {
          status: problem ? CARPLAY_PROBLEM[problem] : CARPLAY_READY,
          action: problem ? "Try again" : "Call",
          call: null,
        },
  );
}
