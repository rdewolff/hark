import { describe, expect, it } from "vitest";

import { decideStart, START_REQUEST_TTL_MS, type StartContext } from "../src/startRequest.ts";

const ready: StartContext = { ageMs: 300, paired: true, active: true, phase: "idle" };

describe("decideStart", () => {
  it("starts the call when the app is in front, paired and idle", () => {
    expect(decideStart(ready)).toBe("start");
    expect(decideStart({ ...ready, ageMs: 0 })).toBe("start");
  });

  it("waits until the app is in the foreground", () => {
    expect(decideStart({ ...ready, active: false })).toBe("wait");
    expect(decideStart({ ...ready, active: false, phase: "closed" })).toBe("wait");
  });

  it("drops the request on an unpaired device, so pairing later starts nothing", () => {
    expect(decideStart({ ...ready, paired: false })).toBe("drop");
    expect(decideStart({ ...ready, paired: false, active: false })).toBe("drop");
  });

  it("starts nothing while a call is running", () => {
    for (const phase of ["connecting", "standby", "listening", "speaking", "working"] as const) {
      expect(decideStart({ ...ready, phase })).toBe("drop");
    }
  });

  it("waits for a call that is closing to finish", () => {
    expect(decideStart({ ...ready, phase: "closed" })).toBe("wait");
  });

  it("drops a request older than the limit, whatever the state", () => {
    expect(decideStart({ ...ready, ageMs: START_REQUEST_TTL_MS })).toBe("start");
    expect(decideStart({ ...ready, ageMs: START_REQUEST_TTL_MS + 1 })).toBe("drop");
    expect(decideStart({ ...ready, active: false, ageMs: START_REQUEST_TTL_MS + 1 })).toBe("drop");
    expect(decideStart({ ...ready, phase: "closed", ageMs: START_REQUEST_TTL_MS + 1 })).toBe(
      "drop",
    );
  });

  it("drops a request with an impossible age", () => {
    expect(decideStart({ ...ready, ageMs: -1 })).toBe("drop");
    expect(decideStart({ ...ready, ageMs: Number.NaN })).toBe("drop");
  });
});
