import type { AdminStatus, BootState, DesktopBridge, DesktopPrefs, DesktopView } from "@hark/core";
import { useCallback, useEffect, useState } from "react";

import { Workspace } from "../App";
import { Logo } from "../components/Logo";
import { BlockedScreen } from "./BlockedScreen";
import { useAdmin } from "./useAdmin";

/** Whether setup must be shown: until it was completed once, then only for a lost requirement. */
export function needsSetup(status: AdminStatus, prefs: DesktopPrefs): boolean {
  if (!prefs.setupCompleted) return true;
  return !status.t3.signedIn || !status.openai.configured;
}

export function chipFor(status: AdminStatus | null): "ok" | "not_running" | "reconnect" {
  if (!status) return "ok";
  if (!status.t3.signedIn) return "reconnect";
  const selected = status.t3.targets.find((target) => target.id === status.t3.selected);
  return selected?.running ? "ok" : "not_running";
}

/** The app's own window: the boot gate, then setup or the call screen. No pairing. */
export function DesktopApp({ bridge }: { bridge: DesktopBridge }) {
  const [boot, setBoot] = useState<BootState | null>(null);
  useEffect(() => {
    void bridge.boot.get().then(setBoot);
  }, [bridge]);
  if (!boot) return <Splash />;
  if (boot.state === "blocked")
    return <BlockedScreen bridge={bridge} state={boot} onState={setBoot} />;
  return <Running bridge={bridge} onBlocked={setBoot} />;
}

function Splash() {
  return (
    <main className="drag-region flex min-h-full items-center justify-center">
      <Logo className="size-10 animate-pulse" />
    </main>
  );
}

function Running({
  bridge,
  onBlocked,
}: {
  bridge: DesktopBridge;
  onBlocked: (state: BootState) => void;
}) {
  const [prefs, setPrefs] = useState<DesktopPrefs | null>(null);
  const [, setView] = useState<DesktopView>("main");
  const [waiting, setWaiting] = useState(false);
  const admin = useAdmin(waiting);

  useEffect(() => {
    void bridge.prefs.get().then(setPrefs);
  }, [bridge]);
  useEffect(() => bridge.ui.onNavigate(setView), [bridge]);

  // The gateway went away (it crashed and could not restart): show why.
  useEffect(() => {
    if (!admin.error) return;
    void bridge.boot.get().then((state) => state.state === "blocked" && onBlocked(state));
  }, [admin.error, bridge, onBlocked]);

  const chip = chipFor(admin.status);
  useEffect(() => setWaiting(chip === "not_running"), [chip]);

  const updatePrefs = useCallback(
    async (patch: Parameters<DesktopBridge["prefs"]["set"]>[0]) =>
      setPrefs(await bridge.prefs.set(patch)),
    [bridge],
  );

  if (!admin.status || !prefs) return <Splash />;
  if (needsSetup(admin.status, prefs))
    return (
      <main className="drag-region flex min-h-full items-center justify-center px-4 py-10">
        <section className="w-full max-w-sm rounded-2xl border bg-card p-6 shadow-xs/5">
          <Logo className="size-10" />
          <h1 className="mt-4 text-lg font-semibold">Finish setting up Hark</h1>
          <button type="button" onClick={() => void updatePrefs({ setupCompleted: true })}>
            Continue
          </button>
        </section>
      </main>
    );
  return (
    <Workspace
      api={admin.api}
      desktop={{
        chip,
        onChip: () => setView("settings"),
        onPairPhone: () => setView("pair-phone"),
        onSettings: () => setView("settings"),
      }}
    />
  );
}
