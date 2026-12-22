import { STATUS_LABEL, type ThreadFocus } from "@hark/core";
import { IconArrowLeft, IconArrowUpRight } from "@tabler/icons-react-native";
import type { Ref } from "react";
import { type HostInstance, Linking, Pressable, View } from "react-native";

import { useTheme } from "../theme";
import { Rich } from "./Notices";
import { StatusDot } from "./Threads";
import { Button, BUTTON_TEXT_SCALE, T } from "./ui";

/** Which thread the call is inside, and the way back to all of them. */
export function ThreadBar({
  focus,
  disabled,
  onLeave,
  ref,
}: {
  focus: ThreadFocus;
  disabled: boolean;
  onLeave: () => void;
  /** The thread's name: where VoiceOver goes on after entering it. */
  ref?: Ref<HostInstance>;
}) {
  const theme = useTheme();
  const { link } = focus;
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingLeft: 12,
        paddingRight: 6,
        paddingVertical: 8,
        borderBottomWidth: 1,
        borderBottomColor: theme.border,
        backgroundColor: theme.inside,
      }}
    >
      <Button
        variant="outline"
        size={40}
        style={{ paddingHorizontal: 12, gap: 6 }}
        accessibilityRole="button"
        accessibilityLabel="All threads"
        accessibilityHint="Leaves this thread. The call goes on."
        disabled={disabled}
        onPress={onLeave}
        hitSlop={4}
      >
        <IconArrowLeft size={16} color={theme.foreground} />
        <T weight="medium" size={14} maxFontSizeMultiplier={BUTTON_TEXT_SCALE}>
          All threads
        </T>
      </Button>
      <View
        ref={ref}
        accessible
        accessibilityRole="header"
        accessibilityLabel={`Inside the thread ${focus.title}${focus.project ? `, in ${focus.project}` : ""}, ${STATUS_LABEL[focus.status]}`}
        style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 8 }}
      >
        <StatusDot status={focus.status} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <T weight="medium" size={14} numberOfLines={1}>
            {focus.title}
          </T>
          <T tone="muted" size={12} numberOfLines={1}>
            {focus.project ? `${focus.project} · ` : ""}
            {STATUS_LABEL[focus.status]}
          </T>
        </View>
      </View>
      {link && (
        <Pressable
          onPress={() => void Linking.openURL(link)}
          accessibilityRole="link"
          accessibilityLabel="Open this thread in T3 Code"
          style={{ width: 40, height: 40, alignItems: "center", justifyContent: "center" }}
          hitSlop={2}
        >
          <IconArrowUpRight size={18} color={theme.muted} />
        </Pressable>
      )}
    </View>
  );
}

/** The thread's last message, and how much of the rest waits outside. */
export function ThreadMessage({ focus, waiting }: { focus: ThreadFocus; waiting: number }) {
  const theme = useTheme();
  return (
    <View style={{ gap: 8 }}>
      <T weight="medium" size={14} accessibilityRole="header" style={{ paddingHorizontal: 4 }}>
        {focus.status === "needs_input" ? "This thread asks" : "Last message from this thread"}
      </T>
      <View
        style={{
          borderWidth: 1,
          borderColor: theme.border,
          borderRadius: 14,
          backgroundColor: theme.card,
          padding: 14,
        }}
      >
        {focus.message ? (
          <Rich text={focus.message} size={15} />
        ) : (
          <T tone="muted" size={15}>
            Nothing yet.
          </T>
        )}
      </View>
      {waiting > 0 && (
        <T
          tone="muted"
          size={12}
          accessibilityLiveRegion="polite"
          style={{ textAlign: "center", paddingTop: 4 }}
        >
          {waiting === 1
            ? "1 update from another thread is waiting. You'll hear it when you leave."
            : `${waiting} updates from other threads are waiting. You'll hear them when you leave.`}
        </T>
      )}
    </View>
  );
}
