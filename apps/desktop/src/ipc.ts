import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from "electron";
import type { BootState, DesktopPrefs, MicrophoneStatus, UpdateState } from "@hark/core/desktop";

import { trustedSender } from "./request.ts";

/** What the bridge reaches in the main process. */
export interface BridgeHandlers {
  boot: { get(): BootState; retry(): Promise<BootState>; replaceOther(): Promise<BootState> };
  callReport(state: { phase: string; muted: boolean }): void;
  microphone: {
    status(): MicrophoneStatus;
    request(): Promise<MicrophoneStatus>;
    openSystemSettings(): Promise<void>;
  };
  prefs: {
    get(): DesktopPrefs;
    set(patch: Partial<Omit<DesktopPrefs, "shortcutsActive">>): DesktopPrefs;
  };
  updates: { get(): UpdateState; check(): Promise<UpdateState>; install(): Promise<void> };
  app: {
    relaunch(): void;
    showLog(): void;
    openConfigFile(): Promise<void>;
    openExternal(url: string): void;
    quit(): void;
  };
}

function senderUrl(event: IpcMainInvokeEvent | IpcMainEvent): string | undefined {
  return event.senderFrame?.url;
}

/** Every bridge call is refused unless it comes from the app's own page. */
export function registerBridge(handlers: BridgeHandlers): void {
  const handle = (channel: string, run: (...args: any[]) => unknown) =>
    ipcMain.handle(channel, (event, ...args: unknown[]) => {
      if (!trustedSender(senderUrl(event))) throw new Error("Refused: not the app's own page.");
      return run(...args);
    });
  handle("hark:boot.get", () => handlers.boot.get());
  handle("hark:boot.retry", () => handlers.boot.retry());
  handle("hark:boot.replace-other", () => handlers.boot.replaceOther());
  handle("hark:microphone.status", () => handlers.microphone.status());
  handle("hark:microphone.request", () => handlers.microphone.request());
  handle("hark:microphone.open-settings", () => handlers.microphone.openSystemSettings());
  handle("hark:prefs.get", () => handlers.prefs.get());
  handle("hark:prefs.set", (patch: unknown) =>
    handlers.prefs.set(typeof patch === "object" && patch !== null ? patch : {}),
  );
  handle("hark:updates.get", () => handlers.updates.get());
  handle("hark:updates.check", () => handlers.updates.check());
  handle("hark:updates.install", () => handlers.updates.install());
  handle("hark:app.relaunch", () => handlers.app.relaunch());
  handle("hark:app.show-log", () => handlers.app.showLog());
  handle("hark:app.open-config", () => handlers.app.openConfigFile());
  handle("hark:app.open-external", (url: unknown) => {
    if (typeof url === "string") handlers.app.openExternal(url);
  });
  handle("hark:app.quit", () => handlers.app.quit());
  ipcMain.on("hark:call.report", (event, state: unknown) => {
    if (!trustedSender(senderUrl(event))) return;
    const value = state as { phase?: unknown; muted?: unknown } | null;
    if (typeof value?.phase === "string")
      handlers.callReport({ phase: value.phase, muted: value.muted === true });
  });
}
