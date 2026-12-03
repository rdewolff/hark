/** What `globalShortcut` offers, injected so the logic is unit-tested without Electron. */
export interface ShortcutRegistry {
  register(accelerator: string, callback: () => void): boolean;
  unregister(accelerator: string): void;
  isRegistered(accelerator: string): boolean;
}

/**
 * The two global shortcuts: call or hang up, registered while the app runs, and mute, registered
 * only during a call. A combination another app holds is reported inactive, never forced.
 */
export class Shortcuts {
  private registry: ShortcutRegistry;
  private held: { call: string | null; mute: string | null } = { call: null, mute: null };
  readonly active = { call: false, mute: false };
  private readonly actions: { call: () => void; mute: () => void };

  constructor(registry: ShortcutRegistry, actions: { call: () => void; mute: () => void }) {
    this.registry = registry;
    this.actions = actions;
  }

  /** Brings the registrations in line with the preferences and whether a call is open. */
  apply(shortcuts: { call: string | null; mute: string | null }, inCall: boolean): void {
    this.active.call = this.set("call", shortcuts.call);
    if (inCall) this.active.mute = this.set("mute", shortcuts.mute);
    else {
      this.set("mute", null);
      // Outside a call the mute shortcut is not held; report whether it could be.
      this.active.mute = shortcuts.mute ? !this.registry.isRegistered(shortcuts.mute) : false;
    }
  }

  private set(which: "call" | "mute", accelerator: string | null): boolean {
    const current = this.held[which];
    if (current === accelerator && accelerator) return true;
    if (current) {
      this.registry.unregister(current);
      this.held[which] = null;
    }
    if (!accelerator) return false;
    // Held by something else in this app, or by another app: report it, never take it.
    if (this.registry.isRegistered(accelerator)) return false;
    let ok = false;
    try {
      ok = this.registry.register(accelerator, this.actions[which]);
    } catch {
      ok = false; // not a valid accelerator
    }
    if (ok) this.held[which] = accelerator;
    return ok;
  }

  clear(): void {
    this.set("call", null);
    this.set("mute", null);
  }
}
