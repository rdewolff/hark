import { ArrowUp, Mic, MicOff, PhoneOff } from "lucide-react";
import { type FormEvent, useState } from "react";

import { cn } from "../lib/cn";
import { Button } from "./ui/button";
import { Kbd } from "./ui/kbd";

export function CallBar({
  muted,
  ending,
  inside,
  onMute,
  onHangUp,
  onSend,
}: {
  muted: boolean;
  ending: boolean;
  /** The call is inside a thread: what is typed is for it, and Esc leaves it. */
  inside: boolean;
  onMute: () => void;
  onHangUp: () => void;
  onSend: (text: string) => void;
}) {
  const [text, setText] = useState("");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!text.trim()) return;
    onSend(text);
    setText("");
  };
  return (
    <div className="surface-glass sticky bottom-0 border-t pb-[env(safe-area-inset-bottom)]">
      <div className="mx-auto flex w-full max-w-[46rem] items-center gap-2 px-4 py-3 sm:px-5">
        <Button
          variant="outline"
          size="icon-lg"
          onClick={onMute}
          aria-pressed={muted}
          aria-label={muted ? "Unmute microphone" : "Mute microphone"}
          title="Mute (Space)"
          className={cn(muted && "border-destructive/40 text-destructive-foreground")}
        >
          {muted ? <MicOff /> : <Mic />}
        </Button>
        <form
          onSubmit={submit}
          className="flex min-w-0 flex-1 items-center rounded-full border border-input bg-background pe-1 shadow-xs/5 has-focus-visible:border-ring has-focus-visible:ring-[3px] has-focus-visible:ring-ring/24 dark:bg-input/32"
        >
          <input
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder={inside ? "Message this thread…" : "Type instead of talking…"}
            aria-label="Message"
            enterKeyHint="send"
            className="h-10 min-w-0 flex-1 bg-transparent ps-4 text-base outline-none placeholder:text-muted-foreground sm:h-9 sm:text-sm"
          />
          <Button
            type="submit"
            size="icon"
            className="size-8 rounded-full sm:size-7"
            disabled={!text.trim()}
            aria-label="Send"
          >
            <ArrowUp />
          </Button>
        </form>
        <Button
          variant="destructive"
          size="icon-lg"
          onClick={onHangUp}
          disabled={ending}
          aria-label="Hang up"
          title={inside ? "Hang up" : "Hang up (Esc)"}
        >
          <PhoneOff />
        </Button>
      </div>
      <p className="hidden pb-2 text-center text-2xs text-muted-foreground sm:block">
        <Kbd>Space</Kbd> mute · <Kbd>Esc</Kbd> {inside ? "leave thread" : "hang up"}
      </p>
    </div>
  );
}
