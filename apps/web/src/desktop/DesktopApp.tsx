import type { AdminStatus, BootState, DesktopBridge, DesktopPrefs, DesktopView } from "@hark/core";
import { useCallback, useEffect, useRef, useState } from "react";

import { HarkApi } from "@hark/core";
import { AudioDevices } from "../components/AudioDevices";
import { PairScreen } from "../components/PairScreen";
import { Workspace } from "../App";
import { Logo } from "../components/Logo";
import { Button } from "../components/ui/button";
import { BlockedScreen } from "./BlockedScreen";
import { PairPhone } from "./PairPhone";
import { GeneralSection, Settings, UpdateRow } from "./Settings";
import { Sheet } from "./Sheet";

import { Setup } from "./Setup";
import { Section } from "./ui";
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
  if (boot.remoteOrigin) return <RemoteWorkspace bridge={bridge} origin={boot.remoteOrigin} />;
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
  const [view, setView] = useState<DesktopView>("main");
  const settingsSection =
    view === "settings-t3" ? "t3" : view === "settings-about" ? "about" : undefined;
  const settingsOpen = view === "settings" || settingsSection !== undefined;
  const [setupWaiting, setSetupWaiting] = useState(false);
  const [minutes, setMinutes] = useState<number | null>(null);
  const status0 = useRef<AdminStatus | null>(null);
  const chipWaiting = chipFor(status0.current) === "not_running";
  const admin = useAdmin(setupWaiting || chipWaiting);
  status0.current = admin.status;

  useEffect(() => {
    void bridge.prefs.get().then(setPrefs);
  }, [bridge]);
  useEffect(() => bridge.ui.onNavigate(setView), [bridge]);
  useEffect(() => {
    if (!settingsOpen) return;
    // Whether a shortcut is held can change outside the page.
    void bridge.prefs.get().then(setPrefs);
    void admin.api.state().then(
      (state) => setMinutes(state.minutesToday),
      () => setMinutes(null),
    );
  }, [settingsOpen, admin.api, bridge]);

  // The gateway went away (it crashed and could not restart): show why.
  useEffect(() => {
    if (!admin.error) return;
    void bridge.boot.get().then((state) => state.state === "blocked" && onBlocked(state));
  }, [admin.error, bridge, onBlocked]);

  const onWaiting = useCallback((waiting: boolean) => setSetupWaiting(waiting), []);
  const close = useCallback(() => setView("main"), []);

  if (!admin.status && admin.error)
    return (
      <main className="drag-region flex min-h-full flex-col items-center justify-center gap-3 px-6 text-center">
        <Logo className="size-10" />
        <p className="text-sm" role="alert">
          Hark couldn't read its own state.
        </p>
        <Button variant="outline" onClick={() => void admin.refresh()}>
          Try again
        </Button>
      </main>
    );
  if (!admin.status || !prefs) return <Splash />;
  if (needsSetup(admin.status, prefs))
    return (
      <Setup bridge={bridge} admin={admin} prefs={prefs} onPrefs={setPrefs} onWaiting={onWaiting} />
    );
  return (
    <>
      <Workspace
        api={admin.api}
        desktop={{
          chip: chipFor(admin.status),
          onChip: () => setView("settings-t3"),
          onPairPhone: () => setView("pair-phone"),
          onSettings: () => setView("settings"),
          covered: view !== "main",
        }}
      />
      {settingsOpen && (
        <Settings
          key={view}
          initialSection={settingsSection}
          bridge={bridge}
          admin={admin}
          prefs={prefs}
          onPrefs={setPrefs}
          onClose={close}
          onPairPhone={() => setView("pair-phone")}
          minutesToday={minutes}
        />
      )}
      {view === "pair-phone" && (
        <Sheet title="Pair a phone" onClose={close}>
          <div className="min-h-0 flex-1 overflow-y-auto">
            <div className="mx-auto w-full max-w-[36rem] px-4 pt-6 pb-10 sm:px-5">
              <PairPhone bridge={bridge} admin={admin} />
            </div>
          </div>
        </Sheet>
      )}
    </>
  );
}

function RemoteWorkspace({ bridge, origin }: { bridge: DesktopBridge; origin: string }) {
  const [api] = useState(() => new HarkApi({ baseUrl: window.location.origin }));
  const [pairing, setPairing] = useState(false);
  const [settings, setSettings] = useState(false);
  const [prefs, setPrefs] = useState<DesktopPrefs | null>(null);
  useEffect(
    () => bridge.ui.onNavigate((view) => setSettings(view.startsWith("settings"))),
    [bridge],
  );
  useEffect(() => {
    if (settings) void bridge.prefs.get().then(setPrefs);
  }, [bridge, settings]);
  if (pairing)
    return (
      <PairScreen
        pending={false}
        initialError={null}
        onPair={async (code) => {
          await api.pair(code, "Mac");
          setPairing(false);
        }}
      />
    );
  return (
    <>
      <Workspace
        api={api}
        remoteOrigin={origin}
        remoteSettingsOpen={settings}
        onUnauthorized={() => setPairing(true)}
        onSettings={() => setSettings(true)}
      />
      {settings && (
        <Sheet title="Settings" onClose={() => setSettings(false)}>
          <div className="flex flex-col gap-6 overflow-y-auto p-5">
            <p className="text-sm text-muted-foreground">
              Connected gateway · {new URL(origin).host}. Manage T3 Code, OpenAI and paired devices
              on the host Mac.
            </p>
            {prefs && <GeneralSection bridge={bridge} prefs={prefs} onPrefs={setPrefs} remote />}
            <AudioDevices />
            <Section title="Version and updates">
              <p className="mb-2 text-sm">Hark {bridge.appVersion}</p>
              <UpdateRow bridge={bridge} />
            </Section>
          </div>
        </Sheet>
      )}
    </>
  );
}
