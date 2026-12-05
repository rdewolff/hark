import { BrowserWindow, nativeTheme, screen, session, shell } from "electron";

import { boundsVisible, type PrefsStore } from "./prefs.ts";
import { ORIGIN } from "./request.ts";

const SIZE = { width: 440, height: 720, minWidth: 360, minHeight: 520 };

function background(): string {
  return nativeTheme.shouldUseDarkColors ? "#000000" : "#fcfcfc";
}

function overlay() {
  return nativeTheme.shouldUseDarkColors
    ? { color: "#000000", symbolColor: "#e5e5e5", height: 52 }
    : { color: "#fcfcfc", symbolColor: "#27272a", height: 52 };
}

/** Opens https links outside; everything else is refused. */
export function openOutside(url: string): void {
  if (url.startsWith("https://")) void shell.openExternal(url).catch(() => {});
}

/** Only the app's own page may use the microphone (audio only), pick a speaker, or copy. */
export function lockDownSession(): void {
  const allowed = (url: string | undefined) =>
    typeof url === "string" && (url === ORIGIN || url.startsWith(`${ORIGIN}/`));
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    const url = details.requestingUrl ?? contents.getURL();
    if (!allowed(url)) return callback(false);
    if (permission === "media") {
      const types = (details as { mediaTypes?: string[] }).mediaTypes ?? [];
      return callback(types.length > 0 && types.every((type) => type === "audio"));
    }
    callback(permission === "speaker-selection" || permission === "clipboard-sanitized-write");
  });
  session.defaultSession.setPermissionCheckHandler((_contents, permission, origin, details) => {
    if (!allowed(origin ?? details.requestingUrl)) return false;
    if (permission === "media") return (details as { mediaType?: string }).mediaType !== "video";
    return permission === "speaker-selection" || permission === "clipboard-sanitized-write";
  });
}

export interface WindowOptions {
  prefs: PrefsStore;
  preload: string;
  /** Started at login, or in a test: the window loads but is not shown. */
  hidden: boolean;
  devTools: boolean;
  /** Passed to the preload as `process.argv` entries. */
  args: string[];
  /** Whether a close should really close (the app is quitting). */
  quitting: () => boolean;
  /** The first time the window is hidden by closing it. */
  onFirstHide: () => void;
}

/** One window, hidden on close and never destroyed until the app quits. */
export function createWindow(options: WindowOptions): BrowserWindow {
  const saved = options.prefs.get().window;
  const bounds =
    saved &&
    boundsVisible(
      saved,
      screen.getAllDisplays().map((display) => display.workArea),
    )
      ? saved
      : undefined;
  const window = new BrowserWindow({
    ...SIZE,
    ...bounds,
    show: false,
    title: "Hark",
    backgroundColor: background(),
    ...(process.platform === "darwin"
      ? { titleBarStyle: "hiddenInset" as const }
      : { titleBarStyle: "hidden" as const, titleBarOverlay: overlay() }),
    webPreferences: {
      preload: options.preload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      // A call started from the tray or a shortcut has no click in the page.
      autoplayPolicy: "no-user-gesture-required",
      spellcheck: false,
      devTools: options.devTools,
      additionalArguments: options.args,
    },
  });
  window.setMenuBarVisibility(false);

  if (!options.hidden) window.once("ready-to-show", () => window.show());

  nativeTheme.on("updated", () => {
    if (window.isDestroyed()) return;
    window.setBackgroundColor(background());
    if (process.platform !== "darwin") window.setTitleBarOverlay(overlay());
  });

  const saveBounds = () => {
    if (window.isDestroyed() || window.isMinimized() || window.isFullScreen()) return;
    const next = window.getBounds();
    options.prefs.update((current) => ({ ...current, window: next }));
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const later = () => {
    clearTimeout(timer);
    timer = setTimeout(saveBounds, 500);
  };
  window.on("resize", later);
  window.on("move", later);

  window.on("close", (event) => {
    if (options.quitting()) return;
    event.preventDefault();
    window.hide();
    options.onFirstHide();
  });

  const contents = window.webContents;
  contents.setWindowOpenHandler(({ url }) => {
    openOutside(url);
    return { action: "deny" };
  });
  contents.on("will-navigate", (event, url) => {
    if (url.startsWith(`${ORIGIN}/`)) return;
    event.preventDefault();
    openOutside(url);
  });
  contents.on("will-attach-webview", (event) => event.preventDefault());
  return window;
}

export function showWindow(window: BrowserWindow | undefined): void {
  if (!window || window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}
