import { describe, expect, it } from "vitest";

import { describeError, describeNotice, HarkError } from "../src/api.ts";
import { audienceFor, closeMessage } from "../src/react.ts";

describe("wording by audience", () => {
  it("keeps today's texts for the command line", () => {
    const expired = new HarkError("t3_auth_expired", "x", 503);
    expect(describeError(expired)).toBe(
      "The gateway's T3 Code sign-in expired. Run `hark login` on the host.",
    );
    expect(describeError(expired, "cli")).toBe(describeError(expired));
    expect(describeError(new HarkError("network", "x"))).toContain("`hark serve`");
  });

  it("words errors for the app and for a phone of the app", () => {
    const expired = new HarkError("t3_auth_expired", "x", 503);
    expect(describeError(expired, "app")).toBe(
      "Hark's connection to T3 Code ended. Reconnect in Settings.",
    );
    expect(describeError(expired, "app-remote")).toBe(
      "Hark's connection to T3 Code ended. Open Hark on the computer to reconnect.",
    );
    expect(describeError(new HarkError("openai_auth", "x"), "app")).toBe(
      "OpenAI rejected the API key. Enter a working key in Settings.",
    );
    expect(describeError(new HarkError("t3_unreachable", "x"), "app-remote")).toBe(
      "T3 Code isn't running on the computer.",
    );
    expect(describeError(new HarkError("unauthorized", "x"), "app-remote")).toBe(
      "This device is no longer paired. Pair it again from Hark on the computer.",
    );
    expect(describeError(new HarkError("network", "x"), "app-remote")).toBe(
      "Can't reach Hark on the computer. Check that Hark is open there.",
    );
    expect(
      describeError(new HarkError("live_rejected", "Could not reach OpenAI: offline", 502), "app"),
    ).toBe("Can't reach OpenAI. Check the internet connection.");
    expect(describeError(new HarkError("t3_too_old", "T3 Code 0.1.9 is too old."), "app")).toBe(
      "T3 Code 0.1.9 is too old.",
    );
    expect(describeError(new Error("plain"), "app")).toBe("plain");
  });

  it("words a turn's failures the same for everyone", () => {
    for (const audience of ["cli", "app", "app-remote"] as const) {
      expect(describeError(new HarkError("no_speech", "x", 422), audience)).toBe(
        "Hark didn't hear anything in that recording. Try again.",
      );
      expect(describeError(new HarkError("turn_failed", "x", 502), audience)).toBe(
        "OpenAI couldn't answer that request. Try again in a moment.",
      );
    }
  });

  it("words coded notices, and falls back to the sent text", () => {
    expect(describeNotice("t3_auth_expired", "cli", "sent")).toBe("sent");
    expect(describeNotice("t3_auth_expired", "app", "sent")).toBe(
      "Hark's connection to T3 Code ended. Reconnect in Settings.",
    );
    expect(describeNotice("t3_renewal_failed", "app-remote", "sent")).toBe(
      "Hark could not renew its connection to T3 Code. Open Hark on the computer.",
    );
    expect(describeNotice("unknown_code", "app", "sent")).toBe("sent");
    expect(describeNotice(undefined, "app", "sent")).toBe("sent");
  });

  it("picks the audience and words close reasons", () => {
    expect(audienceFor(true, null)).toBe("app");
    expect(audienceFor(false, { host: "app" } as never)).toBe("app-remote");
    expect(audienceFor(false, { host: "cli" } as never)).toBe("cli");
    expect(audienceFor(false, null)).toBe("cli");
    expect(closeMessage("t3_auth_expired", "cli")).toBe(
      "T3 Code sign-in expired. Run `hark login` on the host.",
    );
    expect(closeMessage("configuration_rejected", "app")).toBe(
      "OpenAI rejected the call setup. See the log (Settings → About).",
    );
    expect(closeMessage("hung_up", "app")).toBeUndefined();
  });
});
