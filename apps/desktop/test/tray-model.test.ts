import { describe, expect, it } from "vitest";

import {
  menuModel,
  statusLine,
  tooltip,
  trayGlyph,
  type TrayInputs,
  trayState,
} from "../src/tray-model.ts";

const base: TrayInputs = {
  blocked: false,
  setupComplete: true,
  signedIn: true,
  voiceConfigured: true,
  t3Running: true,
  waiting: 0,
  call: { inCall: false, phase: "idle", muted: false, since: 0 },
};
const ids = (items: ReturnType<typeof menuModel>) =>
  items.filter((item) => item.type !== "separator").map((item) => [item.id, item.enabled]);

describe("tray state", () => {
  it("derives blocked, setup, idle and call", () => {
    expect(trayState({ ...base, blocked: true })).toEqual({ kind: "blocked" });
    expect(trayState({ ...base, signedIn: false }).kind).toBe("setup");
    expect(trayState({ ...base, setupComplete: false }).kind).toBe("setup");
    expect(trayState(base)).toEqual({ kind: "idle", t3Running: true, waiting: 0 });
    expect(
      trayState({ ...base, call: { inCall: true, phase: "speaking", muted: true, since: 5 } }),
    ).toEqual({ kind: "call", phase: "speaking", muted: true, since: 5 });
  });

  it("words the status line", () => {
    expect(statusLine({ kind: "idle", t3Running: true, waiting: 0 }, 0)).toBe("Ready");
    expect(statusLine({ kind: "idle", t3Running: true, waiting: 2 }, 0)).toBe(
      "2 updates waiting. Call to hear them.",
    );
    expect(statusLine({ kind: "idle", t3Running: false, waiting: 0 }, 0)).toBe(
      "T3 Code isn't running",
    );
    expect(statusLine({ kind: "setup" }, 0)).toBe("Finish setting up Hark");
    expect(statusLine({ kind: "blocked" }, 0)).toBe("Another Hark is running");
    expect(statusLine({ kind: "call", phase: "listening", muted: false, since: 0 }, 192_000)).toBe(
      "On a call · Listening · 3:12",
    );
  });
});

describe("tray menu", () => {
  it("idle: Call, Open, Pair, Settings, Quit", () => {
    const items = menuModel(trayState(base), { now: 0, updateReady: false, setupComplete: true });
    expect(ids(items)).toEqual([
      ["status", false],
      ["call", true],
      ["open", true],
      ["pair-phone", true],
      ["settings", true],
      ["quit", true],
    ]);
  });

  it("T3 Code stopped: Call disabled", () => {
    const items = menuModel(trayState({ ...base, t3Running: false }), {
      now: 0,
      updateReady: false,
      setupComplete: true,
    });
    expect(items.find((item) => item.id === "call")?.enabled).toBe(false);
  });

  it("setup: Call opens setup, no pairing", () => {
    const items = menuModel(trayState({ ...base, setupComplete: false }), {
      now: 0,
      updateReady: false,
      setupComplete: false,
    });
    expect(ids(items)).toEqual([
      ["status", false],
      ["call", true],
      ["open", true],
      ["settings", true],
      ["quit", true],
    ]);
  });

  it("in a call: Hang up, Mute, and the update waits for the call to end", () => {
    const state = trayState({
      ...base,
      call: { inCall: true, phase: "listening", muted: true, since: 0 },
    });
    const items = menuModel(state, { now: 0, updateReady: true, setupComplete: true });
    expect(ids(items)).toEqual([
      ["status", false],
      ["hang-up", true],
      ["mute", true],
      ["open", true],
      ["pair-phone", true],
      ["settings", true],
      ["install-update", false],
      ["quit", true],
    ]);
    expect(items.find((item) => item.id === "mute")?.checked).toBe(true);
    expect(items.find((item) => item.id === "install-update")?.label).toBe(
      "Restart to update after this call",
    );
    expect(trayGlyph(state)).toBe("muted");
    expect(tooltip(state)).toBe("Hark · on a call");
  });

  it("blocked: only Open and Quit act", () => {
    const items = menuModel(
      { kind: "blocked" },
      { now: 0, updateReady: false, setupComplete: true },
    );
    expect(ids(items)).toEqual([
      ["status", false],
      ["open", true],
      ["settings", false],
      ["quit", true],
    ]);
  });
});
