import { describe, expect, it } from "vitest";

import {
  CARPLAY_PROBLEM,
  CARPLAY_STATE_GAP_MS,
  carPlayStateAt,
  carPlayVoice,
  type CarPlayOpening,
  decideCarPlayStart,
} from "../src/carplay.ts";
import type { CallPhase } from "../src/call.ts";
import { START_REQUEST_TTL_MS } from "../src/startRequest.ts";

const opened: CarPlayOpening = { ageMs: 200, paired: true, phase: "idle" };

/**
 * The phone app's side of the rule, as src/carplay.ts in apps/mobile runs it: an opening is kept
 * until the decision is "start" or "drop", then forgotten.
 */
function drive(steps: Array<{ open?: true; phase: CallPhase | "idle"; paired?: boolean }>) {
  let openedAt: number | null = null;
  const starts: number[] = [];
  steps.forEach((step, index) => {
    if (step.open) openedAt = index;
    if (openedAt === null) return;
    const decision = decideCarPlayStart({
      ageMs: (index - openedAt) * 100,
      paired: step.paired ?? true,
      phase: step.phase,
    });
    if (decision === "wait") return;
    openedAt = null;
    if (decision === "start") starts.push(index);
  });
  return starts;
}

describe("decideCarPlayStart", () => {
  it("starts a call when Hark is opened on a paired phone with no call", () => {
    expect(decideCarPlayStart(opened)).toBe("start");
    expect(decideCarPlayStart({ ...opened, ageMs: 0 })).toBe("start");
  });

  it("starts nothing on an unpaired phone, then or after pairing", () => {
    expect(decideCarPlayStart({ ...opened, paired: false })).toBe("drop");
    expect(drive([{ open: true, phase: "idle", paired: false }, { phase: "idle" }])).toEqual([]);
  });

  it("never starts a second call", () => {
    for (const phase of ["connecting", "standby", "listening", "speaking", "working"] as const)
      expect(decideCarPlayStart({ ...opened, phase })).toBe("drop");
    // Opened again while the call it started is still connecting.
    expect(
      drive([
        { open: true, phase: "idle" },
        { open: true, phase: "connecting" },
      ]),
    ).toEqual([0]);
  });

  it("starts after a call that is closing has closed", () => {
    expect(decideCarPlayStart({ ...opened, phase: "closed" })).toBe("wait");
    expect(
      drive([{ open: true, phase: "closed" }, { phase: "closed" }, { phase: "idle" }]),
    ).toEqual([2]);
  });

  it("does not restart a call the user ended until Hark is opened again", () => {
    const starts = drive([
      { open: true, phase: "idle" },
      { phase: "listening" },
      { phase: "closed" },
      { phase: "idle" },
      { phase: "idle" },
      { open: true, phase: "idle" },
    ]);
    expect(starts).toEqual([0, 5]);
  });

  it("drops an opening it waited on for too long", () => {
    expect(decideCarPlayStart({ ...opened, ageMs: START_REQUEST_TTL_MS })).toBe("start");
    expect(decideCarPlayStart({ ...opened, ageMs: START_REQUEST_TTL_MS + 1 })).toBe("drop");
    expect(decideCarPlayStart({ ...opened, phase: "closed", ageMs: -1 })).toBe("drop");
    expect(decideCarPlayStart({ ...opened, ageMs: Number.NaN })).toBe("drop");
  });
});

describe("carPlayVoice", () => {
  it("shows the phone app's words for each phase, and nothing outside a call", () => {
    expect(carPlayVoice("connecting", null)).toEqual({ state: "connecting", title: "Connecting" });
    expect(carPlayVoice("standby", null)).toEqual({ state: "listening", title: "Listening" });
    expect(carPlayVoice("listening", null)).toEqual({ state: "listening", title: "Listening" });
    expect(carPlayVoice("speaking", null)).toEqual({ state: "speaking", title: "Speaking" });
    expect(carPlayVoice("idle", null)).toBeNull();
    expect(carPlayVoice("closed", null)).toBeNull();
  });

  it("names what T3 Code is doing while the call works", () => {
    expect(carPlayVoice("working", null)).toEqual({
      state: "working",
      title: "Working in T3 Code",
    });
    expect(carPlayVoice("working", "t3_thread_launch")).toEqual({
      state: "working",
      title: "Starting a thread",
    });
  });
});

describe("carPlayStateAt", () => {
  it("shows the first state at once and a repeated state never", () => {
    expect(carPlayStateAt(null, "listening", 50)).toBe(50);
    expect(carPlayStateAt({ key: "listening", at: 0 }, "listening", 5_000)).toBeNull();
  });

  it("spaces changes out so the template's rate limit cannot drop one", () => {
    expect(carPlayStateAt({ key: "listening", at: 1_000 }, "speaking", 1_200)).toBe(
      1_000 + CARPLAY_STATE_GAP_MS,
    );
    expect(carPlayStateAt({ key: "listening", at: 1_000 }, "speaking", 9_000)).toBe(9_000);
  });
});

describe("CarPlay wording", () => {
  it("is one short sentence that never sends the driver to the phone", () => {
    for (const text of Object.values(CARPLAY_PROBLEM)) {
      expect(text.length).toBeLessThanOrEqual(45);
      expect(text).toMatch(/^[^.]+\.$/);
      expect(text).not.toMatch(/\b(iphone|phone|tap|scan|open)\b/i);
    }
  });
});
