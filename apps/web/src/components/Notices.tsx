import { CircleAlert, Info, TriangleAlert, X } from "lucide-react";

import type { Notice } from "@hark/core/react";
import { cn } from "../lib/cn";

const STYLE = {
  info: { box: "border-border bg-card", icon: Info, iconClass: "text-info-foreground" },
  warning: {
    box: "border-warning/32 bg-warning-surface",
    icon: TriangleAlert,
    iconClass: "text-warning-foreground",
  },
  error: {
    box: "border-destructive/32 bg-error-surface",
    icon: CircleAlert,
    iconClass: "text-destructive-foreground",
  },
} as const;

/** Text in backticks is a command to run on the host. */
function Rich({ text }: { text: string }) {
  return (
    <>
      {text.split(/(`[^`]+`)/g).map((part, index) =>
        part.startsWith("`") && part.endsWith("`") ? (
          <code key={index} className="rounded bg-foreground/6 px-1 py-px font-mono text-[0.85em]">
            {part.slice(1, -1)}
          </code>
        ) : (
          part
        ),
      )}
    </>
  );
}

export function Notices({
  notices,
  onDismiss,
}: {
  notices: Notice[];
  onDismiss: (id: number) => void;
}) {
  if (!notices.length) return null;
  return (
    <div className="flex flex-col gap-2" aria-live="polite">
      {notices.map((notice) => {
        const style = STYLE[notice.level];
        const Icon = style.icon;
        return (
          <div
            key={notice.id}
            role={notice.level === "error" ? "alert" : "status"}
            className={cn(
              "flex items-start gap-2.5 rounded-lg border px-3 py-2.5 text-sm",
              style.box,
            )}
          >
            <Icon className={cn("mt-0.5 size-4 shrink-0", style.iconClass)} />
            <p className="min-w-0 flex-1 leading-relaxed">
              <Rich text={notice.text} />
            </p>
            <button
              type="button"
              onClick={() => onDismiss(notice.id)}
              className="-m-1 rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
              aria-label="Dismiss"
            >
              <X className="size-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}

export { Rich };
