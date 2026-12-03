import { describeError } from "@hark/core";
import { LoaderCircle } from "lucide-react";
import { type FormEvent, useState } from "react";

import { formatPairingCode as format } from "../lib/device";
import { Logo } from "./Logo";
import { Rich } from "./Notices";
import { Button } from "./ui/button";

export function PairScreen({
  onPair,
  pending,
  initialError,
}: {
  onPair: (code: string) => Promise<void>;
  pending: boolean;
  initialError: string | null;
}) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(initialError);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onPair(code);
    } catch (failure) {
      setError(describeError(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="flex min-h-full items-center justify-center px-4 py-10">
      <form
        onSubmit={submit}
        className="w-full max-w-sm rounded-2xl border bg-card p-6 shadow-xs/5"
      >
        <Logo className="size-10" />
        <h1 className="mt-4 text-lg font-semibold">Pair this device</h1>
        <p className="mt-1.5 text-sm text-muted-foreground">
          <Rich text="On the machine running Hark, run `hark pair`. Scan its QR code, or enter the code here." />
        </p>
        <label htmlFor="pair-code" className="mt-5 block text-xs font-medium text-muted-foreground">
          Pairing code
        </label>
        <span className="mt-1.5 flex rounded-lg border border-input bg-background shadow-xs/5 has-focus-visible:border-ring has-focus-visible:ring-[3px] has-focus-visible:ring-ring/24 dark:bg-input/32">
          <input
            id="pair-code"
            value={code}
            onChange={(event) => setCode(format(event.target.value))}
            placeholder="XXXX-XXXX"
            autoComplete="one-time-code"
            autoCapitalize="characters"
            spellCheck={false}
            autoFocus
            className="h-10 w-full bg-transparent px-3 font-mono text-base tracking-[0.2em] outline-none placeholder:text-muted-foreground/60"
          />
        </span>
        {error && (
          <p role="alert" className="mt-2 text-sm text-destructive-foreground">
            <Rich text={error} />
          </p>
        )}
        <Button
          type="submit"
          size="lg"
          className="mt-4 w-full"
          disabled={busy || pending || code.replace("-", "").length !== 8}
        >
          {(busy || pending) && <LoaderCircle className="animate-spin" />}
          Pair
        </Button>
      </form>
    </main>
  );
}
