// The bridge is the only thing the page gets from Electron. Sandboxed, so this bundles to CommonJS.
import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type { DesktopBridge } from "@hark/core/desktop";

const invoke = (channel: string, ...args: unknown[]) => ipcRenderer.invoke(channel, ...args);

function listen<T>(channel: string, listener: (value: T) => void): () => void {
  const wrapped = (_event: IpcRendererEvent, value: T) => listener(value);
  ipcRenderer.on(channel, wrapped);
  return () => {
    ipcRenderer.removeListener(channel, wrapped);
  };
}

const versionArg = process.argv.find((arg) => arg.startsWith("--hark-version="));

const bridge: DesktopBridge = {
  platform: process.platform === "win32" ? "win32" : "darwin",
  appVersion: versionArg ? versionArg.slice("--hark-version=".length) : "",
  boot: {
    get: () => invoke("hark:boot.get"),
    retry: () => invoke("hark:boot.retry"),
    replaceOther: () => invoke("hark:boot.replace-other"),
  },
  call: {
    report: (state) => ipcRenderer.send("hark:call.report", state),
    onCommand: (listener) => listen("hark:call.command", listener),
  },
  ui: { onNavigate: (listener) => listen("hark:ui.navigate", listener) },
  microphone: {
    status: () => invoke("hark:microphone.status"),
    request: () => invoke("hark:microphone.request"),
    openSystemSettings: () => invoke("hark:microphone.open-settings"),
  },
  prefs: {
    get: () => invoke("hark:prefs.get"),
    set: (patch) => invoke("hark:prefs.set", patch),
  },
  updates: {
    get: () => invoke("hark:updates.get"),
    check: () => invoke("hark:updates.check"),
    install: () => invoke("hark:updates.install"),
    onChange: (listener) => listen("hark:updates.changed", listener),
  },
  app: {
    relaunch: () => invoke("hark:app.relaunch"),
    showLog: () => invoke("hark:app.show-log"),
    openConfigFile: () => invoke("hark:app.open-config"),
    openExternal: (url) => invoke("hark:app.open-external", url),
    quit: () => invoke("hark:app.quit"),
  },
};

contextBridge.exposeInMainWorld("harkDesktop", bridge);
