import type { DesktopBridge } from "@hark/core";

/** The desktop app's bridge, when this page runs in the app's own window. */
export const desktop: DesktopBridge | null =
  typeof window !== "undefined"
    ? ((window as unknown as { harkDesktop?: DesktopBridge }).harkDesktop ?? null)
    : null;

// The title-bar CSS: the header is the window's drag region, clear of the window buttons.
if (desktop) document.documentElement.dataset.desktop = desktop.platform;
