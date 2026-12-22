// Hark for macOS and Windows: the gateway in the main process, the web app in one window served
// through the `hark-app://` scheme, a tray icon, shortcuts and updates (SPEC-DESKTOP.md).
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { app, type BrowserWindow, shell, systemPreferences } from "electron";
import type { DesktopPrefs, MicrophoneStatus, UpdateState } from "@hark/core/desktop";
import { defaultRun, harkHome, log, VERSION, writeFileAtomic } from "@hark/gateway/lib";

import { Boot } from "./boot.ts";
import { CallTracker } from "./calls.ts";
import { SleepBlocker } from "./power.ts";
import { Presence } from "./presence.ts";
import { Updates } from "./updates.ts";
import { registerBridge } from "./ipc.ts";
import { logFileSink } from "./logfile.ts";
import { applyPatch, PrefsStore } from "./prefs.ts";
import { handleScheme, registerScheme } from "./protocol.ts";
import { ORIGIN } from "./request.ts";
import { fakeSealer, safeStorageSealer } from "./sealer.ts";
import { runSelfTest } from "./selftest.ts";
import { createWindow, lockDownSession, openOutside, showWindow } from "./window.ts";

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv;
const selfTest = argv.includes("--self-test");
/** End-to-end tests: Chromium's fake capture device, never a keychain. Ignored when packaged. */
const e2e = process.env.HARK_E2E === "1" && !app.isPackaged;

// A packaged Windows app may have no stdout or stderr; writes to them must never throw.
process.stdout.on("error", () => {});
process.stderr.on("error", () => {});

// --- Before `ready`, synchronously and in this order --------------------------------------------
app.setName("Hark");
if (selfTest) {
  // A throwaway Hark home, and no T3 Code: the self-test checks the app, not this machine's setup.
  process.env.HARK_HOME = mkdtempSync(join(tmpdir(), "hark-self-test-"));
  process.env.T3CODE_HOME = join(process.env.HARK_HOME, "no-t3");
  setTimeout(() => {
    process.stdout.write(`${JSON.stringify({ ok: false, error: "timed out" })}\n`);
    app.exit(2);
  }, 120_000).unref();
}
// A second instance with its own home (tests, a second profile) never collides with the real one.
if (process.env.HARK_HOME) app.setPath("userData", join(process.env.HARK_HOME, "desktop-profile"));
registerScheme();
if (selfTest || e2e) {
  app.commandLine.appendSwitch("use-fake-device-for-media-stream");
  app.commandLine.appendSwitch("use-fake-ui-for-media-stream");
}

let window: BrowserWindow | undefined;
/** The running pieces, for the tray, the shortcuts and the end-to-end tests. */
let shell_:
  | {
      boot: Boot;
      calls: CallTracker;
      sleep: SleepBlocker;
      command: (name: "start" | "hang-up" | "toggle-mute") => void;
      window: BrowserWindow;
      presence: Presence | undefined;
      prefs: PrefsStore;
    }
  | undefined;
// The end-to-end tests reach the running pieces through the main process.
if (e2e) (globalThis as { harkShell?: () => typeof shell_ }).harkShell = () => shell_;
let quitting = false;
let stopped = false;
let shuttingDown: Promise<void> | undefined;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => showWindow(window));
  if (process.platform === "win32") app.setAppUserModelId("dev.hark.desktop");
  // Never `await` this at top level: Electron holds `ready` until the entry module has evaluated.
  app
    .whenReady()
    .then(start)
    .catch((error: unknown) => {
      // Nothing to show it in: a start that fails ends the app rather than leave a tray-less,
      // window-less process behind.
      log.error(
        `Hark did not start: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
      );
      console.error(error);
      app.exit(1);
    });
}

async function start(): Promise<void> {
  const env = process.env;
  const home = harkHome(env);
  const toFile = logFileSink(home);
  log.setSink(
    app.isPackaged
      ? toFile
      : (line) => {
          toFile(line);
          process.stderr.write(line);
        },
  );
  log.info(`Hark ${VERSION} (Electron ${process.versions.electron}) for ${home}`);

  const prefs = new PrefsStore(home);
  const hidden =
    selfTest ||
    argv.includes("--hidden") ||
    (process.platform === "darwin" && app.getLoginItemSettings().wasOpenedAtLogin === true);
  if (process.platform === "darwin" && (hidden || !prefs.get().showInDock))
    app.setActivationPolicy("accessory");
  // Development runs, the self-test and the end-to-end tests never touch the keychain; the tests
  // use a fake sealer so the vault's paths still run.
  const sealer = e2e ? fakeSealer : app.isPackaged && !selfTest ? safeStorageSealer() : undefined;
  const webRoot = join(app.getAppPath(), "dist", "web");
  const boot = new Boot({
    home,
    env,
    defaultHome: !env.HARK_HOME,
    sealer,
    webRoot,
    run: defaultRun,
    platform: process.platform,
    ...(selfTest ? { override: { listen: "127.0.0.1:0" } } : {}),
  });

  process.on("uncaughtException", (error) => void boot.crashed(error));
  process.on("unhandledRejection", (error) => void boot.crashed(error));

  let presence: Presence | undefined;
  /**
   * End the call, flush state, close the listener, release the lock: at most 5 seconds. One run,
   * however many times quit is asked for.
   */
  const shutdown = (): Promise<void> =>
    (shuttingDown ??= (async () => {
      const cap = new Promise((resolve) => setTimeout(resolve, 5_000));
      await Promise.race([boot.stop(), cap]);
      stopped = true;
    })());
  // Quit: the shutdown sequence first, whatever asked to quit (tray, menu, Cmd+Q, an update).
  // Registered before anything below can fail, so the app can always be quit.
  app.on("before-quit", (event) => {
    quitting = true;
    if (stopped) return;
    event.preventDefault();
    void shutdown().finally(() => app.quit());
  });
  app.on("will-quit", () => presence?.destroy());

  handleScheme(() => boot.app());
  lockDownSession();
  const calls = new CallTracker();
  const sleep = new SleepBlocker();
  calls.onChange(() => sleep.set(calls.inCall));
  boot.onChange(() => calls.attach(boot.running?.gateway));
  await boot.start();
  if (boot.remote && !prefs.get().setupCompleted)
    prefs.update((current) => ({ ...current, setupCompleted: true }));
  calls.attach(boot.running?.gateway);

  window = createWindow({
    prefs,
    preload: join(here, "preload.cjs"),
    hidden,
    devTools: !app.isPackaged,
    args: [`--hark-version=${app.getVersion()}`],
    quitting: () => quitting,
    onFirstHide: () => presence?.closeNotice(),
  });

  const syncDock = () => {
    if (process.platform !== "darwin" || selfTest) return;
    // A minimized window is not "visible", but it lives in the Dock: Hark must stay there with it.
    const open = window?.isVisible() || window?.isMinimized();
    app.setActivationPolicy(prefs.get().showInDock && open ? "regular" : "accessory");
  };
  window.on("show", syncDock);
  window.on("hide", syncDock);
  // macOS sends those two when the user can or can't see the window any more. Opened or closed
  // behind another app's window, or hidden as soon as it opened, it sends neither.
  window.on("close", syncDock);
  app.on("did-become-active", syncDock);
  app.on("did-resign-active", syncDock);

  /** Sends a call command to the page; a call started from outside always shows the window. */
  const command = (name: "start" | "hang-up" | "toggle-mute") => {
    if (name === "start") showWindow(window);
    window?.webContents.send("hark:call.command", name);
  };
  const updates = new Updates({
    enabled: app.isPackaged && !selfTest && !e2e && !process.env.HARK_NO_UPDATES,
    inCall: () => calls.inCall,
    beforeInstall: async () => {
      quitting = true;
      await shutdown();
    },
    installFailed: () => {
      quitting = false;
      stopped = false;
      shuttingDown = undefined;
      void boot.start();
    },
  });
  presence = selfTest
    ? undefined
    : new Presence({
        prefs,
        boot,
        calls,
        window: () => window,
        command,
        trayDir: join(here, "tray"),
        manageLoginItem: app.isPackaged,
        notify: !e2e,
        updates: {
          ready: () => updates.ready,
          install: () => void updates.install().catch((error: Error) => log.warn(error.message)),
          check: () => void updates.check(),
        },
      });

  const prefsView = (): DesktopPrefs => {
    const value = prefs.get();
    return {
      setupCompleted: value.setupCompleted,
      launchAtLogin: value.launchAtLogin,
      showInDock: value.showInDock,
      shortcuts: { ...value.shortcuts },
      shortcutsActive: { ...(presence?.shortcuts.active ?? { call: false, mute: false }) },
    };
  };

  registerBridge({
    boot: {
      get: () => boot.state,
      retry: () => boot.retry(),
      replaceOther: () => boot.replaceOther(),
    },
    callReport: (state) => calls.report(state),
    microphone: {
      status: () => microphoneStatus(),
      request: async () => {
        if (process.platform === "darwin" && !e2e && microphoneStatus() === "not-determined")
          await systemPreferences.askForMediaAccess("microphone");
        return microphoneStatus();
      },
      openSystemSettings: async () => {
        await shell.openExternal(
          process.platform === "darwin"
            ? "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"
            : "ms-settings:privacy-microphone",
        );
      },
    },
    prefs: {
      get: prefsView,
      set: (patch) => {
        prefs.update((current) => applyPatch(current, patch));
        if (typeof patch.showInDock === "boolean") syncDock();
        presence?.applyPrefs();
        return prefsView();
      },
    },
    updates: {
      get: () => updates.state,
      check: () => updates.check(),
      install: () => updates.install(),
    },
    app: {
      relaunch: () => {
        app.relaunch();
        app.quit();
      },
      showLog: () => shell.showItemInFolder(join(home, "hark.log")),
      openConfigFile: async () => {
        const path = join(home, "config.json");
        if (!existsSync(path)) writeFileAtomic(path, "{}\n");
        await shell.openPath(path);
      },
      openExternal: (url) => openOutside(url),
      quit: () => app.quit(),
    },
  });

  shell_ = { boot, calls, sleep, command, window, presence, prefs };

  // A page that dies takes its call with it: say so to the tray and the sleep blocker, end the
  // call in the gateway, and load the page again.
  const page = window;
  page.webContents.on("render-process-gone", (_event, details) => {
    log.warn(`The window's page stopped (${details.reason}).`);
    calls.report({ phase: "idle", muted: false });
    void calls.hangUp();
    if (!quitting && details.reason !== "clean-exit" && !page.isDestroyed()) page.reload();
  });

  await window.loadURL(`${ORIGIN}/`);

  if (selfTest) {
    const result = await runSelfTest(window);
    const text = JSON.stringify(result, null, 2);
    process.stdout.write(`${text}\n`);
    const out = argv.find((arg) => arg.startsWith("--self-test-out="));
    if (out) writeFileSync(out.slice("--self-test-out=".length), `${text}\n`);
    await boot.stop();
    stopped = true;
    app.exit(result.ok ? 0 : 1);
    return;
  }

  updates.onChange((state: UpdateState) => {
    window?.webContents.send("hark:updates.changed", state);
    presence?.refresh();
  });
  updates.start();

  app.on("activate", () => showWindow(window));
  app.on("window-all-closed", () => {
    // The window is only ever hidden; nothing to do.
  });
}

function microphoneStatus(): MicrophoneStatus {
  if (e2e) return "granted";
  try {
    return systemPreferences.getMediaAccessStatus("microphone") as MicrophoneStatus;
  } catch {
    return "unknown";
  }
}
