import { X } from "lucide-react";
import { type ReactNode, useLayoutEffect, useRef } from "react";

import { Button } from "../components/ui/button";

export function Sheet({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  return (
    <dialog
      ref={dialog}
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      className="fixed inset-0 m-0 h-full max-h-none w-full max-w-none flex-col bg-background text-foreground open:flex"
    >
      <header className="app-header flex h-13 shrink-0 items-center justify-between gap-3 border-b px-4 sm:px-5">
        <h1 className="text-sm font-semibold">{title}</h1>
        <Button variant="ghost-muted" size="icon" onClick={onClose} aria-label={`Close ${title}`}>
          <X />
        </Button>
      </header>
      {children}
    </dialog>
  );
}
