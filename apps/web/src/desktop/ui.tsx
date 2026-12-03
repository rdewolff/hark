import { describeError, HarkError } from "@hark/core";
import { LoaderCircle } from "lucide-react";
import { type ReactNode, useCallback, useId, useState } from "react";

import { Rich } from "../components/Notices";
import { cn } from "../lib/cn";

/** Runs an action with a busy flag and an error worded for the app's window. */
export function useAction() {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<HarkError | Error | null>(null);
  const run = useCallback(async <T,>(name: string, action: () => Promise<T>) => {
    setBusy(name);
    setError(null);
    try {
      return await action();
    } catch (failure) {
      setError(failure instanceof Error ? failure : new Error(String(failure)));
      return undefined;
    } finally {
      setBusy(null);
    }
  }, []);
  return { busy, error, setError, run };
}

export function errorCode(error: unknown): string | null {
  return error instanceof HarkError ? error.code : null;
}

export function Spinner({ show }: { show: boolean }) {
  return show ? <LoaderCircle className="animate-spin" /> : null;
}

export function ErrorLine({ error, children }: { error?: unknown; children?: ReactNode }) {
  if (!error && !children) return null;
  return (
    <p role="alert" className="mt-2 text-sm text-destructive-foreground">
      {children ?? <Rich text={describeError(error, "app")} />}
    </p>
  );
}

export function Muted({ children, className }: { children: ReactNode; className?: string }) {
  return <p className={cn("text-sm text-muted-foreground", className)}>{children}</p>;
}

export function RadioRows<T extends string>({
  name,
  value,
  options,
  onChange,
  legend,
}: {
  name: string;
  value: T;
  options: Array<{ value: T; label: string; detail?: string }>;
  onChange: (value: T) => void;
  legend: string;
}) {
  return (
    <fieldset className="mt-3">
      <legend className="text-sm font-medium">{legend}</legend>
      <div className="mt-2 flex flex-col gap-1.5">
        {options.map((option) => (
          <label
            key={option.value}
            className={cn(
              "flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5 text-sm",
              value === option.value ? "border-primary/60 bg-primary/4" : "hover:bg-accent",
            )}
          >
            <input
              type="radio"
              name={name}
              value={option.value}
              checked={value === option.value}
              onChange={() => onChange(option.value)}
              className="mt-0.5 accent-[var(--primary)]"
            />
            <span>
              <span className="font-medium">{option.label}</span>
              {option.detail && (
                <span className="mt-0.5 block text-muted-foreground">{option.detail}</span>
              )}
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

export function TextField({
  label,
  value,
  onChange,
  type = "text",
  placeholder,
  autoFocus,
  mono,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: "text" | "password" | "number" | "url";
  placeholder?: string;
  autoFocus?: boolean;
  mono?: boolean;
}) {
  const id = useId();
  return (
    <div className="mt-3">
      <label htmlFor={id} className="block text-xs font-medium text-muted-foreground">
        {label}
      </label>
      <input
        id={id}
        type={type}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        autoFocus={autoFocus}
        spellCheck={false}
        autoComplete="off"
        className={cn(
          "mt-1.5 h-9 w-full rounded-lg border border-input bg-background px-3 text-sm shadow-xs/5 outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/24 dark:bg-input/32",
          mono && "font-mono",
        )}
      />
    </div>
  );
}

export function Checkbox({
  label,
  checked,
  onChange,
  detail,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  detail?: string;
}) {
  return (
    <label className="flex cursor-pointer items-start gap-2.5 py-1 text-sm">
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        className="mt-0.5 accent-[var(--primary)]"
      />
      <span>
        {label}
        {detail && <span className="block text-muted-foreground">{detail}</span>}
      </span>
    </label>
  );
}

export function LinkButton({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="text-sm text-muted-foreground underline underline-offset-2 hover:text-foreground"
    >
      {children}
    </button>
  );
}

export function Section({
  title,
  children,
  id,
}: {
  title: string;
  children: ReactNode;
  id?: string;
}) {
  return (
    <section aria-labelledby={`${id ?? title}-heading`} className="border-b py-5 last:border-b-0">
      <h2 id={`${id ?? title}-heading`} className="text-sm font-semibold">
        {title}
      </h2>
      <div className="mt-2">{children}</div>
    </section>
  );
}

export const ACCESS_OPTIONS = [
  { value: "auto", label: "Auto", detail: "Start, steer and stop threads." },
  {
    value: "full-access",
    label: "Full access",
    detail: "Also create and change projects. Threads started by voice run without review.",
  },
  {
    value: "read-only",
    label: "Read only",
    detail: "Answer questions. Voice cannot change anything.",
  },
] as const;

export type Access = (typeof ACCESS_OPTIONS)[number]["value"];

export function accessName(access: string | null): string {
  if (access === "auto") return "Auto access";
  if (access === "full-access") return "Full access";
  if (access === "read-only") return "Read-only access";
  return access ? `${access} access` : "the access chosen in T3 Code";
}

export function daysLeft(expiresAt: string | null): number {
  if (!expiresAt) return 0;
  return Math.max(0, Math.round((Date.parse(expiresAt) - Date.now()) / 86_400_000));
}
