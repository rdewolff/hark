import type {
  AdminConfig,
  DesktopBridge,
  DesktopPrefs,
  DoctorResult,
  UpdateState,
} from "@hark/core";
import { CircleAlert, CircleCheck, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { AudioDevices } from "../components/AudioDevices";
import { Button } from "../components/ui/button";
import { BasePromptSettings } from "./BasePromptSettings";
import { PhoneSection } from "./PairPhone";
import { SettingsLayout, type SettingsSection } from "./SettingsLayout";
import { shortcutLabel, T3Step } from "./Setup";
import type { AdminState } from "./useAdmin";
import {
  type Access,
  accessName,
  Checkbox,
  ErrorLine,
  errorCode,
  LinkButton,
  Muted,
  RadioRows,
  Section,
  Spinner,
  TextField,
  useAction,
} from "./ui";

const UNOFFICIAL =
  "Hark is an independent project. It is not affiliated with or endorsed by T3 Tools, Inc. T3 Code is their trademark.";

export function Settings({
  bridge,
  admin,
  prefs,
  onPrefs,
  onClose,
  onPairPhone,
  minutesToday,
  initialSection,
}: {
  bridge: DesktopBridge;
  admin: AdminState;
  prefs: DesktopPrefs;
  onPrefs: (prefs: DesktopPrefs) => void;
  onClose: () => void;
  onPairPhone: () => void;
  minutesToday: number | null;
  initialSection?: SettingsSection;
}) {
  if (!admin.status) return null;
  return (
    <SettingsLayout
      initialSection={initialSection}
      onClose={onClose}
      sections={{
        general: <GeneralSection bridge={bridge} prefs={prefs} onPrefs={onPrefs} />,
        t3: <T3Section bridge={bridge} admin={admin} />,
        assistant: <BasePromptSettings admin={admin} />,
        openai: <OpenAISection admin={admin} minutesToday={minutesToday} />,
        audio: (
          <Section title="Devices">
            <AudioDevices />
          </Section>
        ),
        calls: <CallsSection admin={admin} />,
        phone: <PhoneSection bridge={bridge} admin={admin} onPairPhone={onPairPhone} />,
        about: <AboutSection bridge={bridge} admin={admin} />,
      }}
    />
  );
}

function CliCopyNote({
  kind,
  inApp,
  admin,
}: {
  kind: "t3" | "openaiApiKey";
  inApp: boolean;
  admin: AdminState;
}) {
  const action = useAction();
  const what = kind === "t3" ? "sign-in" : "OpenAI key";
  return (
    <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-warning/32 bg-warning-surface px-3 py-2 text-sm">
      <span className="flex-1">
        {inApp
          ? `The command line has its own ${what}, stored unencrypted.`
          : `The command line has a ${what} Hark can use.`}
      </span>
      <Button
        size="sm"
        variant="outline"
        onClick={() =>
          void action.run("note", () =>
            admin.act((a) => (inApp ? a.clearCliCopy() : a.adoptCliCopy())),
          )
        }
      >
        <Spinner show={action.busy === "note"} />
        {inApp ? "Remove" : "Use it"}
      </Button>
      <ErrorLine error={action.error} />
    </div>
  );
}

function T3Section({ bridge, admin }: { bridge: DesktopBridge; admin: AdminState }) {
  const status = admin.status!;
  const [changing, setChanging] = useState(false);
  const action = useAction();
  const t3 = status.t3;
  const selected = t3.targets.find((target) => target.id === t3.selected);
  const expires = t3.expiresAt ? new Date(t3.expiresAt).toLocaleDateString() : null;
  return (
    <Section title="Connection">
      {changing ? (
        <div className="rounded-lg border p-3">
          <T3Step
            status={status}
            admin={admin}
            bridge={bridge}
            initialAccess={(t3.access as Access | null) ?? "auto"}
            submitLabel="Reconnect"
            onDone={() => setChanging(false)}
          />
          <div className="mt-2">
            <LinkButton onClick={() => setChanging(false)}>Cancel</LinkButton>
          </div>
        </div>
      ) : (
        <>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
            <dt className="text-muted-foreground">Target</dt>
            <dd className="wrap-anywhere">{selected?.label ?? "This computer"}</dd>
            <dt className="text-muted-foreground">Version</dt>
            <dd>
              {selected?.running
                ? (selected.serverVersion ?? "running")
                : "T3 Code isn't running. Open it to make calls."}
            </dd>
            <dt className="text-muted-foreground">Access</dt>
            <dd>{t3.signedIn ? accessName(t3.access) : "Not connected"}</dd>
            {t3.signedIn && (
              <>
                <dt className="text-muted-foreground">Sign-in</dt>
                <dd>{t3.renews ? "Renews by itself" : `Ends on ${expires}`}</dd>
              </>
            )}
          </dl>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => setChanging(true)}>
              {t3.signedIn ? "Change access" : "Reconnect"}
            </Button>
            {t3.signedIn && (
              <Button
                variant="ghost-muted"
                onClick={() => void action.run("out", () => admin.act((a) => a.signOut()))}
              >
                <Spinner show={action.busy === "out"} />
                Disconnect
              </Button>
            )}
          </div>
          <ErrorLine error={action.error} />
        </>
      )}
      {status.secrets.cliCopy.t3 && <CliCopyNote kind="t3" inApp={t3.signedIn} admin={admin} />}
    </Section>
  );
}

const KEPT: Record<string, string> = {
  app: "in the system keychain",
  env: "in OPENAI_API_KEY",
  file: "in credentials.json, unencrypted",
};

function OpenAISection({
  admin,
  minutesToday,
}: {
  admin: AdminState;
  minutesToday: number | null;
}) {
  const status = admin.status!;
  const [replacing, setReplacing] = useState(false);
  const [key, setKey] = useState("");
  const action = useAction();
  const code = errorCode(action.error);
  const save = (force: boolean) =>
    action.run("save", async () => {
      await admin.act((a) => a.setOpenAIKey(key.trim(), force));
      setReplacing(false);
      setKey("");
    });
  const openai = status.openai;
  return (
    <>
      <Section title="API key">
        {openai.configured ? (
          <p className="text-sm">
            <span className="font-mono">{openai.hint}</span>{" "}
            <span className="text-muted-foreground">{KEPT[openai.source ?? "app"]}</span>
          </p>
        ) : (
          <Muted>No OpenAI key yet.</Muted>
        )}
        {replacing ? (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void save(false);
            }}
          >
            <TextField
              label="OpenAI API key"
              type="password"
              value={key}
              onChange={setKey}
              autoFocus
            />
            {code === "openai_model_unavailable" ? (
              <>
                <ErrorLine>{action.error?.message}</ErrorLine>
                <Button variant="outline" className="mt-2" onClick={() => void save(true)}>
                  Save anyway
                </Button>
              </>
            ) : (
              <ErrorLine error={action.error} />
            )}
            <div className="mt-3 flex gap-2">
              <Button type="submit" disabled={!key.trim()}>
                <Spinner show={action.busy === "save"} />
                Save
              </Button>
              <Button
                variant="ghost-muted"
                onClick={() => {
                  // The typed key is not kept for the next time the form opens.
                  setKey("");
                  setReplacing(false);
                }}
              >
                Cancel
              </Button>
            </div>
          </form>
        ) : (
          <div className="mt-3 flex gap-2">
            <Button variant="outline" onClick={() => setReplacing(true)}>
              {openai.configured ? "Replace" : "Enter a key"}
            </Button>
            {openai.configured && openai.source !== "env" && (
              <Button
                variant="ghost-muted"
                onClick={() =>
                  void action.run("remove", () => admin.act((a) => a.removeOpenAIKey()))
                }
              >
                Remove
              </Button>
            )}
          </div>
        )}
        {!replacing && <ErrorLine error={action.error} />}
        {status.secrets.cliCopy.openaiApiKey && (
          <CliCopyNote kind="openaiApiKey" inApp={openai.source === "app"} admin={admin} />
        )}
      </Section>
      {minutesToday !== null && (
        <Section title="Usage">
          <Muted>{minutesToday} min of voice today</Muted>
        </Section>
      )}
    </>
  );
}

function CallsSection({ admin }: { admin: AdminState }) {
  const [config, setConfig] = useState<AdminConfig | null>(null);
  const { error, run } = useAction();
  const load = useCallback(
    () => run("load", async () => setConfig(await admin.admin.config())),
    [admin.admin, run],
  );
  useEffect(() => {
    void load();
  }, [load]);
  if (!config)
    return (
      <div className="py-4">
        {error ? (
          <>
            <ErrorLine error={error} />
            <Button variant="outline" className="mt-2" onClick={() => void load()}>
              Try again
            </Button>
          </>
        ) : (
          <p role="status" className="text-sm text-muted-foreground">
            Loading call settings…
          </p>
        )}
      </div>
    );
  // Shown at once, and taken back if it was not saved.
  const patch = (next: Partial<AdminConfig>) => {
    const before = config;
    setConfig({ ...config, ...next });
    return run("patch", async () => {
      try {
        setConfig(await admin.act((a) => a.updateConfig(next)));
      } catch (error) {
        setConfig(before);
        throw error;
      }
    });
  };
  return (
    <>
      <RadioRows
        name="announce"
        legend="Thread announcements"
        value={config.announce}
        onChange={(announce) => void patch({ announce })}
        options={[
          { value: "mine", label: "Threads I started or messaged by voice" },
          { value: "all", label: "Every thread" },
        ]}
      />
      <Section title="Conversation history">
        <Checkbox
          label="Remember the conversation between calls"
          checked={config.history}
          onChange={(history) => void patch({ history })}
        />
      </Section>
      <Section title="Call duration">
        <NumberRow
          label="Hang up after this many quiet minutes"
          value={config.limits.standbyCloseMinutes}
          min={1}
          max={60}
          onCommit={(value) =>
            void patch({ limits: { ...config.limits, standbyCloseMinutes: value } })
          }
        />
        <NumberRow
          label="Longest call, in minutes"
          value={config.limits.maxCallMinutes}
          min={5}
          max={240}
          onCommit={(value) => void patch({ limits: { ...config.limits, maxCallMinutes: value } })}
        />
      </Section>
      <ErrorLine error={error} />
    </>
  );
}

function NumberRow({
  label,
  value,
  min,
  max,
  onCommit,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  onCommit: (value: number) => void;
}) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  return (
    <label className="mt-3 flex items-center justify-between gap-3 text-sm">
      <span>{label}</span>
      <input
        type="number"
        min={min}
        max={max}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onBlur={() => {
          // The field shows what is stored: a number out of range becomes the nearest allowed.
          const next = Math.min(max, Math.max(min, Math.round(Number(text) || min)));
          setText(String(next));
          if (next !== value) onCommit(next);
        }}
        className="h-8 w-20 rounded-lg border border-input bg-background px-2 text-sm dark:bg-input/32"
      />
    </label>
  );
}

/** Turns a key press into an Electron accelerator ("Control+Alt+H"), or null for a bare key. */
export function acceleratorFor(
  event: Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "altKey" | "shiftKey" | "metaKey">,
): string | null {
  const parts: string[] = [];
  if (event.ctrlKey) parts.push("Control");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  if (event.metaKey) parts.push("Command");
  const key =
    /^Key([A-Z])$/.exec(event.code)?.[1] ??
    /^Digit(\d)$/.exec(event.code)?.[1] ??
    (/^F\d{1,2}$/.test(event.key) ? event.key : null);
  if (!key || parts.length === 0) return null;
  return [...parts, key].join("+");
}

function ShortcutRow({
  label,
  value,
  active,
  platform,
  onChange,
}: {
  label: string;
  value: string | null;
  active: boolean;
  platform: "darwin" | "win32";
  onChange: (value: string | null) => void;
}) {
  const [recording, setRecording] = useState(false);
  useEffect(() => {
    if (!recording) return;
    const onKey = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") return setRecording(false);
      const accelerator = acceleratorFor(event);
      if (!accelerator) return;
      setRecording(false);
      onChange(accelerator);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [recording, onChange]);
  return (
    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-sm">
      <span>{label}</span>
      <span className="flex items-center gap-2">
        <span className="rounded border px-1.5 py-0.5 font-mono text-xs">
          {recording ? "Press keys…" : shortcutLabel(value, platform)}
        </span>
        {value && !active && !recording && (
          <span className="text-xs text-warning-foreground">In use by another app</span>
        )}
        <Button size="sm" variant="outline" onClick={() => setRecording(true)}>
          Change
        </Button>
        {value && (
          <Button size="sm" variant="ghost-muted" onClick={() => onChange(null)}>
            Turn off
          </Button>
        )}
      </span>
    </div>
  );
}

export function GeneralSection({
  bridge,
  prefs,
  onPrefs,
  remote = false,
}: {
  remote?: boolean;
  bridge: DesktopBridge;
  prefs: DesktopPrefs;
  onPrefs: (prefs: DesktopPrefs) => void;
}) {
  const set = async (patch: Parameters<DesktopBridge["prefs"]["set"]>[0]) =>
    onPrefs(await bridge.prefs.set(patch));
  return (
    <>
      <Section title={bridge.platform === "darwin" ? "Startup and Dock" : "Startup"}>
        <Checkbox
          label="Start Hark when I log in"
          checked={prefs.launchAtLogin}
          onChange={(launchAtLogin) => void set({ launchAtLogin })}
        />
        {bridge.platform === "darwin" && (
          <Checkbox
            label="Show Hark in the Dock"
            checked={prefs.showInDock}
            onChange={(showInDock) => void set({ showInDock })}
            detail="The Dock icon disappears when you hide the window. Hark stays in the menu bar."
          />
        )}
      </Section>
      <Section title="Keyboard shortcuts">
        <ShortcutRow
          label="Call or hang up"
          value={prefs.shortcuts.call}
          active={prefs.shortcutsActive.call}
          platform={bridge.platform}
          onChange={(call) => void set({ shortcuts: { ...prefs.shortcuts, call } })}
        />
        <ShortcutRow
          label="Mute, during a call"
          value={prefs.shortcuts.mute}
          active={prefs.shortcutsActive.mute || !prefs.shortcuts.mute}
          platform={bridge.platform}
          onChange={(mute) => void set({ shortcuts: { ...prefs.shortcuts, mute } })}
        />
      </Section>
      {!remote && (
        <Section title="Advanced">
          <Button variant="outline" onClick={() => void bridge.app.openConfigFile()}>
            Open config file
          </Button>
          <Muted className="mt-1.5">
            For voice, models, prompts and tool lists. Hark reads this file when it starts. Restart
            Hark after editing it.
          </Muted>
        </Section>
      )}
    </>
  );
}

export function UpdateRow({ bridge }: { bridge: DesktopBridge }) {
  const [state, setState] = useState<UpdateState | null>(null);
  useEffect(() => {
    void bridge.updates.get().then(setState);
    return bridge.updates.onChange(setState);
  }, [bridge]);
  if (!state) return null;
  if (state.status === "off")
    return (
      <Muted>
        This build doesn't update itself.{" "}
        <LinkButton
          onClick={() => void bridge.app.openExternal("https://github.com/rdewolff/hark/releases")}
        >
          Releases
        </LinkButton>
      </Muted>
    );
  if (state.status === "ready")
    return (
      <div className="flex flex-wrap items-center gap-2 text-sm">
        Hark {state.version} is ready.
        <Button size="sm" onClick={() => void bridge.updates.install()}>
          Restart to update
        </Button>
      </div>
    );
  if (state.status === "downloading")
    return (
      <Muted>
        Downloading Hark {state.version}… {Math.round(state.percent)}%
      </Muted>
    );
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      {state.status === "error" ? (
        <span role="alert">Couldn't check for updates. {state.message}</span>
      ) : state.status === "checking" ? (
        <span className="text-muted-foreground">Checking…</span>
      ) : (
        <span className="text-muted-foreground">Up to date.</span>
      )}
      <Button
        size="sm"
        variant="outline"
        disabled={state.status === "checking"}
        onClick={() => void bridge.updates.check().then(setState)}
      >
        {state.status === "error" ? "Try again" : "Check for updates"}
      </Button>
    </div>
  );
}

function AboutSection({ bridge, admin }: { bridge: DesktopBridge; admin: AdminState }) {
  const [doctor, setDoctor] = useState<DoctorResult | null>(null);
  const action = useAction();
  return (
    <>
      <Section title="Version and updates">
        <p className="text-sm">Hark {bridge.appVersion || admin.status!.version}</p>
        <div className="mt-2">
          <UpdateRow bridge={bridge} />
        </div>
      </Section>
      <Section title="Diagnostics">
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            onClick={() =>
              void action.run("doctor", async () => setDoctor(await admin.admin.doctor()))
            }
          >
            <Spinner show={action.busy === "doctor"} />
            Run checks
          </Button>
          <Button variant="outline" onClick={() => void bridge.app.showLog()}>
            Show log
          </Button>
        </div>
        {doctor && (
          <ul className="mt-3 flex flex-col gap-1 text-sm" aria-label="Checks">
            {doctor.checks.map((check) => (
              <li key={check.id} className="flex items-start gap-2">
                {check.level === "pass" ? (
                  <CircleCheck className="mt-0.5 size-4 shrink-0 text-emerald-500" />
                ) : check.level === "warn" ? (
                  <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning-foreground" />
                ) : (
                  <CircleAlert className="mt-0.5 size-4 shrink-0 text-destructive-foreground" />
                )}
                <span>{check.text}</span>
              </li>
            ))}
          </ul>
        )}
        <ErrorLine error={action.error} />
        <Muted className="mt-3 wrap-anywhere">Hark keeps its data in {admin.status!.home}.</Muted>
      </Section>
      <Section title="License">
        <Muted>MIT licence.</Muted>
        <Muted className="mt-2">{UNOFFICIAL}</Muted>
      </Section>
    </>
  );
}
