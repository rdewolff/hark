import type { AdminStatus, DesktopBridge, DesktopPrefs, MicrophoneStatus } from "@hark/core";
import { Check } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { AudioDevices } from "../components/AudioDevices";
import { Logo } from "../components/Logo";
import { Button } from "../components/ui/button";
import { cn } from "../lib/cn";
import type { AdminState } from "./useAdmin";
import {
  type Access,
  ACCESS_OPTIONS,
  accessName,
  Checkbox,
  daysLeft,
  ErrorLine,
  errorCode,
  LinkButton,
  Muted,
  RadioRows,
  Spinner,
  TextField,
  useAction,
} from "./ui";

export type SetupStep = "welcome" | "existing" | "t3" | "openai" | "microphone" | "finish";

/** The command line has a secret the app's own store lacks. */
export function hasCliCopy(status: AdminStatus): boolean {
  const copy = status.secrets.cliCopy;
  return (copy.t3 && !status.t3.signedIn) || (copy.openaiApiKey && status.openai.source !== "app");
}

/** The first step whose requirement is not met; the microphone step until setup was completed. */
export function nextStep(status: AdminStatus, prefs: DesktopPrefs): SetupStep {
  if (!status.t3.signedIn) return "t3";
  if (!status.openai.configured) return "openai";
  return prefs.setupCompleted ? "finish" : "microphone";
}

export function firstStep(status: AdminStatus, prefs: DesktopPrefs): SetupStep {
  if (prefs.setupCompleted) return nextStep(status, prefs);
  return hasCliCopy(status) ? "existing" : "welcome";
}

const PROGRESS: Array<{ step: SetupStep; label: string }> = [
  { step: "t3", label: "T3 Code" },
  { step: "openai", label: "OpenAI" },
  { step: "microphone", label: "Microphone" },
];

function Progress({ step }: { step: SetupStep }) {
  const index = PROGRESS.findIndex((item) => item.step === step);
  if (index < 0) return null;
  return (
    <ol className="mb-4 flex items-center gap-2 text-xs text-muted-foreground" aria-label="Setup">
      {PROGRESS.map((item, i) => (
        <li key={item.step} className="flex items-center gap-2">
          {i > 0 && <span aria-hidden>·</span>}
          <span
            className={cn(i === index && "font-medium text-foreground")}
            aria-current={i === index ? "step" : undefined}
          >
            {item.label}
          </span>
        </li>
      ))}
    </ol>
  );
}

function Card({ children, step }: { children: ReactNode; step: SetupStep }) {
  return (
    <main className="drag-region flex min-h-full items-center justify-center px-4 py-10">
      <section className="w-full max-w-sm rounded-2xl border bg-card p-6 shadow-xs/5">
        <Progress step={step} />
        {children}
      </section>
    </main>
  );
}

const UNOFFICIAL =
  "Hark is an independent project. It is not affiliated with or endorsed by T3 Tools, Inc. T3 Code is their trademark.";

/** First run, and setup reopened on a lost requirement (§11.1). */
export function Setup({
  bridge,
  admin,
  prefs,
  onPrefs,
  onWaiting,
}: {
  bridge: DesktopBridge;
  admin: AdminState;
  prefs: DesktopPrefs;
  onPrefs: (prefs: DesktopPrefs) => void;
  onWaiting: (waiting: boolean) => void;
}) {
  const status = admin.status!;
  const [step, setStep] = useState<SetupStep>(() => firstStep(status, prefs));
  const advance = (next: AdminStatus | null) => setStep(nextStep(next ?? status, prefs));

  useEffect(() => {
    onWaiting(step === "t3");
    // Setup can close on the T3 Code step (a reconnect): the status polling stops with it.
    return () => onWaiting(false);
  }, [step, onWaiting]);

  if (step === "welcome")
    return (
      <Card step={step}>
        <Logo className="size-10" />
        <h1 className="mt-4 text-lg font-semibold">Talk to T3 Code out loud</h1>
        <Muted className="mt-1">Three steps, no terminal.</Muted>
        <Button size="lg" className="mt-5 w-full" onClick={() => advance(status)}>
          Get started
        </Button>
        <p className="mt-5 text-2xs text-muted-foreground">{UNOFFICIAL}</p>
      </Card>
    );
  if (step === "existing")
    return (
      <Existing
        status={status}
        admin={admin}
        onDone={(next) => advance(next)}
        onSkip={() => setStep("welcome")}
      />
    );
  if (step === "t3")
    return (
      <Card step={step}>
        <T3Step status={status} admin={admin} bridge={bridge} onDone={advance} />
      </Card>
    );
  if (step === "openai")
    return (
      <Card step={step}>
        <OpenAIStep status={status} admin={admin} onDone={advance} />
      </Card>
    );
  if (step === "microphone")
    return (
      <Card step={step}>
        <MicrophoneStep bridge={bridge} onDone={() => setStep("finish")} />
      </Card>
    );
  return (
    <Card step={step}>
      <Finish bridge={bridge} prefs={prefs} onPrefs={onPrefs} />
    </Card>
  );
}

function Existing({
  status,
  admin,
  onDone,
  onSkip,
}: {
  status: AdminStatus;
  admin: AdminState;
  onDone: (status: AdminStatus | null) => void;
  onSkip: () => void;
}) {
  const action = useAction();
  const detail = status.secrets.cliCopyDetail;
  return (
    <Card step="existing">
      <Logo className="size-10" />
      <h1 className="mt-4 text-lg font-semibold">Hark is already set up on this computer</h1>
      <ul className="mt-3 flex flex-col gap-1.5 text-sm">
        {detail.t3 && (
          <li>
            T3 Code: connected, {accessName(detail.t3.access)}, {daysLeft(detail.t3.expiresAt)} days
            left
          </li>
        )}
        {detail.openaiHint && <li>OpenAI key: {detail.openaiHint}</li>}
      </ul>
      <Muted className="mt-3">Hark will keep these in the system keychain from now on.</Muted>
      <ErrorLine error={action.error} />
      <Button
        size="lg"
        className="mt-5 w-full"
        onClick={() =>
          void action.run("adopt", async () => {
            await admin.act((a) => a.adoptCliCopy());
            onDone(await admin.refresh());
          })
        }
      >
        <Spinner show={action.busy === "adopt"} />
        Use this setup
      </Button>
      <div className="mt-3 text-center">
        <LinkButton onClick={onSkip}>Set up again instead</LinkButton>
      </div>
    </Card>
  );
}

const T3_STATE_TEXT = {
  not_installed: "T3 Code isn't on this computer yet.",
  not_running: "Open T3 Code. This step continues by itself.",
};

/** Step 1: find T3 Code, choose what voice may do, connect without a code. */
export function T3Step({
  status,
  admin,
  bridge,
  onDone,
  initialAccess,
  submitLabel = "Connect",
}: {
  status: AdminStatus;
  admin: AdminState;
  bridge: DesktopBridge;
  onDone: (status: AdminStatus | null) => void;
  initialAccess?: Access;
  submitLabel?: string;
}) {
  const [access, setAccess] = useState<Access>(initialAccess ?? "auto");
  const targets = status.t3.targets;
  const [target, setTarget] = useState<string>(
    status.t3.selected ?? targets.find((t) => t.running)?.id ?? "native",
  );
  const [code, setCode] = useState("");
  const [showCode, setShowCode] = useState(false);
  const [connected, setConnected] = useState<string | null>(null);
  const [finding, setFinding] = useState(false);
  const [folder, setFolder] = useState("");
  const action = useAction();
  const selected = targets.find((t) => t.id === target) ?? targets[0];
  const code_ = errorCode(action.error);
  const cliError = code_ === "t3_cli_missing" || code_ === "t3_cli_failed";
  // Once `t3` could not issue a code, the field stays: the next error (a wrong code) must not
  // hide it and send the next try without one.
  useEffect(() => {
    if (cliError) setShowCode(true);
  }, [cliError]);
  // The selection can change under this step (a WSL distro chosen below).
  const selectedId = status.t3.selected;
  useEffect(() => {
    if (selectedId) setTarget(selectedId);
  }, [selectedId]);
  const needsCode = showCode || !selected?.selfSignIn || cliError;

  const connect = () =>
    action.run("connect", async () => {
      const result = await admin.act((a) =>
        a.signIn({ access, target, ...(needsCode && code.trim() ? { code: code.trim() } : {}) }),
      );
      setConnected(result.access);
      const next = await admin.refresh();
      setTimeout(() => onDone(next), 900);
    });

  if (connected)
    return (
      <div role="status">
        <h1 className="text-lg font-semibold">T3 Code</h1>
        <p className="mt-2 flex items-center gap-2 text-sm">
          <Check className="size-4 text-emerald-500" />
          Connected with {accessName(connected)}. Hark renews this by itself.
        </p>
      </div>
    );

  const running = selected?.running ?? false;
  const findLink = (
    <div className="mt-4">
      {finding ? (
        <div>
          <TextField
            label="T3 Code's data folder"
            value={folder}
            onChange={setFolder}
            placeholder={bridge.platform === "win32" ? "C:\\Users\\you\\.t3" : "~/.t3"}
            mono
          />
          <Button
            variant="outline"
            className="mt-2"
            onClick={() =>
              void action.run("folder", async () => {
                await admin.act((a) => a.updateConfig({ t3Home: folder.trim() || null }));
              })
            }
          >
            <Spinner show={action.busy === "folder"} />
            Look there
          </Button>
          <ErrorLine error={action.error} />
        </div>
      ) : (
        <LinkButton onClick={() => setFinding(true)}>Can't find T3 Code?</LinkButton>
      )}
      {finding && bridge.platform === "win32" && <WslChooser admin={admin} />}
    </div>
  );

  return (
    <div>
      <h1 className="text-lg font-semibold">T3 Code</h1>
      {targets.length > 1 && (
        <RadioRows
          name="target"
          legend="Which T3 Code should voice control?"
          value={target}
          onChange={setTarget}
          options={targets.map((t) => ({
            value: t.id,
            label: t.label,
            detail: t.running
              ? `T3 Code ${t.serverVersion ?? ""} is running.`.replace("  ", " ")
              : "Not running.",
          }))}
        />
      )}
      {!running ? (
        <>
          <p className="mt-2 text-sm" role="status">
            {!status.t3.installed && selected?.kind === "native"
              ? T3_STATE_TEXT.not_installed
              : T3_STATE_TEXT.not_running}
          </p>
          {!status.t3.installed && selected?.kind === "native" && (
            <div className="mt-2">
              <LinkButton onClick={() => void bridge.app.openExternal("https://t3.codes")}>
                Get T3 Code
              </LinkButton>
            </div>
          )}
          {findLink}
        </>
      ) : !selected?.supported ? (
        <p className="mt-2 text-sm" role="alert">
          T3 Code {selected?.serverVersion} is too old. Hark needs 0.1.13 or newer. Update T3 Code,
          then come back.
        </p>
      ) : (
        <>
          <Muted className="mt-1">
            T3 Code {selected.serverVersion ?? ""} is running
            {selected.kind === "native" ? " on this computer" : ` in ${selected.label}`}.
          </Muted>
          <RadioRows
            name="access"
            legend="What may voice do?"
            value={access}
            onChange={setAccess}
            options={[...ACCESS_OPTIONS]}
          />
          {needsCode && (
            <div className="mt-3">
              <Muted>
                {code_ === "t3_cli_failed" && action.error
                  ? action.error.message
                  : "Hark couldn't find T3 Code's t3 command, so it needs a code this once."}
              </Muted>
              <Muted className="mt-1">
                In T3 Code, open Settings → Sharing & access and create a pairing code. Paste it
                here.
              </Muted>
              <TextField label="Code from T3 Code" value={code} onChange={setCode} mono />
            </div>
          )}
          {action.error && !cliError && <ErrorLine error={action.error} />}
          <Button
            size="lg"
            className="mt-4 w-full"
            disabled={action.busy !== null || (needsCode && !code.trim())}
            onClick={() => void connect()}
          >
            <Spinner show={action.busy === "connect"} />
            {action.busy === "connect"
              ? needsCode
                ? "Connecting…"
                : "Connecting… no code needed."
              : submitLabel}
          </Button>
          {!needsCode && (
            <div className="mt-3 text-center">
              <LinkButton onClick={() => setShowCode(true)}>Use a code instead</LinkButton>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** Step 2: the OpenAI key, checked against the call model. */
export function OpenAIStep({
  status,
  admin,
  onDone,
}: {
  status: AdminStatus;
  admin: AdminState;
  onDone: (status: AdminStatus | null) => void;
}) {
  const [key, setKey] = useState("");
  const [different, setDifferent] = useState(false);
  const action = useAction();
  const code = errorCode(action.error);
  const save = (force: boolean) =>
    action.run("save", async () => {
      await admin.act((a) => a.setOpenAIKey(key.trim(), force));
      onDone(await admin.refresh());
    });

  if (status.openai.source === "env" && !different)
    return (
      <div>
        <h1 className="text-lg font-semibold">OpenAI</h1>
        <Muted className="mt-2">Using OPENAI_API_KEY from this computer's environment.</Muted>
        <Button size="lg" className="mt-4 w-full" onClick={() => onDone(status)}>
          Continue
        </Button>
        <div className="mt-3 text-center">
          <LinkButton onClick={() => setDifferent(true)}>Use a different key</LinkButton>
        </div>
      </div>
    );

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void save(false);
      }}
    >
      <h1 className="text-lg font-semibold">OpenAI</h1>
      <TextField label="OpenAI API key" type="password" value={key} onChange={setKey} autoFocus />
      <div className="mt-1.5">
        <a
          href="https://platform.openai.com/api-keys"
          target="_blank"
          rel="noreferrer"
          className="text-sm text-muted-foreground underline underline-offset-2 hover:text-foreground"
        >
          Get a key
        </a>
      </div>
      <Muted className="mt-3">
        Voice is billed to this key by OpenAI: $0.05 a minute while active, $0.02 on standby, plus
        the backend model's tokens.
      </Muted>
      <Muted className="mt-2">
        Your audio goes from this computer straight to OpenAI, under your API account's terms.
      </Muted>
      {code === "openai_model_unavailable" ? (
        <>
          <ErrorLine>{action.error?.message}</ErrorLine>
          <Button variant="outline" className="mt-2" onClick={() => void save(true)}>
            Save anyway
          </Button>
        </>
      ) : code === "keychain_failed" ? (
        <ErrorLine>
          Hark couldn't save to the system keychain.
          {navigator.userAgent.includes("Mac") &&
            " Unlock the login keychain in Keychain Access if it is locked."}
        </ErrorLine>
      ) : (
        <ErrorLine error={action.error} />
      )}
      <Button
        type="submit"
        size="lg"
        className="mt-4 w-full"
        disabled={!key.trim() || action.busy !== null}
      >
        <Spinner show={action.busy === "save"} />
        {code === "keychain_failed" ? "Try again" : "Save"}
      </Button>
    </form>
  );
}

/** Step 3: the microphone permission, the devices, and a level that moves. */
function MicrophoneStep({ bridge, onDone }: { bridge: DesktopBridge; onDone: () => void }) {
  const [permission, setPermission] = useState<MicrophoneStatus | null>(null);
  const [heard, setHeard] = useState(false);
  const heardRef = useRef(false);
  useEffect(() => {
    void bridge.microphone.status().then(setPermission);
  }, [bridge]);
  if (!permission) return null;
  const mac = bridge.platform === "darwin";

  if (mac && permission === "not-determined")
    return (
      <div>
        <h1 className="text-lg font-semibold">Microphone</h1>
        <Muted className="mt-2">Hark needs the microphone so you can talk to T3 Code.</Muted>
        <Button
          size="lg"
          className="mt-4 w-full"
          onClick={() => void bridge.microphone.request().then(setPermission)}
        >
          Allow microphone
        </Button>
      </div>
    );
  if (permission === "denied" || permission === "restricted")
    return (
      <MicrophoneBlocked
        bridge={bridge}
        onRetry={() => void bridge.microphone.status().then(setPermission)}
      />
    );

  return (
    <div>
      <h1 className="text-lg font-semibold">Microphone</h1>
      <Muted className="mt-1 mb-3">Say something. The bar should move.</Muted>
      <AudioDevices
        onLevel={(level) => {
          if (level > 0.05 && !heardRef.current) {
            heardRef.current = true;
            setHeard(true);
          }
        }}
      />
      <Button size="lg" className="mt-5 w-full" disabled={!heard} onClick={onDone}>
        Continue
      </Button>
      {!heard && (
        <div className="mt-3 text-center">
          <LinkButton onClick={onDone}>Continue anyway</LinkButton>
        </div>
      )}
    </div>
  );
}

export function MicrophoneBlocked({
  bridge,
  onRetry,
}: {
  bridge: DesktopBridge;
  onRetry?: () => void;
}) {
  const mac = bridge.platform === "darwin";
  return (
    <div role="alert">
      <h1 className="text-lg font-semibold">Microphone</h1>
      <p className="mt-2 text-sm">
        {mac
          ? "Hark isn't allowed to use the microphone."
          : "Windows is blocking the microphone for desktop apps."}
      </p>
      <Muted className="mt-1">
        {mac
          ? "Turn on Hark in System Settings → Privacy & Security → Microphone, then restart Hark."
          : "Turn on “Let desktop apps access your microphone” in Settings → Privacy & security → Microphone."}
      </Muted>
      <div className="mt-4 flex flex-wrap gap-2">
        <Button onClick={() => void bridge.microphone.openSystemSettings()}>
          {mac ? "Open System Settings" : "Open Settings"}
        </Button>
        {mac ? (
          <Button variant="outline" onClick={() => void bridge.app.relaunch()}>
            Restart Hark
          </Button>
        ) : (
          onRetry && (
            <Button variant="outline" onClick={onRetry}>
              Check again
            </Button>
          )
        )}
      </div>
    </div>
  );
}

/** The keys a shortcut is shown with. */
export function shortcutLabel(accelerator: string | null, platform: "darwin" | "win32"): string {
  if (!accelerator) return "Off";
  if (platform !== "darwin") return accelerator.replace(/\+/g, "+");
  const symbols: Record<string, string> = {
    Control: "⌃",
    Alt: "⌥",
    Shift: "⇧",
    Command: "⌘",
    CommandOrControl: "⌘",
  };
  return accelerator
    .split("+")
    .map((part) => symbols[part] ?? part)
    .join("");
}

function Finish({
  bridge,
  prefs,
  onPrefs,
}: {
  bridge: DesktopBridge;
  prefs: DesktopPrefs;
  onPrefs: (prefs: DesktopPrefs) => void;
}) {
  const [login, setLogin] = useState(true);
  const [shortcut, setShortcut] = useState(true);
  const action = useAction();
  const callKey =
    prefs.shortcuts.call ?? (bridge.platform === "darwin" ? "Control+Alt+H" : "Alt+Shift+H");
  return (
    <div>
      <Logo className="size-10" />
      <h1 className="mt-4 text-lg font-semibold">Ready</h1>
      <div className="mt-3 flex flex-col gap-1">
        <Checkbox label="Start Hark when I log in" checked={login} onChange={setLogin} />
        <Checkbox
          label={`Call from anywhere with ${shortcutLabel(callKey, bridge.platform)}`}
          checked={shortcut}
          onChange={setShortcut}
        />
      </div>
      <ErrorLine error={action.error} />
      <Button
        size="lg"
        className="mt-5 w-full"
        onClick={() =>
          void action.run("finish", async () =>
            onPrefs(
              await bridge.prefs.set({
                setupCompleted: true,
                launchAtLogin: login,
                shortcuts: { call: shortcut ? callKey : null, mute: prefs.shortcuts.mute },
              }),
            ),
          )
        }
      >
        Start talking
      </Button>
    </div>
  );
}

/** Windows: "T3 Code runs in WSL", with the distros wsl.exe lists. */
function WslChooser({ admin }: { admin: AdminState }) {
  const [distros, setDistros] = useState<Array<{ name: string; isDefault: boolean }> | null>(null);
  const action = useAction();
  useEffect(() => {
    void admin.admin.wslDistros().then(setDistros, () => setDistros([]));
  }, [admin.admin]);
  if (!distros) return null;
  if (!distros.length) return <Muted className="mt-3">No WSL distributions found.</Muted>;
  return (
    <div className="mt-4">
      <p className="text-sm font-medium">T3 Code runs in WSL</p>
      <div className="mt-2 flex flex-wrap gap-2">
        {distros.map((distro) => (
          <Button
            key={distro.name}
            size="sm"
            variant="outline"
            onClick={() =>
              void action.run(distro.name, () =>
                admin.act((a) => a.updateConfig({ t3Target: `wsl:${distro.name}` })),
              )
            }
          >
            <Spinner show={action.busy === distro.name} />
            {distro.name}
            {distro.isDefault ? " (default)" : ""}
          </Button>
        ))}
      </div>
      <ErrorLine error={action.error} />
    </div>
  );
}
