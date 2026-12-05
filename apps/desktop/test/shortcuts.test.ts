import { describe, expect, it } from "vitest";

import { Shortcuts } from "../src/shortcuts.ts";

function registry(taken: string[] = []) {
  const held = new Map<string, () => void>();
  return {
    held,
    register(accelerator: string, callback: () => void) {
      if (taken.includes(accelerator)) return false;
      held.set(accelerator, callback);
      return true;
    },
    unregister: (accelerator: string) => held.delete(accelerator),
    isRegistered: (accelerator: string) => held.has(accelerator),
  };
}

describe("Shortcuts", () => {
  it("holds the call shortcut always and the mute one only during a call", () => {
    const fake = registry();
    let calls = 0;
    const shortcuts = new Shortcuts(fake, { call: () => (calls += 1), mute: () => {} });
    shortcuts.apply({ call: "Control+Alt+H", mute: "Control+Alt+M" }, false);
    expect([...fake.held.keys()]).toEqual(["Control+Alt+H"]);
    expect(shortcuts.active).toEqual({ call: true, mute: true });
    fake.held.get("Control+Alt+H")!();
    expect(calls).toBe(1);
    shortcuts.apply({ call: "Control+Alt+H", mute: "Control+Alt+M" }, true);
    expect([...fake.held.keys()]).toEqual(["Control+Alt+H", "Control+Alt+M"]);
    shortcuts.apply({ call: "Control+Alt+H", mute: "Control+Alt+M" }, false);
    expect([...fake.held.keys()]).toEqual(["Control+Alt+H"]);
  });

  it("reports a combination another app holds, and turns shortcuts off", () => {
    const fake = registry(["Alt+Shift+H"]);
    const shortcuts = new Shortcuts(fake, { call: () => {}, mute: () => {} });
    shortcuts.apply({ call: "Alt+Shift+H", mute: null }, false);
    expect(shortcuts.active.call).toBe(false);
    shortcuts.apply({ call: "Alt+Shift+K", mute: null }, false);
    expect(shortcuts.active.call).toBe(true);
    shortcuts.apply({ call: null, mute: null }, false);
    expect(fake.held.size).toBe(0);
    expect(shortcuts.active).toEqual({ call: false, mute: false });
  });
});
