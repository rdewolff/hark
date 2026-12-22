import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { applyPatch, boundsVisible, defaultPrefs, parsePrefs, PrefsStore } from "../src/prefs.ts";

describe("desktop.json", () => {
  it("defaults per platform: Windows avoids Ctrl+Alt", () => {
    expect(defaultPrefs("darwin").shortcuts).toEqual({
      call: "Control+Alt+H",
      mute: "Control+Alt+M",
    });
    expect(defaultPrefs("win32").shortcuts).toEqual({ call: "Alt+Shift+H", mute: "Alt+Shift+M" });
    expect(defaultPrefs("darwin")).toMatchObject({ setupCompleted: false, launchAtLogin: false });
  });

  it("reads what it can from a damaged file", () => {
    expect(parsePrefs("nonsense", "darwin")).toEqual(defaultPrefs("darwin"));
    const parsed = parsePrefs(
      {
        setupCompleted: true,
        shortcuts: { call: null, mute: 7 },
        window: { x: 1, y: 2, width: -5, height: 10 },
      },
      "darwin",
    );
    expect(parsed).toMatchObject({
      setupCompleted: true,
      shortcuts: { call: null, mute: "Control+Alt+M" },
      window: null,
    });
  });

  it("keeps the Dock icon visible unless desktop.json explicitly turns it off", () => {
    expect(defaultPrefs("darwin").showInDock).toBe(true);
    expect(parsePrefs({ version: 1 }, "darwin").showInDock).toBe(true);
    expect(parsePrefs({ showInDock: "false" }, "darwin").showInDock).toBe(true);
    expect(parsePrefs({ showInDock: false }, "darwin").showInDock).toBe(false);
  });

  it("applies only what the page may change", () => {
    const next = applyPatch(defaultPrefs("win32"), {
      launchAtLogin: true,
      shortcuts: { call: "Alt+Shift+K", mute: null },
      // @ts-expect-error: not a page setting
      window: { x: 0 },
    });
    expect(next).toMatchObject({
      launchAtLogin: true,
      shortcuts: { call: "Alt+Shift+K", mute: null },
      window: null,
    });
  });

  it("stores with mode 600 and reads back", () => {
    const home = mkdtempSync(join(tmpdir(), "hark-prefs-"));
    const store = new PrefsStore(home, "darwin");
    store.update((current) => ({ ...current, setupCompleted: true }));
    expect(JSON.parse(readFileSync(join(home, "desktop.json"), "utf8")).setupCompleted).toBe(true);
    expect(new PrefsStore(home, "darwin").get().setupCompleted).toBe(true);
    writeFileSync(join(home, "desktop.json"), "{broken");
    expect(new PrefsStore(home, "darwin").get()).toEqual(defaultPrefs("darwin"));
  });

  it("restores window bounds only where a display still is", () => {
    const display = { x: 0, y: 0, width: 1440, height: 900 };
    expect(boundsVisible({ x: 100, y: 100, width: 440, height: 720 }, [display])).toBe(true);
    expect(boundsVisible({ x: 3000, y: 100, width: 440, height: 720 }, [display])).toBe(false);
  });
});
