import { describe, expect, it } from "vitest";

import { CallTracker } from "../src/calls.ts";

function fakeGateway() {
  const listeners = new Set<(event: any) => void>();
  const ended: string[] = [];
  return {
    ended,
    emit: (event: any) => listeners.forEach((listener) => listener(event)),
    gateway: {
      snapshot: () => ({ call: null }),
      hub: {
        subscribe(listener: (event: any) => void) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      endCall: async (id: string) => {
        ended.push(id);
      },
    } as any,
  };
}

describe("CallTracker", () => {
  it("keeps a remote call's original start time across reports", () => {
    let now = 1000;
    const calls = new CallTracker(() => now);
    calls.report({ phase: "listening", muted: false });
    now = 3000;
    calls.report({ phase: "speaking", muted: false });
    expect(calls.view().since).toBe(1000);
    calls.report({ phase: "idle", muted: false });
    calls.report({ phase: "listening", muted: false });
    expect(calls.view().since).toBe(3000);
  });
  it("follows the page's phase, and the hub when the page goes quiet", () => {
    let now = 1_000;
    const tracker = new CallTracker(() => now);
    const fake = fakeGateway();
    tracker.attach(fake.gateway);
    expect(tracker.view()).toMatchObject({ callId: null, phase: "idle" });
    fake.emit({ type: "call", callId: "c1", state: "connecting" });
    tracker.report({ phase: "listening", muted: true });
    expect(tracker.view()).toMatchObject({ callId: "c1", phase: "listening", muted: true });
    expect(tracker.inCall).toBe(true);
    now += 6_000;
    fake.emit({ type: "call", callId: "c1", state: "active" });
    expect(tracker.view()).toMatchObject({ phase: "active", muted: false });
    fake.emit({ type: "call", callId: "c1", state: "closed" });
    tracker.report({ phase: "idle", muted: false });
    expect(tracker.inCall).toBe(false);
  });

  it("hangs up in the gateway directly", async () => {
    const tracker = new CallTracker();
    const fake = fakeGateway();
    tracker.attach(fake.gateway);
    fake.emit({ type: "call", callId: "c9", state: "active" });
    await tracker.hangUp();
    expect(fake.ended).toEqual(["c9"]);
  });
});
