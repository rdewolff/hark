import type { UpdateState } from "@hark/core/desktop";
import { log } from "@hark/gateway/lib";
import electronUpdater from "electron-updater";

import { nextUpdateState, type UpdaterEvent } from "./update-state.ts";

const { autoUpdater } = electronUpdater;
const EVERY_MS = 4 * 3_600_000;

/**
 * Updates from GitHub Releases (§12.4): downloaded in the background, installed on quit or on
 * request, never during a call. Off unless packaged and not a test run.
 */
export class Updates {
  state: UpdateState;
  private readonly listeners = new Set<(state: UpdateState) => void>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly options: {
    enabled: boolean;
    inCall: () => boolean;
    /** The shutdown sequence (end the call, flush, release the lock) before the app quits. */
    beforeInstall: () => Promise<void>;
  };

  constructor(options: Updates["options"]) {
    this.options = options;
    this.state = options.enabled ? { status: "idle", checkedAt: null } : { status: "off" };
  }

  start(): void {
    if (!this.options.enabled) return;
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.allowPrerelease = false;
    autoUpdater.logger = null;
    const on = (event: UpdaterEvent) => this.apply(event);
    autoUpdater.on("checking-for-update", () => on({ type: "checking" }));
    autoUpdater.on("update-available", (info) => on({ type: "available", version: info.version }));
    autoUpdater.on("update-not-available", () => on({ type: "not-available" }));
    autoUpdater.on("download-progress", (progress) =>
      on({ type: "progress", percent: progress.percent }),
    );
    autoUpdater.on("update-downloaded", (info) =>
      on({ type: "downloaded", version: info.version }),
    );
    autoUpdater.on("error", (error) => on({ type: "error", message: error.message }));
    void this.check();
    this.timer = setInterval(() => void this.check(), EVERY_MS);
    this.timer.unref();
  }

  private apply(event: UpdaterEvent): void {
    const next = nextUpdateState(this.state, event, new Date().toISOString());
    if (next === this.state) return;
    this.state = next;
    if (event.type === "error") log.warn(`Update check failed: ${event.message}`);
    if (event.type === "downloaded") log.info(`Hark ${event.version} is ready to install.`);
    for (const listener of this.listeners) listener(next);
  }

  async check(): Promise<UpdateState> {
    if (!this.options.enabled) return this.state;
    try {
      await autoUpdater.checkForUpdates();
    } catch (error) {
      this.apply({ type: "error", message: (error as Error).message });
    }
    return this.state;
  }

  get ready(): boolean {
    return this.state.status === "ready";
  }

  /** Quits and installs. Refused while a call is open. */
  async install(): Promise<void> {
    if (!this.ready) return;
    if (this.options.inCall()) throw new Error("Hang up first: Hark restarts to update.");
    await this.options.beforeInstall();
    autoUpdater.quitAndInstall();
  }

  onChange(listener: (state: UpdateState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  stop(): void {
    clearInterval(this.timer);
  }
}
