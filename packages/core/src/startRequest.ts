import type { CallPhase } from "./call.ts";

/**
 * What to do with a request to start a call that did not come from the Call button: a tap on the
 * Home Screen widget or on the app icon's quick action. The platform delivers the request; this
 * decides, so the rule is the same everywhere and can be tested without a device.
 */
export type StartDecision = "start" | "wait" | "drop";

export interface StartContext {
  /** Milliseconds since the user's tap. */
  ageMs: number;
  paired: boolean;
  /** The app is in the foreground: the microphone can't be opened from the background. */
  active: boolean;
  phase: CallPhase | "idle";
}

/**
 * A tap is good for this long. It covers a cold start, during which the request waits for the app
 * to load; past it the request is dropped, so a call can't start long after the tap, when the user
 * no longer expects it.
 */
export const START_REQUEST_TTL_MS = 15_000;

export function decideStart(context: StartContext): StartDecision {
  if (!(context.ageMs >= 0 && context.ageMs <= START_REQUEST_TTL_MS)) return "drop";
  // Unpaired: the pairing screen is showing. Pairing later must not start a call by itself.
  if (!context.paired) return "drop";
  if (!context.active) return "wait";
  if (context.phase === "idle") return "start";
  // The previous call is closing; it is idle again within moments.
  if (context.phase === "closed") return "wait";
  // A call is running: the app is showing it.
  return "drop";
}
