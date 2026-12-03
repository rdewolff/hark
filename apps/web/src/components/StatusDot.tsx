import { type CardStatus, STATUS_LABEL } from "@hark/core";

import { cn } from "../lib/cn";

/** The same colors T3 Code's sidebar uses for each thread state. */
const STYLES: Record<CardStatus, { text: string; dot: string; pulse: boolean }> = {
  running: {
    text: "text-sky-600 dark:text-sky-300/80",
    dot: "bg-sky-500 dark:bg-sky-300/80",
    pulse: true,
  },
  needs_approval: {
    text: "text-amber-600 dark:text-amber-300/90",
    dot: "bg-amber-500 dark:bg-amber-300/90",
    pulse: false,
  },
  needs_input: {
    text: "text-indigo-600 dark:text-indigo-300/90",
    dot: "bg-indigo-500 dark:bg-indigo-300/90",
    pulse: false,
  },
  completed: {
    text: "text-emerald-600 dark:text-emerald-300/90",
    dot: "bg-emerald-500 dark:bg-emerald-300/90",
    pulse: false,
  },
  failed: {
    text: "text-red-600 dark:text-red-300/90",
    dot: "bg-red-500 dark:bg-red-300/90",
    pulse: false,
  },
  interrupted: { text: "text-muted-foreground", dot: "bg-muted-foreground", pulse: false },
};

export function StatusDot({ status, className }: { status: CardStatus; className?: string }) {
  const style = STYLES[status];
  return (
    <span
      aria-hidden
      className={cn(
        "size-2 shrink-0 rounded-full",
        style.dot,
        style.pulse && "animate-status-pulse",
        className,
      )}
    />
  );
}

export function StatusLabel({ status }: { status: CardStatus }) {
  return (
    <span className={cn("shrink-0 text-xs font-medium", STYLES[status].text)}>
      {STATUS_LABEL[status]}
    </span>
  );
}
