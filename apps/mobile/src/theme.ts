import type { CardStatus } from "@hark/core";
import { useColorScheme } from "react-native";

/** T3 Code's mobile tokens (apps/mobile generated-uniwind-default-theme-variables.json). */
const LIGHT = {
  screen: "#fcfcfc",
  card: "#ffffff",
  groupedCard: "#f4f4f5",
  foreground: "#27272a",
  muted: "#6f6f79",
  border: "#e4e4e7",
  separator: "rgba(228, 228, 231, 0.55)",
  /** The bar shown while the call is inside a thread: the primary color at 12%. */
  inside: "#e1e7f8",
  primary: "#1b4ed8",
  primaryForeground: "#ffffff",
  input: "#ffffff",
  inputBorder: "#d4d4d8",
  danger: "#fcebec",
  dangerBorder: "rgba(251, 44, 54, 0.32)",
  dangerForeground: "#c10007",
  warning: "#fcf4e8",
  warningBorder: "rgba(254, 154, 0, 0.32)",
  warningForeground: "#bb4d00",
  destructive: "#ef4444",
  orbUser: "#0ea5e9",
  orbIdle: "#d4d4d8",
};

const DARK: typeof LIGHT = {
  screen: "#0a0a0a",
  card: "#111111",
  groupedCard: "#1a1b1b",
  foreground: "#f5f5f5",
  muted: "#838383",
  border: "#191919",
  separator: "rgba(25, 25, 25, 0.55)",
  inside: "#0f1626",
  primary: "#346bf1",
  primaryForeground: "#ffffff",
  input: "#111111",
  inputBorder: "#1e1e1e",
  danger: "#301214",
  dangerBorder: "rgba(255, 100, 103, 0.32)",
  dangerForeground: "#ff6467",
  warning: "#312108",
  warningBorder: "rgba(255, 185, 0, 0.32)",
  warningForeground: "#ffb900",
  destructive: "#e5484d",
  orbUser: "#7dd3fc",
  orbIdle: "#3f3f46",
};

export type Theme = typeof LIGHT & { dark: boolean };

export function useTheme(): Theme {
  const dark = useColorScheme() === "dark";
  return { ...(dark ? DARK : LIGHT), dark };
}

/** The same status colors T3 Code's sidebar uses. */
export function statusColor(status: CardStatus, dark: boolean): string {
  const colors: Record<CardStatus, [string, string]> = {
    running: ["#0284c7", "#7dd3fc"],
    needs_approval: ["#d97706", "#fcd34d"],
    needs_input: ["#4f46e5", "#a5b4fc"],
    completed: ["#059669", "#6ee7b7"],
    failed: ["#dc2626", "#fca5a5"],
    interrupted: ["#71717a", "#838383"],
  };
  return colors[status][dark ? 1 : 0];
}

export const FONT = {
  regular: "DMSans_400Regular",
  medium: "DMSans_500Medium",
  semibold: "DMSans_600SemiBold",
  mono: "Menlo",
};
