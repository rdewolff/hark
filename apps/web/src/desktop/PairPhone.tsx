import type { DesktopBridge, DeviceInfo, PairingCodeResult, RemoteStatus } from "@hark/core";
import { Check } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "../components/ui/button";
import { formatPairingCode } from "../lib/device";
import { Section } from "./ui";
import type { AdminState } from "./useAdmin";
import { ErrorLine, LinkButton, Muted, Spinner, TextField, useAction } from "./ui";

/** The phone address (§10): Tailscale Serve when it can, or an address the user types. */
export function AddressSection({ bridge, admin }: { bridge: DesktopBridge; admin: AdminState }) {
  const [remote, setRemote] = useState<RemoteStatus | null>(null);
  const [own, setOwn] = useState("");
  const [typing, setTyping] = useState(false);
  const action = useAction();
  const load = useCallback(async () => {
    try {
      setRemote(await admin.admin.remote());
    } catch {
      setRemote(null);
    }
  }, [admin.admin]);
  useEffect(() => {
    void load();
  }, [load]);

  const publicUrl = admin.status?.phone.publicUrl ?? null;
  const save = (url: string | null) =>
    action.run("save", async () => {
      await admin.act((a) => a.updateConfig({ publicUrl: url }));
      setTyping(false);
      await load();
    });
  const ts = remote?.tailscale;

  return (
    <div>
      {publicUrl ? (
        <p className="text-sm">
          Phones reach this computer at <span className="font-mono wrap-anywhere">{publicUrl}</span>
          .
        </p>
      ) : (
        <Muted>No phone address yet.</Muted>
      )}
      {remote?.reachable === false && (
        <p className="mt-1.5 text-sm text-warning-foreground" role="alert">
          Hark can't reach itself at that address. Check that Tailscale is connected.
        </p>
      )}
      {ts && (
        <div className="mt-3 text-sm">
          {ts.state === "serving" && ts.url && ts.url !== publicUrl && (
            <>
              <p>
                Phones reach this computer at{" "}
                <span className="font-mono wrap-anywhere">{ts.url}</span>.
              </p>
              <Button className="mt-2" variant="outline" onClick={() => void save(ts.url)}>
                Use this address
              </Button>
            </>
          )}
          {ts.state === "serving" && ts.url === publicUrl && (
            <Button
              variant="ghost-muted"
              onClick={() =>
                void action.run("off", async () =>
                  setRemote(await admin.act((a) => a.disableTailscale())),
                )
              }
            >
              <Spinner show={action.busy === "off"} />
              Turn off phone access
            </Button>
          )}
          {ts.state === "ready" && (
            <>
              <Muted>
                Hark can make this computer reachable from your phones with Tailscale by running:
              </Muted>
              <pre className="mt-1.5 overflow-x-auto rounded-md bg-foreground/6 px-2.5 py-2 font-mono text-xs whitespace-pre-wrap">
                {ts.command}
              </pre>
              <Button
                className="mt-2"
                onClick={() =>
                  void action.run("on", async () =>
                    setRemote(await admin.act((a) => a.enableTailscale())),
                  )
                }
              >
                <Spinner show={action.busy === "on"} />
                Turn on phone access
              </Button>
              {action.error &&
                (action.error as { code?: string }).code === "tailscale_permission_denied" && (
                  <>
                    <ErrorLine>
                      Tailscale refused. Run this in a terminal with administrator rights:
                    </ErrorLine>
                    <pre className="mt-1.5 overflow-x-auto rounded-md bg-foreground/6 px-2.5 py-2 font-mono text-xs">
                      {ts.command}
                    </pre>
                  </>
                )}
            </>
          )}
          {ts.state === "no_https" && (
            <Muted>
              Turn on HTTPS certificates for your tailnet, then check again.{" "}
              <LinkButton
                onClick={() =>
                  void bridge.app.openExternal("https://login.tailscale.com/admin/dns")
                }
              >
                Tailscale DNS settings
              </LinkButton>
            </Muted>
          )}
          {ts.state === "stopped" && <Muted>Open Tailscale and sign in, then check again.</Muted>}
          {ts.state === "missing" && (
            <Muted>
              A phone's browser only uses the microphone over HTTPS, so the phone needs an HTTPS
              address for this computer. Tailscale is the simplest way: install it here and on the
              phone.{" "}
              <LinkButton
                onClick={() => void bridge.app.openExternal("https://tailscale.com/download")}
              >
                Get Tailscale
              </LinkButton>
            </Muted>
          )}
          {(ts.state === "no_https" || ts.state === "stopped" || ts.state === "missing") && (
            <div className="mt-2">
              <Button size="sm" variant="outline" onClick={() => void load()}>
                Check again
              </Button>
            </div>
          )}
        </div>
      )}
      {action.error &&
        (action.error as { code?: string }).code !== "tailscale_permission_denied" && (
          <ErrorLine error={action.error} />
        )}
      <div className="mt-3">
        {typing ? (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void save(own.trim() || null);
            }}
          >
            <TextField
              label="HTTPS address"
              type="url"
              value={own}
              onChange={setOwn}
              placeholder="https://my-computer.example.net"
              mono
            />
            <div className="mt-2 flex gap-2">
              <Button type="submit" disabled={!own.trim().startsWith("https://")}>
                <Spinner show={action.busy === "save"} />
                Save
              </Button>
              <Button variant="ghost-muted" onClick={() => setTyping(false)}>
                Cancel
              </Button>
            </div>
          </form>
        ) : (
          <LinkButton onClick={() => setTyping(true)}>I have my own HTTPS address</LinkButton>
        )}
      </div>
    </div>
  );
}

/** The pairing sheet's body: a QR for `<publicUrl>/#pair=<code>`, valid 5 minutes. */
export function PairPhone({ bridge, admin }: { bridge: DesktopBridge; admin: AdminState }) {
  const publicUrl = admin.status?.phone.publicUrl ?? null;
  const [pairing, setPairing] = useState<PairingCodeResult | null>(null);
  const [left, setLeft] = useState(0);
  const [paired, setPaired] = useState<DeviceInfo | null>(null);
  const known = useRef<Set<string> | null>(null);
  const action = useAction();

  const create = useCallback(
    () =>
      action.run("code", async () => {
        setPaired(null);
        setPairing(await admin.admin.createPairingCode());
      }),
    [action.run, admin.admin],
  );

  useEffect(() => {
    if (publicUrl && !pairing) void create();
  }, [publicUrl, pairing, create]);

  useEffect(() => {
    if (!pairing) return;
    const tick = () => setLeft(Math.max(0, Date.parse(pairing.expiresAt) - Date.now()));
    tick();
    const timer = setInterval(tick, 1_000);
    return () => clearInterval(timer);
  }, [pairing]);

  // While open: a new device closes the countdown.
  useEffect(() => {
    if (!pairing || paired) return;
    let stopped = false;
    const poll = async () => {
      const devices = await admin.admin.devices().catch(() => null);
      if (stopped || !devices) return;
      if (!known.current) {
        known.current = new Set(devices.map((device) => device.id));
        return;
      }
      const added = devices.find((device) => !known.current!.has(device.id));
      if (added) {
        setPaired(added);
        void admin.refresh();
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 2_000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [pairing, paired, admin]);

  if (!publicUrl)
    return (
      <div>
        <Muted className="mb-3">First, give your phones an HTTPS address for this computer.</Muted>
        <AddressSection bridge={bridge} admin={admin} />
      </div>
    );
  if (paired)
    return (
      <p className="flex items-center gap-2 text-sm" role="status">
        <Check className="size-4 text-emerald-500" />
        Paired: {paired.name}
      </p>
    );
  const minutes = Math.floor(left / 60_000);
  const seconds = Math.floor((left % 60_000) / 1_000);
  return (
    <div className="flex flex-col items-center text-center">
      {pairing && (
        <>
          <img
            src={`data:image/svg+xml;base64,${btoa(pairing.qrSvg)}`}
            alt={`QR code for ${new URL(pairing.url).origin}`}
            className="size-56 rounded-lg bg-white p-2"
          />
          <p className="mt-2 select-text break-all text-sm">{new URL(pairing.url).origin}</p>
          <p className="mt-3 font-mono text-xl tracking-[0.2em]" aria-label="Pairing code">
            {formatPairingCode(pairing.code)}
          </p>
          <Muted className="mt-1">
            {left > 0
              ? `Valid for ${minutes}:${String(seconds).padStart(2, "0")}, once.`
              : "This code expired."}
          </Muted>
        </>
      )}
      <Muted className="mt-3">
        Scan with the phone's camera to use Hark in its browser, or with the Hark mobile app.
      </Muted>
      <ErrorLine error={action.error} />
      <Button className="mt-3" variant="outline" onClick={() => void create()}>
        <Spinner show={action.busy === "code"} />
        New code
      </Button>
    </div>
  );
}

/** Settings → Phone: the listener, the address, the devices. */
export function PhoneSection({
  bridge,
  admin,
  onPairPhone,
}: {
  bridge: DesktopBridge;
  admin: AdminState;
  onPairPhone: () => void;
}) {
  const [devices, setDevices] = useState<DeviceInfo[] | null>(null);
  const [port, setPort] = useState("");
  const action = useAction();
  const load = useCallback(
    () => admin.admin.devices().then(setDevices, () => setDevices([])),
    [admin.admin],
  );
  useEffect(() => {
    void load();
  }, [load, admin.status?.phone.devices]);
  const listen = admin.status!.listen;
  const currentPort = listen.address.slice(listen.address.lastIndexOf(":") + 1);
  return (
    <>
      <Section title="Connection">
        {listen.error && (
          <div
            className="mb-3 rounded-lg border border-warning/32 bg-warning-surface px-3 py-2.5 text-sm"
            role="alert"
          >
            <p>
              {listen.error === "in_use"
                ? `Port ${currentPort} is used by another program, so phones can't connect.`
                : listen.error === "denied"
                  ? `Hark isn't allowed to use port ${currentPort}, so phones can't connect.`
                  : `Hark can't listen on ${listen.address} right now, so phones can't connect.`}{" "}
              Calls on this computer still work.
            </p>
            <div className="mt-2 flex flex-wrap items-end gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() => void action.run("retry", () => admin.act((a) => a.retryListen()))}
              >
                <Spinner show={action.busy === "retry"} />
                Try again
              </Button>
              <form
                className="flex items-end gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  const host = listen.address.slice(0, listen.address.lastIndexOf(":"));
                  void action.run("port", () =>
                    admin.act((a) => a.updateConfig({ listen: `${host}:${port.trim()}` })),
                  );
                }}
              >
                <input
                  aria-label="Port"
                  inputMode="numeric"
                  value={port}
                  onChange={(event) => setPort(event.target.value.replace(/\D/g, ""))}
                  placeholder="Another port"
                  className="h-7 w-28 rounded-lg border border-input bg-background px-2 text-sm dark:bg-input/32"
                />
                <Button size="sm" type="submit" disabled={!port}>
                  <Spinner show={action.busy === "port"} />
                  Use it
                </Button>
              </form>
            </div>
            <ErrorLine error={action.error} />
          </div>
        )}
        <AddressSection bridge={bridge} admin={admin} />
      </Section>
      <Section title="Paired devices">
        {devices && devices.length === 0 && <Muted className="mt-1">None yet.</Muted>}
        <ul className="mt-1 flex flex-col divide-y">
          {devices?.map((device) => (
            <li key={device.id} className="flex items-center justify-between gap-2 py-2 text-sm">
              <span className="min-w-0 wrap-anywhere">
                {device.name}
                <span className="block text-xs text-muted-foreground">
                  Paired {new Date(device.createdAt).toLocaleDateString()}
                  {device.lastSeenAt
                    ? `, last seen ${new Date(device.lastSeenAt).toLocaleDateString()}`
                    : ""}
                </span>
              </span>
              <Button
                size="sm"
                variant="ghost-muted"
                onClick={() =>
                  void action.run(`revoke-${device.id}`, async () => {
                    await admin.act((a) => a.revokeDevice(device.id));
                    await load();
                  })
                }
              >
                Revoke
              </Button>
            </li>
          ))}
        </ul>
        {!listen.error && <ErrorLine error={action.error} />}
        <Button className="mt-3" onClick={onPairPhone}>
          Pair a phone
        </Button>
      </Section>
    </>
  );
}
