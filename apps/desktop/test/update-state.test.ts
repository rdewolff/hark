import { describe, expect, it } from "vitest";

import { nextUpdateState, shortMessage } from "../src/update-state.ts";

const now = "2026-12-03T10:00:00.000Z";

describe("update state", () => {
  it("stays off in a build that does not update itself", () => {
    expect(nextUpdateState({ status: "off" }, { type: "checking" }, now)).toEqual({
      status: "off",
    });
  });

  it("goes checking, downloading, ready", () => {
    let state = nextUpdateState({ status: "idle", checkedAt: null }, { type: "checking" }, now);
    expect(state).toEqual({ status: "checking", checkedAt: null });
    state = nextUpdateState(state, { type: "available", version: "0.3.0" }, now);
    state = nextUpdateState(state, { type: "progress", percent: 42.5 }, now);
    expect(state).toEqual({ status: "downloading", version: "0.3.0", percent: 42.5 });
    state = nextUpdateState(state, { type: "downloaded", version: "0.3.0" }, now);
    expect(state).toEqual({ status: "ready", version: "0.3.0" });
    // A later check or error does not lose the downloaded update.
    expect(nextUpdateState(state, { type: "checking" }, now)).toBe(state);
    expect(nextUpdateState(state, { type: "error", message: "x" }, now)).toBe(state);
  });

  it("records when nothing was found, and errors", () => {
    expect(
      nextUpdateState({ status: "checking", checkedAt: null }, { type: "not-available" }, now),
    ).toEqual({
      status: "idle",
      checkedAt: now,
    });
    expect(
      nextUpdateState(
        { status: "checking", checkedAt: null },
        { type: "error", message: "net::ERR_INTERNET_DISCONNECTED\nstack…" },
        now,
      ),
    ).toEqual({ status: "error", message: "net::ERR_INTERNET_DISCONNECTED", checkedAt: now });
  });

  it("keeps tokens out of error messages", () => {
    expect(shortMessage("404 https://objects.example.com/file?X-Amz-Signature=secret")).toBe(
      "404 https://objects.example.com/file",
    );
  });
});
