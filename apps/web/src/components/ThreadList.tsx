import { relativeTime, STATUS_LABEL, type ThreadCard } from "@hark/core";
import { ArrowRight, ArrowUpRight } from "lucide-react";
import { type Ref, useEffect, useState } from "react";

import { cn } from "../lib/cn";
import { StatusDot, StatusLabel } from "./StatusDot";
import { Button } from "./ui/button";

function useNow(intervalMs: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

export function ThreadList({
  threads,
  onEnter,
  entering,
  ending = false,
  ref,
}: {
  threads: ThreadCard[];
  /** Takes the call into a thread; without it (no call, or an older gateway) rows only link. */
  onEnter?: ((threadId: string) => void) | undefined;
  /** The thread being entered. */
  entering?: string | null | undefined;
  /** The call is being hung up. */
  ending?: boolean;
  ref?: Ref<HTMLElement>;
}) {
  const now = useNow(30_000);
  return (
    <section
      ref={ref}
      tabIndex={-1}
      aria-labelledby="threads-heading"
      className="flex flex-col gap-2 outline-none"
    >
      <div className="flex items-baseline justify-between px-1">
        <h2 id="threads-heading" className="text-sm font-medium">
          Threads
        </h2>
        {threads.length > 0 && (
          <span className="text-2xs text-muted-foreground tabular-nums">{threads.length}</span>
        )}
      </div>
      {threads.length === 0 ? (
        <p className="rounded-xl border border-dashed px-4 py-6 text-center text-sm text-muted-foreground">
          Threads you start or message by voice show up here, and you hear when they finish.
        </p>
      ) : (
        <ul className="overflow-hidden rounded-xl border bg-card shadow-xs/5">
          {threads.map((thread) => {
            const row = (
              <>
                <StatusDot status={thread.status} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{thread.title}</span>
                  <span className="block truncate text-2xs text-muted-foreground">
                    {thread.project ? `${thread.project} · ` : ""}
                    {/* Next to the button there is room for one or the other on a phone. */}
                    {onEnter && <span className="sm:hidden">{STATUS_LABEL[thread.status]}</span>}
                    <span className={cn(onEnter && "hidden sm:inline")}>
                      {relativeTime(thread.updatedAt, now)}
                    </span>
                  </span>
                </span>
                <span className={cn("shrink-0", onEnter && "hidden sm:inline")}>
                  <StatusLabel status={thread.status} />
                </span>
                {/* Every row keeps the arrow's space so the status labels line up. */}
                <ArrowUpRight
                  aria-hidden
                  className={cn(
                    "size-3.5 shrink-0 text-muted-foreground opacity-0 transition-opacity",
                    thread.link && "group-hover:opacity-100 group-focus-visible:opacity-100",
                  )}
                />
              </>
            );
            return (
              <li key={thread.threadId} className="flex items-center border-b last:border-b-0">
                {thread.link ? (
                  <a
                    href={thread.link}
                    target="_blank"
                    rel="noreferrer"
                    className="group flex min-w-0 flex-1 items-center gap-3 px-3.5 py-2.5 outline-none transition-colors hover:bg-accent focus-visible:bg-accent"
                    aria-label={`${thread.title}, open in T3 Code`}
                  >
                    {row}
                  </a>
                ) : (
                  <div className="flex min-w-0 flex-1 items-center gap-3 px-3.5 py-2.5">{row}</div>
                )}
                {onEnter && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="me-3"
                    disabled={entering !== undefined || ending}
                    onClick={() => onEnter(thread.threadId)}
                    aria-label={`Enter ${thread.title}`}
                    title="Talk with this thread only"
                  >
                    {entering === thread.threadId ? "Entering…" : "Enter"}
                    <ArrowRight />
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
