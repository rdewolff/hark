import type { BootState, DesktopBridge } from "@hark/core";
import { LoaderCircle } from "lucide-react";
import { useState } from "react";

import { Logo } from "../components/Logo";
import { Rich } from "../components/Notices";
import { Button } from "../components/ui/button";

type Blocked = Extract<BootState, { state: "blocked" }>;

function basename(path: string): string {
  return path.split(/[\\/]/).at(-1) ?? path;
}

/** The full-window states of §11.6: another gateway, a bad file, a gateway that keeps crashing. */
export function BlockedScreen({
  bridge,
  state,
  onState,
}: {
  bridge: DesktopBridge;
  state: Blocked;
  onState: (state: BootState) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const run = async (name: string, action: () => Promise<BootState | void>) => {
    setBusy(name);
    try {
      const next = await action();
      if (next) onState(next);
    } finally {
      setBusy(null);
    }
  };
  const spinner = (name: string) => busy === name && <LoaderCircle className="animate-spin" />;

  let title: string;
  let body: React.ReactNode;
  let actions: React.ReactNode;
  if (state.reason === "other_gateway") {
    const version = state.other.version ? ` (version ${state.other.version})` : "";
    title = "Hark is already running in the background";
    body = (
      <>
        <p>
          <Rich
            text={`${
              state.other.host === "app"
                ? `Another copy of the Hark app${version} is using Hark's data.`
                : `A \`hark serve\`${version} started outside the app is using Hark's data.`
            } The app runs Hark itself, so only one can run.`}
          />
        </p>
        {state.canStop && state.stopCommand ? (
          <>
            <p className="mt-3">Hark can stop it for you by running:</p>
            <pre className="mt-1.5 overflow-x-auto rounded-md bg-foreground/6 px-2.5 py-2 font-mono text-xs whitespace-pre-wrap">
              {state.stopCommand}
            </pre>
          </>
        ) : (
          <p className="mt-3">Stop it where you started it, then try again.</p>
        )}
      </>
    );
    actions = (
      <>
        {state.canStop ? (
          <Button onClick={() => void run("stop", () => bridge.boot.replaceOther())}>
            {spinner("stop")}
            Stop it and continue
          </Button>
        ) : (
          <Button onClick={() => void run("retry", () => bridge.boot.retry())}>
            {spinner("retry")}
            Try again
          </Button>
        )}
        {state.canStop && (
          <Button variant="outline" onClick={() => void run("retry", () => bridge.boot.retry())}>
            {spinner("retry")}
            Try again
          </Button>
        )}
        <Button variant="ghost-muted" onClick={() => void bridge.app.quit()}>
          Quit Hark
        </Button>
      </>
    );
  } else if (state.reason === "invalid_file") {
    title = `Hark can't read ${basename(state.file)}`;
    body = (
      <pre className="overflow-x-auto rounded-md bg-foreground/6 px-2.5 py-2 font-mono text-xs whitespace-pre-wrap">
        {state.message}
      </pre>
    );
    actions = (
      <>
        <Button onClick={() => void run("retry", () => bridge.boot.retry())}>
          {spinner("retry")}
          Try again
        </Button>
        <Button variant="outline" onClick={() => void bridge.app.openConfigFile()}>
          Open the file
        </Button>
      </>
    );
  } else {
    title = "Hark stopped unexpectedly";
    body = <p>{state.message}</p>;
    actions = (
      <>
        <Button onClick={() => void bridge.app.relaunch()}>Restart Hark</Button>
        <Button variant="outline" onClick={() => void bridge.app.showLog()}>
          Show log
        </Button>
      </>
    );
  }

  return (
    <main className="drag-region flex min-h-full items-center justify-center px-4 py-10">
      <section
        aria-labelledby="blocked-title"
        className="w-full max-w-sm rounded-2xl border bg-card p-6 shadow-xs/5"
      >
        <Logo className="size-10" />
        <h1 id="blocked-title" className="mt-4 text-lg font-semibold">
          {title}
        </h1>
        <div className="mt-2 text-sm text-muted-foreground">
          {typeof body === "string" ? <Rich text={body} /> : body}
        </div>
        <div className="mt-5 flex flex-wrap gap-2">{actions}</div>
      </section>
    </main>
  );
}
