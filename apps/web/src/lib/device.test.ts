import { afterEach, describe, expect, it, vi } from "vitest";

import { deviceName, formatPairingCode, tokenStore } from "./device";

afterEach(() => vi.unstubAllGlobals());

describe("device helpers", () => {
  it("formats a pairing code as it is typed", () => {
    expect(formatPairingCode("ab")).toBe("AB");
    expect(formatPairingCode("abcd1")).toBe("ABCD-1");
    expect(formatPairingCode("ab cd-12 34 99")).toBe("ABCD-1234");
  });

  it("names the browser and system", () => {
    vi.stubGlobal("navigator", {
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 Version/19.0 Mobile/15E148 Safari/604.1",
    });
    expect(deviceName()).toBe("Safari on iOS");
    vi.stubGlobal("navigator", {
      userAgent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/150.0 Safari/537.36",
    });
    expect(deviceName()).toBe("Chrome on macOS");
  });

  it("survives blocked storage", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {},
    });
    expect(tokenStore.get()).toBeNull();
    expect(() => tokenStore.set("x")).not.toThrow();
  });
});
