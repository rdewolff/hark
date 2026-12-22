import { STATUS_LABEL, type ThreadFocus } from "@hark/core";
import { ArrowLeft, ArrowUpRight } from "lucide-react";
import type { Ref } from "react";

import { Rich } from "./Notices";
import { StatusDot } from "./StatusDot";
import { Button } from "./ui/button";

/** Which thread the call is inside, and the way back to all of them. */
export function ThreadBar({
  focus,
  disabled,
  onLeave,
  ref,
}: {
  focus: ThreadFocus;
  disabled: boolean;
  onLeave: () => void;
  ref?: Ref<HTMLElement>;
}) {
  return (
    <section
      ref={ref}
      tabIndex={-1}
      aria-label={`Inside the thread ${focus.title}`}
      className="sticky top-13 z-10 border-b bg-[color-mix(in_srgb,var(--primary)_12%,var(--background))] outline-none"
    >
      <div className="flex items-center gap-3 px-4 py-2 sm:px-5">
        <Button variant="outline" size="sm" onClick={onLeave} disabled={disabled}>
          <ArrowLeft />
          All threads
        </Button>
        <StatusDot status={focus.status} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{focus.title}</span>
          <span className="block truncate text-2xs text-muted-foreground">
            {focus.project ? `${focus.project} · ` : ""}
            {STATUS_LABEL[focus.status]}
          </span>
        </span>
        {focus.link && (
          <a
            href={focus.link}
            target="_blank"
            rel="noreferrer"
            aria-label="Open this thread in T3 Code"
            className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-xs text-muted-foreground hover:text-foreground"
          >
            <span className="hidden sm:inline">Open in T3 Code</span>
            <ArrowUpRight aria-hidden className="size-3.5" />
          </a>
        )}
      </div>
    </section>
  );
}

/** The thread's last message, and how much of the rest waits outside. */
export function ThreadMessage({ focus, waiting }: { focus: ThreadFocus; waiting: number }) {
  const asks = focus.status === "needs_input";
  return (
    <section aria-labelledby="message-heading" className="flex flex-col gap-2">
      <h2 id="message-heading" className="px-1 text-sm font-medium">
        {asks ? "This thread asks" : "Last message from this thread"}
      </h2>
      <p className="rounded-xl border bg-card p-4 text-sm leading-relaxed wrap-anywhere shadow-xs/5">
        {focus.message ? (
          <Rich text={focus.message} />
        ) : (
          <span className="text-muted-foreground">Nothing yet.</span>
        )}
      </p>
      {waiting > 0 && (
        <p className="mt-2 text-center text-xs text-muted-foreground" aria-live="polite">
          {waiting === 1
            ? "1 update from another thread is waiting. You'll hear it when you leave."
            : `${waiting} updates from other threads are waiting. You'll hear them when you leave.`}
        </p>
      )}
    </section>
  );
}
