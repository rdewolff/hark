import type { ReactNode } from "react";
import {
  ActivityIndicator,
  Pressable,
  type PressableProps,
  type StyleProp,
  Text,
  type TextProps,
  type ViewStyle,
} from "react-native";

import { FONT, useTheme } from "../theme";

export function T({
  weight = "regular",
  tone = "foreground",
  size = 15,
  style,
  ...props
}: TextProps & {
  weight?: keyof typeof FONT;
  tone?: "foreground" | "muted" | "primary" | "danger";
  size?: number;
}) {
  const theme = useTheme();
  const color =
    tone === "muted"
      ? theme.muted
      : tone === "primary"
        ? theme.primary
        : tone === "danger"
          ? theme.dangerForeground
          : theme.foreground;
  return (
    <Text
      {...props}
      style={[
        { fontFamily: FONT[weight], fontSize: size, color, lineHeight: Math.round(size * 1.4) },
        style,
      ]}
    />
  );
}

/** For a button beside a title: its height is fixed, and the title needs the width. */
export const BUTTON_TEXT_SCALE = 1.4;

type Variant = "primary" | "outline" | "destructive" | "ghost";

export function Button({
  variant = "primary",
  round = false,
  size = 44,
  busy = false,
  children,
  style,
  disabled,
  ...props
}: PressableProps & {
  variant?: Variant;
  round?: boolean;
  size?: number;
  busy?: boolean;
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useTheme();
  const background =
    variant === "primary"
      ? theme.primary
      : variant === "destructive"
        ? theme.destructive
        : variant === "outline"
          ? theme.card
          : "transparent";
  const border =
    variant === "outline" ? theme.inputBorder : variant === "ghost" ? "transparent" : background;
  return (
    <Pressable
      {...props}
      disabled={disabled || busy}
      style={({ pressed }) => [
        {
          height: size,
          minWidth: size,
          borderRadius: round ? size / 2 : 10,
          paddingHorizontal: round ? 0 : 18,
          backgroundColor: background,
          borderWidth: 1,
          borderColor: border,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 8,
          opacity: disabled ? 0.5 : 1,
          transform: [{ scale: pressed ? 0.97 : 1 }],
        },
        style,
      ]}
    >
      {busy ? (
        <ActivityIndicator
          color={variant === "outline" || variant === "ghost" ? theme.foreground : "#fff"}
        />
      ) : (
        children
      )}
    </Pressable>
  );
}
