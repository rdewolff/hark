import { app, type BrowserWindow, globalShortcut, Menu, Notification } from "electron";
import type { DesktopView } from "@hark/core/desktop";
import { selectTarget } from "@hark/gateway/lib";

import type { Boot } from "./boot.ts";
import type { CallTracker } from "./calls.ts";
import type { PrefsStore } from "./prefs.ts";
import { Shortcuts } from "./shortcuts.ts";
import { TrayIcon } from "./tray.ts";
import { type TrayAction, trayState } from "./tray-model.ts";
import { showWindow } from "./window.ts";

const UNOFFICIAL =
  "Hark is an independent project. It is not affiliated with or endorsed by T3 Tools, Inc. T3 Code is their trademark.";

export interface PresenceDeps {
  prefs: PrefsStore;
  boot: Boot;
  calls: CallTracker;
  window: () => BrowserWindow | undefined;
  command: (name: "start" | "hang-up" | "toggle-mute") => void;
  trayDir: string;
  /** Login items are only changed for a real, packaged run. */
  manageLoginItem: boolean;
  /** No system notification in the end-to-end tests. */
  notify: boolean;
  updates: { ready: () => boolean; install: () => void; check: () => void };
}

/**
 * What makes a voice tool reachable without finding its window (D8): the tray icon and menu, two
 * global shortcuts, start at login, the macOS application menu, the close notice.
 */
export class Presence {
  readonly tray: TrayIcon;
  readonly shortcuts: Shortcuts;
  /** The login item last set (or that would have been set in a test run). */
  loginItem: { openAtLogin: boolean; args: string[] } | null = null;
  private t3Running = true;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly deps: PresenceDeps;

  constructor(deps: PresenceDeps) {
    this.deps = deps;
    this.tray = new TrayIcon({
      dir: deps.trayDir,
      platform: process.platform,
      onAction: (action) => this.act(action),
      onToggleWindow: () => {
        const window = deps.window();
        if (window?.isVisible() && window.isFocused()) window.hide();
        else showWindow(window);
      },
    });
    this.shortcuts = new Shortcuts(globalShortcut, {
      call: () => this.act(deps.calls.inCall ? "hang-up" : "call"),
      mute: () => deps.command("toggle-mute"),
    });
    deps.calls.onChange(() => {
      this.applyShortcuts();
      this.refresh();
    });
    deps.boot.onChange(() => this.refresh());
    this.applyPrefs();
    this.setMenu();
    this.tick();
  }

  navigate(view: DesktopView): void {
    const window = this.deps.window();
    showWindow(window);
    window?.webContents.send("hark:ui.navigate", view);
  }

  act(action: TrayAction): void {
    const { calls, command } = this.deps;
    switch (action) {
      case "call":
        if (!this.setupReady()) this.navigate("main");
        else command("start");
        return;
      case "hang-up":
        if (this.deps.boot.remote) command("hang-up");
        else void calls.hangUp();
        return;
      case "mute":
        command("toggle-mute");
        return;
      case "open":
        this.navigate("main");
        return;
      case "pair-phone":
        this.navigate("pair-phone");
        return;
      case "settings":
        this.navigate("settings");
        return;
      case "install-update":
        this.deps.updates.install();
        return;
      case "quit":
        app.quit();
    }
  }

  private setupReady(): boolean {
    if (this.deps.boot.remote) return true;
    const snapshot = this.deps.boot.running?.gateway.snapshot();
    return Boolean(
      this.deps.prefs.get().setupCompleted &&
      snapshot?.environment.signedIn &&
      snapshot.voiceConfigured,
    );
  }

  /** The preferences took effect: shortcuts and the login item. */
  applyPrefs(): void {
    this.applyShortcuts();
    const { launchAtLogin, setupCompleted } = this.deps.prefs.get();
    // Until setup is finished, Hark does not add itself to the login items.
    const next = { openAtLogin: setupCompleted && launchAtLogin, args: ["--hidden"] };
    if (this.deps.manageLoginItem) app.setLoginItemSettings(next);
    this.loginItem = next;
    this.refresh();
  }

  private applyShortcuts(): void {
    this.shortcuts.apply(this.deps.prefs.get().shortcuts, this.deps.calls.inCall);
  }

  /** Redraws the tray: every second during a call (the timer), every 5 seconds otherwise. */
  refresh(): void {
    const { boot, calls, prefs } = this.deps;
    const gateway = boot.running?.gateway;
    const snapshot = gateway?.snapshot();
    const view = calls.view();
    const state = trayState({
      blocked: boot.state.state === "blocked",
      setupComplete: Boolean(boot.remote) || prefs.get().setupCompleted,
      signedIn: snapshot?.environment.signedIn ?? Boolean(boot.remote),
      voiceConfigured: snapshot?.voiceConfigured ?? Boolean(boot.remote),
      t3Running: this.t3Running,
      waiting: snapshot?.inbox.length ?? 0,
      call: { inCall: calls.inCall, phase: view.phase, muted: view.muted, since: view.since },
    });
    this.tray.render(state, {
      now: Date.now(),
      updateReady: this.deps.updates.ready(),
      setupComplete: !boot.remote && prefs.get().setupCompleted,
    });
  }

  private tick(): void {
    const gateway = this.deps.boot.running?.gateway;
    if (gateway && !this.deps.calls.inCall)
      void gateway.targets(5_000).then((targets) => {
        this.t3Running = selectTarget(targets, gateway.config.t3Target)?.running ?? false;
      });
    this.refresh();
    this.timer = setTimeout(() => this.tick(), this.deps.calls.inCall ? 1_000 : 5_000);
    this.timer.unref?.();
  }

  /** "Hark keeps running in the menu bar", the first time the window is closed. */
  closeNotice(): void {
    if (this.deps.prefs.get().closeNoticeShown) return;
    this.deps.prefs.update((current) => ({ ...current, closeNoticeShown: true }));
    if (!this.deps.notify || !Notification.isSupported()) return;
    new Notification({
      title: "Hark",
      body:
        process.platform === "darwin"
          ? "Hark keeps running in the menu bar."
          : "Hark keeps running in the system tray.",
      silent: true,
    }).show();
  }

  private setMenu(): void {
    if (process.platform !== "darwin") {
      Menu.setApplicationMenu(null);
      return;
    }
    app.setAboutPanelOptions({
      applicationName: "Hark",
      applicationVersion: app.getVersion(),
      credits: UNOFFICIAL,
    });
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        {
          label: "Hark",
          submenu: [
            { role: "about", label: "About Hark" },
            { type: "separator" },
            {
              label: "Settings…",
              accelerator: "Command+,",
              click: () => this.navigate("settings"),
            },
            {
              label: "Check for Updates…",
              click: () => {
                this.deps.updates.check();
                this.navigate("settings-about");
              },
            },
            { type: "separator" },
            { role: "hide", label: "Hide Hark" },
            { role: "hideOthers" },
            { role: "unhide" },
            { type: "separator" },
            { role: "quit", label: "Quit Hark" },
          ],
        },
        { role: "editMenu" },
        { role: "windowMenu" },
      ]),
    );
  }

  destroy(): void {
    clearTimeout(this.timer);
    this.shortcuts.clear();
    this.tray.destroy();
  }
}
