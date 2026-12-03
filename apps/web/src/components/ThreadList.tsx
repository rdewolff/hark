import { relativeTime, type ThreadCard } from "@hark/core";
import { ArrowUpRight } from "lucide-react";
import { useEffect, useState } from "react";

import { cn } from "../lib/cn";
import { StatusDot, StatusLabel } from "./StatusDot";

function useNow(intervalMs: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

export function ThreadList({ threads }: { threads: ThreadCard[] }) {
  const now = useNow(30_000);
  return (
    <section aria-labelledby="threads-heading" className="flex flex-col gap-2">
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
                    {relativeTime(thread.updatedAt, now)}
                  </span>
                </span>
                <StatusLabel status={thread.status} />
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
              <li key={thread.threadId} className="border-b last:border-b-0">
                {thread.link ? (
                  <a
                    href={thread.link}
                    target="_blank"
                    rel="noreferrer"
                    className="group flex items-center gap-3 px-3.5 py-2.5 outline-none transition-colors hover:bg-accent focus-visible:bg-accent"
                    aria-label={`${thread.title}, open in T3 Code`}
                  >
                    {row}
                  </a>
                ) : (
                  <div className="flex items-center gap-3 px-3.5 py-2.5">{row}</div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
