import type { Notice } from "@hark/core/react";
import {
  IconAlertCircle,
  IconAlertTriangle,
  IconInfoCircle,
  IconX,
} from "@tabler/icons-react-native";
import { Pressable, Text, View } from "react-native";

import { FONT, useTheme } from "../theme";
import { T } from "./ui";

/** Text in backticks is a command to run on the host. */
export function Rich({ text, size = 14 }: { text: string; size?: number }) {
  const theme = useTheme();
  return (
    <T size={size}>
      {text.split(/(`[^`]+`)/g).map((part, index) =>
        part.startsWith("`") && part.endsWith("`") ? (
          <Text
            key={index}
            style={{ fontFamily: FONT.mono, fontSize: size - 1, color: theme.foreground }}
          >
            {part.slice(1, -1)}
          </Text>
        ) : (
          part
        ),
      )}
    </T>
  );
}

export function Notices({
  notices,
  onDismiss,
}: {
  notices: Notice[];
  onDismiss: (id: number) => void;
}) {
  const theme = useTheme();
  if (!notices.length) return null;
  return (
    <View style={{ gap: 8 }}>
      {notices.map((notice) => {
        const palette =
          notice.level === "error"
            ? {
                bg: theme.danger,
                border: theme.dangerBorder,
                fg: theme.dangerForeground,
                Icon: IconAlertCircle,
              }
            : notice.level === "warning"
              ? {
                  bg: theme.warning,
                  border: theme.warningBorder,
                  fg: theme.warningForeground,
                  Icon: IconAlertTriangle,
                }
              : { bg: theme.card, border: theme.border, fg: theme.primary, Icon: IconInfoCircle };
        return (
          <View
            key={notice.id}
            accessibilityRole="alert"
            style={{
              flexDirection: "row",
              gap: 10,
              alignItems: "flex-start",
              backgroundColor: palette.bg,
              borderColor: palette.border,
              borderWidth: 1,
              borderRadius: 12,
              padding: 12,
            }}
          >
            <palette.Icon size={18} color={palette.fg} style={{ marginTop: 1 }} />
            <View style={{ flex: 1 }}>
              <Rich text={notice.text} />
            </View>
            <Pressable
              onPress={() => onDismiss(notice.id)}
              accessibilityLabel="Dismiss"
              hitSlop={10}
            >
              <IconX size={16} color={theme.muted} />
            </Pressable>
          </View>
        );
      })}
    </View>
  );
}
