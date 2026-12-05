/** The tray's state, and the icon and menu drawn from it (§6.4, §11.3). Pure, so unit-tested. */
export type TrayState =
  | { kind: "blocked" }
  /** Not signed in, or no key, or setup never finished. */
  | { kind: "setup" }
  | { kind: "idle"; t3Running: boolean; waiting: number }
  | { kind: "call"; phase: string; muted: boolean; since: number };

export interface TrayInputs {
  blocked: boolean;
  setupComplete: boolean;
  signedIn: boolean;
  voiceConfigured: boolean;
  t3Running: boolean;
  waiting: number;
  call: { inCall: boolean; phase: string; muted: boolean; since: number };
}

export function trayState(inputs: TrayInputs): TrayState {
  if (inputs.blocked) return { kind: "blocked" };
  if (inputs.call.inCall)
    return {
      kind: "call",
      phase: inputs.call.phase,
      muted: inputs.call.muted,
      since: inputs.call.since,
    };
  if (!inputs.setupComplete || !inputs.signedIn || !inputs.voiceConfigured)
    return { kind: "setup" };
  return { kind: "idle", t3Running: inputs.t3Running, waiting: inputs.waiting };
}

const PHASE_WORDS: Record<string, string> = {
  connecting: "Connecting",
  standby: "Listening",
  listening: "Listening",
  active: "Listening",
  speaking: "Speaking",
  working: "Working",
  closing: "Ending",
};

export function duration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1_000));
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, "0")}`;
}

export function statusLine(state: TrayState, now: number): string {
  switch (state.kind) {
    case "blocked":
      return "Another Hark is running";
    case "setup":
      return "Finish setting up Hark";
    case "idle":
      if (!state.t3Running) return "T3 Code isn't running";
      if (state.waiting > 0)
        return `${state.waiting} update${state.waiting === 1 ? "" : "s"} waiting. Call to hear them.`;
      return "Ready";
    case "call":
      return `On a call · ${PHASE_WORDS[state.phase] ?? "Listening"} · ${duration(now - state.since)}`;
  }
}

export type TrayAction =
  | "call"
  | "hang-up"
  | "mute"
  | "open"
  | "pair-phone"
  | "settings"
  | "install-update"
  | "quit";

export interface MenuItemModel {
  id: TrayAction | "status" | "separator";
  label: string;
  enabled: boolean;
  type?: "checkbox" | "separator";
  checked?: boolean;
}

export function menuModel(
  state: TrayState,
  options: { now: number; updateReady: boolean; setupComplete: boolean },
): MenuItemModel[] {
  const items: MenuItemModel[] = [
    { id: "status", label: statusLine(state, options.now), enabled: false },
    { id: "separator", label: "", enabled: true, type: "separator" },
  ];
  if (state.kind === "call") {
    items.push({ id: "hang-up", label: "Hang up", enabled: true });
    items.push({
      id: "mute",
      label: "Mute",
      enabled: true,
      type: "checkbox",
      checked: state.muted,
    });
  } else if (state.kind !== "blocked") {
    items.push({
      id: "call",
      label: "Call",
      enabled: state.kind === "setup" || state.t3Running,
    });
  }
  items.push({ id: "open", label: "Open Hark", enabled: true });
  if (options.setupComplete && state.kind !== "blocked")
    items.push({ id: "pair-phone", label: "Pair a phone…", enabled: true });
  items.push({ id: "settings", label: "Settings…", enabled: state.kind !== "blocked" });
  if (options.updateReady)
    items.push({
      id: "install-update",
      label: state.kind === "call" ? "Restart to update after this call" : "Restart to update",
      enabled: state.kind !== "call",
    });
  items.push({ id: "separator", label: "", enabled: true, type: "separator" });
  items.push({ id: "quit", label: "Quit Hark", enabled: true });
  return items;
}

/** Which of the three glyphs: ring with dot (idle), filled disc (call), ring with slash (muted). */
export function trayGlyph(state: TrayState): "idle" | "call" | "muted" {
  if (state.kind !== "call") return "idle";
  return state.muted ? "muted" : "call";
}

export function tooltip(state: TrayState): string {
  return state.kind === "call" ? "Hark · on a call" : "Hark";
}
