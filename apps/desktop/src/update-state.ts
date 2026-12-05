import type { UpdateState } from "@hark/core/desktop";

/** What electron-updater reports, reduced to `UpdateState` (§6.3). Pure, so unit-tested. */
export type UpdaterEvent =
  | { type: "checking" }
  | { type: "available"; version: string }
  | { type: "not-available" }
  | { type: "progress"; percent: number }
  | { type: "downloaded"; version: string }
  | { type: "error"; message: string };

export function nextUpdateState(state: UpdateState, event: UpdaterEvent, now: string): UpdateState {
  if (state.status === "off") return state;
  const checkedAt = "checkedAt" in state ? state.checkedAt : null;
  switch (event.type) {
    case "checking":
      // A download in progress or a ready update is not forgotten by a periodic check.
      return state.status === "downloading" || state.status === "ready"
        ? state
        : { status: "checking", checkedAt };
    case "available":
      return { status: "downloading", version: event.version, percent: 0 };
    case "progress":
      return state.status === "downloading"
        ? { ...state, percent: Math.max(0, Math.min(100, event.percent)) }
        : state;
    case "downloaded":
      return { status: "ready", version: event.version };
    case "not-available":
      return state.status === "ready" ? state : { status: "idle", checkedAt: now };
    case "error":
      return state.status === "ready"
        ? state
        : { status: "error", message: shortMessage(event.message), checkedAt: now };
  }
}

/** The first line, without a URL's query string (it can carry tokens), at most 200 characters. */
export function shortMessage(message: string): string {
  const first = message.split(/\r?\n/)[0] ?? "";
  return first.replace(/(https?:\/\/[^\s?]+)\?\S*/g, "$1").slice(0, 200);
}
