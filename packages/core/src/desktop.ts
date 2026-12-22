/**
 * The desktop app's bridge, `window.harkDesktop`, exposed by its preload script. Types only, so the
 * web app and the preload agree. Everything else the app's window needs goes over HTTP.
 */
import type { CallPhase } from "./call.ts";

export type MicrophoneStatus = "granted" | "denied" | "not-determined" | "restricted" | "unknown";

export type BootState =
  | { state: "running"; remoteOrigin?: string }
  | {
      state: "blocked";
      reason: "other_gateway";
      other: { pid: number | null; host: "app" | "cli" | null; version: string | null };
      canStop: boolean;
      /** What `replaceOther` would run, shown to the user first. */
      stopCommand: string | null;
    }
  | { state: "blocked"; reason: "invalid_file"; file: string; message: string }
  | { state: "blocked"; reason: "crashed"; message: string };

export interface DesktopPrefs {
  /** Set by the Finish screen. Until then every setup step is shown, the microphone step included. */
  setupCompleted: boolean;
  launchAtLogin: boolean;
  /** Whether Hark appears in the macOS Dock. */
  showInDock: boolean;
  /** Electron accelerators; `null` turns a shortcut off. */
  shortcuts: { call: string | null; mute: string | null };
  /** Whether each accelerator is currently registered; false means another app holds it. */
  shortcutsActive: { call: boolean; mute: boolean };
}

export type UpdateState =
  | { status: "off" }
  | { status: "idle" | "checking"; checkedAt: string | null }
  | { status: "downloading"; version: string; percent: number }
  | { status: "ready"; version: string }
  | { status: "error"; message: string; checkedAt: string | null };

export type CallCommand = "start" | "hang-up" | "toggle-mute";
export type DesktopView = "main" | "settings" | "settings-t3" | "settings-about" | "pair-phone";

export interface DesktopBridge {
  platform: "darwin" | "win32";
  appVersion: string;
  boot: {
    get(): Promise<BootState>;
    retry(): Promise<BootState>;
    /** Stops the other gateway when `canStop` is true, then retries. */
    replaceOther(): Promise<BootState>;
  };
  call: {
    report(state: { phase: CallPhase | "idle"; muted: boolean }): void;
    onCommand(listener: (command: CallCommand) => void): () => void;
  };
  ui: { onNavigate(listener: (view: DesktopView) => void): () => void };
  microphone: {
    status(): Promise<MicrophoneStatus>;
    /** macOS: shows the system prompt if it was never answered; it cannot be shown twice. Windows: returns the status. */
    request(): Promise<MicrophoneStatus>;
    openSystemSettings(): Promise<void>;
  };
  prefs: {
    get(): Promise<DesktopPrefs>;
    set(patch: Partial<Omit<DesktopPrefs, "shortcutsActive">>): Promise<DesktopPrefs>;
  };
  updates: {
    get(): Promise<UpdateState>;
    check(): Promise<UpdateState>;
    /** Quits and installs. Refused while a call is open. */
    install(): Promise<void>;
    onChange(listener: (state: UpdateState) => void): () => void;
  };
  app: {
    relaunch(): Promise<void>;
    /** Reveals hark.log. */
    showLog(): Promise<void>;
    /** Creates config.json as {} if missing, then opens it. */
    openConfigFile(): Promise<void>;
    /** Opens an https link in the default browser. */
    openExternal(url: string): Promise<void>;
    quit(): Promise<void>;
  };
}
