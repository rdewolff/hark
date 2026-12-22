import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DesktopPrefs } from "@hark/core/desktop";
import { writeFileAtomic } from "@hark/gateway/lib";

/** `~/.hark/desktop.json`: the app's own settings. */
export interface StoredPrefs {
  version: 1;
  setupCompleted: boolean;
  launchAtLogin: boolean;
  showInDock: boolean;
  shortcuts: { call: string | null; mute: string | null };
  window: { x: number; y: number; width: number; height: number } | null;
  closeNoticeShown: boolean;
}

/** Windows avoids Ctrl+Alt, which is AltGr on many keyboards. */
export function defaultShortcuts(platform: NodeJS.Platform): StoredPrefs["shortcuts"] {
  return platform === "darwin"
    ? { call: "Control+Alt+H", mute: "Control+Alt+M" }
    : { call: "Alt+Shift+H", mute: "Alt+Shift+M" };
}

export function defaultPrefs(platform: NodeJS.Platform): StoredPrefs {
  return {
    version: 1,
    setupCompleted: false,
    launchAtLogin: false,
    showInDock: true,
    shortcuts: defaultShortcuts(platform),
    window: null,
    closeNoticeShown: false,
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const shortcut = (value: unknown, fallback: string | null) =>
  value === null ? null : typeof value === "string" && value.trim() ? value : fallback;

/** Reads what it can and falls back field by field: a damaged file never blocks the app. */
export function parsePrefs(raw: unknown, platform: NodeJS.Platform): StoredPrefs {
  const defaults = defaultPrefs(platform);
  if (!isRecord(raw)) return defaults;
  const shortcuts = isRecord(raw.shortcuts) ? raw.shortcuts : {};
  const window = isRecord(raw.window) ? raw.window : null;
  const bounds =
    window &&
    ["x", "y", "width", "height"].every((key) => Number.isFinite(window[key])) &&
    Number(window.width) > 0 &&
    Number(window.height) > 0
      ? {
          x: Number(window.x),
          y: Number(window.y),
          width: Number(window.width),
          height: Number(window.height),
        }
      : null;
  return {
    version: 1,
    setupCompleted: raw.setupCompleted === true,
    launchAtLogin: raw.launchAtLogin === true,
    showInDock: raw.showInDock !== false,
    shortcuts: {
      call: shortcut(shortcuts.call, defaults.shortcuts.call),
      mute: shortcut(shortcuts.mute, defaults.shortcuts.mute),
    },
    window: bounds,
    closeNoticeShown: raw.closeNoticeShown === true,
  };
}

/** Applies what the page may change. */
export function applyPatch(
  current: StoredPrefs,
  patch: Partial<Omit<DesktopPrefs, "shortcutsActive">>,
): StoredPrefs {
  const next = { ...current, shortcuts: { ...current.shortcuts } };
  if (typeof patch.setupCompleted === "boolean") next.setupCompleted = patch.setupCompleted;
  if (typeof patch.launchAtLogin === "boolean") next.launchAtLogin = patch.launchAtLogin;
  if (typeof patch.showInDock === "boolean") next.showInDock = patch.showInDock;
  if (patch.shortcuts) {
    if ("call" in patch.shortcuts) next.shortcuts.call = shortcut(patch.shortcuts.call, null);
    if ("mute" in patch.shortcuts) next.shortcuts.mute = shortcut(patch.shortcuts.mute, null);
  }
  return next;
}

/** Whether saved bounds still intersect one of the displays' work areas. */
export function boundsVisible(
  bounds: { x: number; y: number; width: number; height: number },
  displays: Array<{ x: number; y: number; width: number; height: number }>,
): boolean {
  return displays.some(
    (area) =>
      bounds.x < area.x + area.width &&
      bounds.x + bounds.width > area.x &&
      bounds.y < area.y + area.height &&
      bounds.y + bounds.height > area.y,
  );
}

export class PrefsStore {
  readonly path: string;
  private value: StoredPrefs;
  private readonly platform: NodeJS.Platform;

  constructor(home: string, platform: NodeJS.Platform = process.platform) {
    this.path = join(home, "desktop.json");
    this.platform = platform;
    this.value = this.load();
  }

  private load(): StoredPrefs {
    if (!existsSync(this.path)) return defaultPrefs(this.platform);
    try {
      return parsePrefs(JSON.parse(readFileSync(this.path, "utf8")), this.platform);
    } catch {
      return defaultPrefs(this.platform);
    }
  }

  get(): StoredPrefs {
    return this.value;
  }

  update(change: (current: StoredPrefs) => StoredPrefs): StoredPrefs {
    this.value = change(this.value);
    writeFileAtomic(this.path, `${JSON.stringify(this.value, null, 2)}\n`);
    return this.value;
  }
}
