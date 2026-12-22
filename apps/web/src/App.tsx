import { type HarkApi, PHASE_LABEL, toolLabel } from "@hark/core";
import { type Connection, useGateway } from "@hark/core/react";
import { Phone, Settings, Smartphone } from "lucide-react";
import { useEffect, useRef } from "react";

import { CallBar } from "./components/CallBar";
import { Logo } from "./components/Logo";
import { Notices, Rich } from "./components/Notices";
import { Orb } from "./components/Orb";
import { PairScreen } from "./components/PairScreen";
import { ThreadBar, ThreadMessage } from "./components/ThreadFocus";
import { ThreadList } from "./components/ThreadList";
import { Button } from "./components/ui/button";
import { Kbd } from "./components/ui/kbd";
import { useBrowserCall } from "./hooks/useCall";
import { usePairing } from "./hooks/usePairing";
import { DesktopApp } from "./desktop/DesktopApp";
import { cn } from "./lib/cn";
import { desktop } from "./lib/desktop";
import { webrtcSupported } from "./lib/rtc";

/** What the desktop app adds to the workspace: its own buttons, and a chip that opens Settings. */
export interface DesktopChrome {
  chip: "ok" | "not_running" | "reconnect";
  onChip: () => void;
  onPairPhone: () => void;
  onSettings: () => void;
  /** A sheet (Settings, Pair a phone) covers the call screen: keys go to the sheet. */
  covered: boolean;
}

function DesktopChip({ chip, onClick }: { chip: DesktopChrome["chip"]; onClick: () => void }) {
  const label =
    chip === "ok" ? "T3 Code" : chip === "not_running" ? "T3 Code isn't running" : "Reconnect";
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex max-w-[55vw] items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
      title={chip === "ok" ? "Connected to T3 Code" : label}
    >
      <span
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          chip === "ok" ? "bg-emerald-500" : chip === "not_running" ? "bg-amber-500" : "bg-red-500",
        )}
      />
      <span className="truncate">{label}</span>
    </button>
  );
}

function EnvironmentChip({
  origin,
  connection,
  signedIn,
}: {
  origin: string | null;
  connection: Connection;
  signedIn: boolean;
}) {
  const host = origin ? new URL(origin).host : "T3 Code";
  const ok = connection === "connected" && signedIn;
  const label =
    connection !== "connected"
      ? "Reconnecting to the gateway"
      : signedIn
        ? `Connected to T3 Code at ${host}`
        : "Not signed in to T3 Code";
  return (
    <span
      className="inline-flex max-w-[55vw] items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs text-muted-foreground"
      title={label}
    >
      <span
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          ok
            ? "bg-emerald-500"
            : connection === "connected"
              ? "bg-amber-500"
              : "animate-status-pulse bg-muted-foreground",
        )}
      />
      <span className="truncate">{connection === "connected" ? host : "Reconnecting…"}</span>
      <span className="sr-only">{label}</span>
    </span>
  );
}

export function App() {
  if (desktop) return <DesktopApp bridge={desktop} />;
  return <BrowserApp />;
}

function BrowserApp() {
  const pairing = usePairing();
  if (!pairing.api)
    return (
      <PairScreen onPair={pairing.pair} pending={pairing.pending} initialError={pairing.error} />
    );
  return <Workspace api={pairing.api} onUnpair={pairing.unpair} />;
}

const noop = () => {};

export function Workspace({
  api,
  onUnpair,
  desktop: chrome,
  remoteOrigin,
  remoteSettingsOpen,
  onUnauthorized,
  onSettings,
}: {
  api: HarkApi;
  onUnpair?: () => void;
  desktop?: DesktopChrome;
  remoteOrigin?: string;
  remoteSettingsOpen?: boolean;
  onUnauthorized?: () => void;
  onSettings?: () => void;
}) {
  const gateway = useGateway(api, {
    onUnauthorized: onUnauthorized ?? onUnpair ?? noop,
    app: Boolean(chrome),
  });
  const call = useBrowserCall(gateway, chrome || remoteOrigin ? desktop : null);
  const { inCall, toggleMute, hangUp, leaveThread } = call;
  /** The thread this window's call is inside. */
  const focus = (inCall && gateway.focus) || null;
  const insideId = focus?.threadId;
  const covered = chrome?.covered ?? remoteSettingsOpen ?? false;
  const inApp = Boolean(chrome);

  useEffect(() => {
    // Under a sheet, Esc closes the sheet and Space belongs to its controls.
    if (!inCall || covered) return;
    const onKey = (event: KeyboardEvent) => {
      const typing =
        event.target instanceof HTMLElement &&
        (event.target.isContentEditable ||
          ["INPUT", "TEXTAREA", "SELECT"].includes(event.target.tagName));
      // Esc goes up one level: out of the thread first, then out of the call. Held down, it is
      // still one press.
      if (event.key === "Escape") {
        if (!event.repeat) void (insideId ? leaveThread() : hangUp());
      } else if (event.key === " " && !typing && !(event.target instanceof HTMLButtonElement)) {
        event.preventDefault();
        toggleMute();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [inCall, covered, toggleMute, hangUp, insideId, leaveThread]);

  // Entering or leaving replaces the list of threads: if the button just used went with it, the
  // keyboard goes on from what took its place, not from the top of the page.
  const place = useRef<HTMLElement>(null);
  const wasInside = useRef(insideId);
  useEffect(() => {
    if (wasInside.current === insideId) return;
    wasInside.current = insideId;
    if (document.activeElement === document.body) place.current?.focus({ preventScroll: true });
  }, [insideId]);

  // The app's window is never reloaded: after a sheet closes (the access level may have changed)
  // and after a call (minutes of voice), read the gateway's state again.
  const { refresh } = gateway;
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (inApp && !covered && !inCall) void refresh();
  }, [inApp, covered, inCall, refresh]);

  const secure = window.isSecureContext && webrtcSupported();
  const phaseText =
    call.phase === "idle"
      ? null
      : call.phase === "working" && gateway.toolActivity
        ? toolLabel(gateway.toolActivity)
        : PHASE_LABEL[call.phase];
  const listening = call.phase === "listening" || call.phase === "standby";
  /** Whom the call is with, once there is a choice. */
  const scope =
    !listening || gateway.focus === undefined ? null : focus ? "this thread only" : "all threads";

  return (
    <div className="flex min-h-full flex-col">
      <header className="app-header sticky top-0 z-10 flex h-13 items-center justify-between gap-3 border-b px-4 pt-[env(safe-area-inset-top)] surface-glass sm:px-5">
        <div className="flex min-w-0 items-center gap-2">
          <Logo className="size-6 shrink-0" />
          <span className="text-sm font-semibold">Hark</span>
          {!chrome && (
            <span className="hidden text-xs text-muted-foreground sm:inline">
              voice for T3 Code
            </span>
          )}
        </div>
        {chrome ? (
          <div className="flex min-w-0 items-center gap-1">
            <DesktopChip chip={chrome.chip} onClick={chrome.onChip} />
            <Button
              variant="ghost-muted"
              size="icon"
              onClick={chrome.onPairPhone}
              aria-label="Pair a phone"
              title="Pair a phone"
            >
              <Smartphone />
            </Button>
            <Button
              variant="ghost-muted"
              size="icon"
              onClick={chrome.onSettings}
              aria-label="Settings"
              title="Settings"
            >
              <Settings />
            </Button>
          </div>
        ) : (
          <div className="flex items-center gap-1">
            <EnvironmentChip
              origin={remoteOrigin ?? gateway.snapshot?.environment.origin ?? null}
              connection={gateway.connection}
              signedIn={gateway.snapshot?.environment.signedIn ?? false}
            />
            {onSettings && (
              <Button variant="ghost-muted" size="icon" aria-label="Settings" onClick={onSettings}>
                <Settings />
              </Button>
            )}
          </div>
        )}
      </header>

      {focus && (
        <ThreadBar
          ref={place}
          focus={focus}
          leaving={call.movingTo !== undefined}
          onLeave={() => void leaveThread()}
        />
      )}

      <main className="flex-1">
        <div className="mx-auto flex w-full max-w-[46rem] flex-col gap-6 px-4 pt-6 pb-10 sm:px-5">
          <Notices notices={gateway.notices} onDismiss={gateway.dismiss} />
          {!secure && !chrome && (
            <Notices
              notices={[
                {
                  id: -1,
                  level: "warning",
                  text: "The microphone needs HTTPS. Open Hark at its HTTPS address, or on this machine at localhost.",
                },
              ]}
              onDismiss={() => {}}
            />
          )}

          <section aria-label="Voice call" className="flex flex-col items-center gap-3">
            <Orb phase={call.phase} levels={call.levels} inside={focus !== null} />
            <div
              className={cn(
                "flex items-center gap-2 text-sm text-muted-foreground",
                phaseText ? "min-h-5" : "hidden",
              )}
              aria-live="polite"
            >
              {phaseText && (
                <>
                  <span
                    className={cn(
                      "size-1.5 rounded-full",
                      call.phase === "working"
                        ? "animate-status-pulse bg-sky-500 dark:bg-sky-300/80"
                        : call.phase === "speaking"
                          ? "bg-primary"
                          : "bg-emerald-500",
                    )}
                  />
                  {phaseText}
                  {scope && <span>· {scope}</span>}
                  {call.muted && <span className="text-destructive-foreground">· Muted</span>}
                </>
              )}
            </div>

            {inCall ? (
              <div
                className="flex min-h-16 w-full max-w-lg flex-col gap-1.5 text-center"
                aria-live="off"
              >
                {call.captions.map((caption, index) => (
                  <p
                    key={index}
                    className={cn(
                      "line-clamp-2 text-balance text-base leading-snug",
                      caption.role === "user" ? "text-muted-foreground" : "text-foreground",
                    )}
                  >
                    {caption.text}
                  </p>
                ))}
              </div>
            ) : (
              <div className="flex flex-col items-center gap-3">
                <Button
                  size="call"
                  onClick={() => void call.start()}
                  disabled={!secure || call.phase !== "idle" || chrome?.chip === "not_running"}
                  aria-label="Start a voice call"
                >
                  <Phone />
                  Call
                </Button>
                <p className="max-w-sm text-center text-sm text-muted-foreground">
                  Ask what's running, start work in a project, or answer a thread's question. You'll
                  hear when threads finish.
                </p>
              </div>
            )}
          </section>

          {!inCall && gateway.inbox.length > 0 && (
            <section
              aria-labelledby="inbox-heading"
              className="rounded-xl border bg-card p-4 shadow-xs/5"
            >
              <h2 id="inbox-heading" className="text-sm font-medium">
                While you were away
              </h2>
              <p className="mt-0.5 text-2xs text-muted-foreground">
                Hark tells you about these at the start of your next call.
              </p>
              <ul className="mt-3 flex flex-col gap-2">
                {gateway.inbox.map((item) => (
                  <li key={item.at + item.text} className="text-sm leading-relaxed">
                    <Rich text={item.text} />
                  </li>
                ))}
              </ul>
            </section>
          )}

          {focus ? (
            <ThreadMessage focus={focus} waiting={gateway.inbox.length} />
          ) : (
            <ThreadList
              ref={place}
              threads={gateway.threads}
              onEnter={
                inCall && call.phase !== "connecting" && gateway.focus !== undefined
                  ? (threadId) => void call.enterThread(threadId)
                  : undefined
              }
              entering={call.movingTo}
            />
          )}

          <footer className="flex flex-wrap items-center justify-between gap-2 px-1 text-2xs text-muted-foreground">
            <span>
              {gateway.snapshot ? `${gateway.snapshot.minutesToday} min of voice today` : ""}
              {gateway.snapshot?.environment.access
                ? ` · T3 access: ${gateway.snapshot.environment.access}`
                : ""}
            </span>
            {!inCall && (
              <span className="hidden sm:inline">
                In a call: <Kbd>Space</Kbd> mute · <Kbd>Esc</Kbd> hang up
              </span>
            )}
            {!chrome && onUnpair && (
              <button
                type="button"
                className="underline-offset-2 hover:text-foreground hover:underline"
                onClick={onUnpair}
              >
                Unpair this device
              </button>
            )}
          </footer>
        </div>
      </main>

      {inCall && (
        <CallBar
          muted={call.muted}
          ending={call.ending}
          inside={focus !== null}
          onMute={toggleMute}
          onHangUp={() => void hangUp()}
          onSend={(text) => void call.sendText(text)}
        />
      )}
    </div>
  );
}
