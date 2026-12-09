import type { CallPhase } from "./call.ts";
import { PHASE_LABEL, toolLabel } from "./labels.ts";
import { START_REQUEST_TTL_MS } from "./startRequest.ts";

/**
 * Hark on the CarPlay screen (SPEC-CARPLAY.md). The phone app mirrors its call there and takes
 * Call, Mute and End back; what it shows and when opening Hark in the car starts a call is decided
 * here, in plain TypeScript, so the rules are the same on every device and tested without a car.
 */

export type CarPlayStartDecision = "start" | "wait" | "drop";

/** Hark came to the front of the CarPlay screen: the user opened it, or came back to it. */
export interface CarPlayOpening {
  /** Milliseconds since it came to the front. */
  ageMs: number;
  paired: boolean;
  phase: CallPhase | "idle";
}

/**
 * Opening Hark on the CarPlay screen starts a call, the way Apple asks voice apps to start
 * ("a primary modality of voice upon launch"). Each opening starts at most one call: the caller
 * forgets the opening once this says "start" or "drop", so a call the user ended is not restarted
 * until they open Hark again or press Call. An opening waits as long as a tap on the widget does,
 * which covers loading the app from cold: CarPlay can start the app by itself.
 */
export function decideCarPlayStart(opening: CarPlayOpening): CarPlayStartDecision {
  if (!(opening.ageMs >= 0 && opening.ageMs <= START_REQUEST_TTL_MS)) return "drop";
  // Unpaired: the car shows that, and pairing later on the phone starts nothing by itself.
  if (!opening.paired) return "drop";
  if (opening.phase === "idle") return "start";
  // The previous call is closing; it is idle again within moments.
  if (opening.phase === "closed") return "wait";
  // A call is running or starting, perhaps from the phone: the car shows it instead.
  return "drop";
}

/** The four states of the voice control template, in the words of the phone app. */
export type CarPlayVoiceState = "connecting" | "listening" | "speaking" | "working";

/**
 * What the voice control template shows for a call: its state and one line. Nothing the user or
 * the voice said: Apple asks voice apps not to show text in response to queries.
 */
export function carPlayVoice(
  phase: CallPhase | "idle",
  toolActivity: string | null,
): { state: CarPlayVoiceState; title: string } | null {
  switch (phase) {
    case "connecting":
    case "listening":
    case "speaking":
      return { state: phase, title: PHASE_LABEL[phase] };
    case "standby":
      return { state: "listening", title: PHASE_LABEL.standby };
    case "working":
      return {
        state: "working",
        title: toolActivity ? toolLabel(toolActivity) : PHASE_LABEL.working,
      };
    default:
      return null;
  }
}

/** Why a call from the car did not start, or why it cannot. */
export type CarPlayProblem =
  | "unpaired"
  | "unreachable"
  | "signed_out"
  | "no_key"
  | "microphone"
  | "failed";

/**
 * One short sentence each, from the wording of messages.ts. None asks the driver to do something
 * on the phone: Apple's CarPlay guidelines allow naming the condition, not instructions to pick up
 * the iPhone.
 */
export const CARPLAY_PROBLEM: Record<CarPlayProblem, string> = {
  unpaired: "Hark isn't paired with a computer yet.",
  unreachable: "Can't reach Hark on the computer.",
  signed_out: "The T3 Code sign-in expired.",
  no_key: "Hark has no OpenAI key yet.",
  microphone: "Hark isn't allowed to use the microphone.",
  failed: "The call couldn't start.",
};

/** The line above the Call button when nothing is wrong. */
export const CARPLAY_READY = "Ready to talk to T3 Code.";

/**
 * The voice control template ignores state changes that come too fast, and Apple does not say how
 * fast is too fast. States are shown at most this often, and always the latest: a phase that lasted
 * less than this may be skipped, the one the call settles in never is.
 */
export const CARPLAY_STATE_GAP_MS = 1_000;

/**
 * When to show the state `key` on the car's screen, given what it shows now and since when: `now`,
 * a later time, or `null` when it already shows it.
 */
export function carPlayStateAt(
  shown: { key: string; at: number } | null,
  key: string,
  now: number,
): number | null {
  if (shown?.key === key) return null;
  if (!shown) return now;
  return Math.max(now, shown.at + CARPLAY_STATE_GAP_MS);
}
