import type { Gateway } from "@hark/gateway/lib";

/** What the main process knows of the call: the gateway's hub, and the page's own reports. */
export interface CallView {
  /** The gateway's open call. */
  callId: string | null;
  /** The page's phase ("listening", "speaking"…), or the hub's state when the page is quiet. */
  phase: string;
  muted: boolean;
  since: number;
}

const PAGE_STALE_MS = 5_000;

/**
 * Follows the call for the tray, the shortcuts and the sleep blocker. The page reports its phase
 * and mute; if it has not reported for 5 seconds during a call, the hub's state is used instead.
 */
export class CallTracker {
  private gateway: Gateway | undefined;
  private unsubscribe: (() => void) | undefined;
  private callId: string | null = null;
  private hubState = "closed";
  private since = 0;
  private page: { phase: string; muted: boolean; at: number } = {
    phase: "idle",
    muted: false,
    at: 0,
  };
  private readonly listeners = new Set<(view: CallView) => void>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** Follows a (new) running gateway; `undefined` while blocked. */
  attach(gateway: Gateway | undefined): void {
    if (gateway === this.gateway) return;
    this.unsubscribe?.();
    this.gateway = gateway;
    this.unsubscribe = undefined;
    const open = gateway?.snapshot().call ?? null;
    this.callId = open?.callId ?? null;
    this.hubState = open?.state ?? "closed";
    this.since = open ? Date.parse(open.startedAt) : 0;
    if (gateway)
      this.unsubscribe = gateway.hub.subscribe((event) => {
        if (event.type !== "call") return;
        if (event.state === "closed") {
          if (event.callId === this.callId || event.callId === null) {
            this.callId = null;
            this.hubState = "closed";
          }
        } else {
          if (event.callId !== this.callId) this.since = this.now();
          this.callId = event.callId;
          this.hubState = event.state;
        }
        this.emit();
      });
    this.emit();
  }

  /** The page's report (`call.report`). */
  report(state: { phase: string; muted: boolean }): void {
    const now = this.now();
    if (!this.gateway) {
      if (state.phase === "idle" || state.phase === "closed") this.since = 0;
      else if (!this.inCall) this.since = now;
    }
    this.page = { ...state, at: now };
    this.emit();
  }

  get inCall(): boolean {
    const view = this.view();
    return view.callId !== null || (view.phase !== "idle" && view.phase !== "closed");
  }

  view(): CallView {
    const pageFresh = this.now() - this.page.at < PAGE_STALE_MS || this.callId === null;
    const pageInCall = this.page.phase !== "idle" && this.page.phase !== "closed";
    if (this.callId === null && !pageInCall)
      return { callId: null, phase: "idle", muted: false, since: 0 };
    return {
      callId: this.callId,
      phase: pageFresh && pageInCall ? this.page.phase : this.hubState,
      muted: pageFresh ? this.page.muted : false,
      since: this.since || this.page.at,
    };
  }

  /** Ends the call in the gateway directly, so it works with a stuck page. */
  async hangUp(): Promise<void> {
    if (this.callId && this.gateway) await this.gateway.endCall(this.callId).catch(() => {});
  }

  onChange(listener: (view: CallView) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    const view = this.view();
    for (const listener of this.listeners) listener(view);
  }
}
