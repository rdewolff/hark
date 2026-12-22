import {
  ChevronLeft,
  ChevronRight,
  Headphones,
  Info,
  KeyRound,
  MessageCircle,
  Phone,
  SlidersHorizontal,
  Smartphone,
  Terminal,
} from "lucide-react";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";

import { Button } from "../components/ui/button";
import { cn } from "../lib/cn";
import { Sheet } from "./Sheet";

const SECTIONS = {
  general: { label: "General", detail: "Startup and keyboard shortcuts", icon: SlidersHorizontal },
  t3: { label: "T3 Code", detail: "Connection and access", icon: Terminal },
  assistant: { label: "Assistant", detail: "Base prompt and response style", icon: MessageCircle },
  openai: { label: "OpenAI", detail: "API key and usage", icon: KeyRound },
  audio: { label: "Audio", detail: "Microphone and speaker", icon: Headphones },
  calls: { label: "Calls", detail: "Announcements, history and limits", icon: Phone },
  phone: { label: "Phone", detail: "Connection and paired devices", icon: Smartphone },
  about: { label: "About", detail: "Version, updates and diagnostics", icon: Info },
};

export type SettingsSection = keyof typeof SECTIONS;
const sectionIds = Object.keys(SECTIONS) as SettingsSection[];

export function SettingsLayout({
  initialSection,
  onClose,
  sections,
}: {
  initialSection?: SettingsSection;
  onClose: () => void;
  sections: Record<SettingsSection, ReactNode>;
}) {
  const [selected, select] = useState<SettingsSection | null>(initialSection ?? null);
  const active = selected ?? "general";
  const heading = useRef<HTMLHeadingElement>(null);
  const list = useRef<HTMLElement>(null);
  const lastSelected = useRef(initialSection);

  useLayoutEffect(() => {
    if (selected) {
      lastSelected.current = selected;
      heading.current?.focus();
    } else if (lastSelected.current) {
      list.current
        ?.querySelector<HTMLButtonElement>(`button[value="${lastSelected.current}"]`)
        ?.focus();
    }
  }, [selected]);

  return (
    <Sheet title="Settings" onClose={onClose}>
      <div className="min-h-0 flex-1 min-[720px]:grid min-[720px]:grid-cols-[12rem_minmax(0,1fr)]">
        <nav
          ref={list}
          aria-label="Settings sections"
          className={cn(
            "h-full overflow-y-auto px-4 py-3 min-[720px]:block min-[720px]:border-r min-[720px]:bg-muted min-[720px]:px-2.5",
            selected && "hidden",
          )}
        >
          <ul className="mx-auto max-w-lg divide-y min-[720px]:space-y-0.5 min-[720px]:divide-none">
            {sectionIds.map((id) => {
              const { label, detail, icon: Icon } = SECTIONS[id];
              return (
                <li key={id}>
                  <button
                    type="button"
                    value={id}
                    aria-label={label}
                    aria-describedby={`settings-description-${id}`}
                    aria-current={id === active ? "page" : undefined}
                    onClick={() => select(id)}
                    className="flex min-h-14 w-full cursor-pointer items-center gap-3 rounded-lg px-2.5 py-2 text-left hover:bg-accent min-[720px]:min-h-10 min-[720px]:gap-2 min-[720px]:aria-[current=page]:bg-primary/10 min-[720px]:aria-[current=page]:font-semibold"
                  >
                    <Icon aria-hidden="true" className="size-4.5 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-medium">{label}</span>
                      <span
                        id={`settings-description-${id}`}
                        className="block text-xs text-muted-foreground min-[720px]:hidden"
                      >
                        {detail}
                      </span>
                    </span>
                    <ChevronRight
                      aria-hidden="true"
                      className="size-4 shrink-0 text-muted-foreground min-[720px]:hidden"
                    />
                  </button>
                </li>
              );
            })}
          </ul>
        </nav>
        <section
          key={active}
          aria-labelledby="settings-section-heading"
          className={cn("h-full min-w-0 overflow-y-auto min-[720px]:block", !selected && "hidden")}
        >
          <div className="mx-auto w-full max-w-[39rem] px-5 pt-3 pb-8 min-[720px]:px-7 min-[720px]:pt-6">
            <Button
              variant="ghost-muted"
              className="-ml-2 mb-2 h-11 min-[720px]:hidden"
              onClick={() => select(null)}
            >
              <ChevronLeft aria-hidden="true" />
              Back to settings
            </Button>
            <h2
              ref={heading}
              id="settings-section-heading"
              tabIndex={-1}
              className="mb-2 text-xl font-semibold tracking-tight outline-none"
            >
              {SECTIONS[active].label}
            </h2>
            {sections[active]}
          </div>
        </section>
      </div>
    </Sheet>
  );
}
