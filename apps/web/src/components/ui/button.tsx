import type { ButtonHTMLAttributes } from "react";

import { cn } from "../../lib/cn";

/** T3 Code's button, reduced to the variants Hark uses. */
const BASE =
  "relative inline-flex shrink-0 cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-[var(--control-radius)] border font-medium text-base outline-none transition-[box-shadow,scale,background-color] active:scale-[0.97] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64 sm:text-sm [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4.5 sm:[&_svg:not([class*='size-'])]:size-4";

const VARIANTS = {
  default:
    "border-primary bg-primary text-primary-foreground shadow-xs shadow-primary/24 inset-shadow-[0_1px_rgb(255_255_255/16%)] hover:bg-primary/90",
  destructive:
    "border-destructive bg-destructive text-white shadow-xs shadow-destructive/24 inset-shadow-[0_1px_rgb(255_255_255/16%)] hover:bg-destructive/90",
  outline:
    "border-input bg-popover text-foreground shadow-xs/5 hover:bg-accent dark:bg-input/32 dark:hover:bg-input/64",
  ghost: "border-transparent text-foreground hover:bg-accent",
  "ghost-muted": "border-transparent text-muted-foreground hover:bg-accent hover:text-foreground",
} as const;

const SIZES = {
  default: "h-9 px-[calc(--spacing(3)-1px)] sm:h-8",
  sm: "h-8 gap-1.5 px-[calc(--spacing(2.5)-1px)] sm:h-7",
  lg: "h-10 px-[calc(--spacing(3.5)-1px)] sm:h-9",
  icon: "size-9 sm:size-8",
  "icon-lg": "size-11 rounded-full sm:size-10",
  call: "h-12 rounded-full px-6 text-base sm:h-11 sm:text-base [&_svg:not([class*='size-'])]:size-5",
} as const;

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: keyof typeof VARIANTS;
  size?: keyof typeof SIZES;
}

export function Button({
  className,
  variant = "default",
  size = "default",
  type = "button",
  ...props
}: ButtonProps) {
  return (
    <button
      type={type}
      className={cn(BASE, VARIANTS[variant], SIZES[size], className)}
      {...props}
    />
  );
}
