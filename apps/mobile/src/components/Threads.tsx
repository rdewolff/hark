import { relativeTime, STATUS_LABEL, type ThreadCard } from "@hark/core";
import { IconArrowRight, IconArrowUpRight } from "@tabler/icons-react-native";
import { type Ref, useEffect, useState } from "react";
import { type HostInstance, Linking, Pressable, View } from "react-native";

import { statusColor, useTheme } from "../theme";
import { Button, BUTTON_TEXT_SCALE, T } from "./ui";

export function StatusDot({ status }: { status: ThreadCard["status"] }) {
  const theme = useTheme();
  return (
    <View
      style={{
        width: 8,
        height: 8,
        borderRadius: 4,
        backgroundColor: statusColor(status, theme.dark),
      }}
    />
  );
}

export function Threads({
  threads,
  onEnter,
  entering,
  ending = false,
  ref,
}: {
  threads: ThreadCard[];
  /** Takes the call into a thread; without it (no call, or an older gateway) rows only link. */
  onEnter?: ((threadId: string) => void) | undefined;
  /** The thread being entered. */
  entering?: string | null | undefined;
  /** The call is being hung up. */
  ending?: boolean;
  /** The heading: where VoiceOver goes on after leaving a thread. */
  ref?: Ref<HostInstance>;
}) {
  const theme = useTheme();
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  return (
    <View style={{ gap: 8 }}>
      <View
        ref={ref}
        accessible
        accessibilityRole="header"
        accessibilityLabel="Threads"
        accessibilityValue={threads.length > 0 ? { text: String(threads.length) } : undefined}
        style={{ flexDirection: "row", justifyContent: "space-between", paddingHorizontal: 4 }}
      >
        <T weight="medium" size={14}>
          Threads
        </T>
        {threads.length > 0 && (
          <T tone="muted" size={12}>
            {threads.length}
          </T>
        )}
      </View>
      {threads.length === 0 ? (
        <View
          style={{
            borderWidth: 1,
            borderStyle: "dashed",
            borderColor: theme.border,
            borderRadius: 14,
            padding: 20,
          }}
        >
          <T tone="muted" size={14} style={{ textAlign: "center" }}>
            Threads you start or message by voice show up here, and you hear when they finish.
          </T>
        </View>
      ) : (
        <View
          style={{
            borderWidth: 1,
            borderColor: theme.border,
            borderRadius: 14,
            backgroundColor: theme.card,
            overflow: "hidden",
          }}
        >
          {threads.map((thread, index) => (
            // The button is next to the link, not in it: VoiceOver reads a link as one element.
            <View
              key={thread.threadId}
              style={{
                flexDirection: "row",
                alignItems: "center",
                borderTopWidth: index === 0 ? 0 : 1,
                borderTopColor: theme.border,
              }}
            >
              <Pressable
                disabled={!thread.link}
                onPress={() => thread.link && void Linking.openURL(thread.link)}
                accessibilityRole={thread.link ? "link" : "text"}
                accessibilityLabel={`${thread.title}, ${STATUS_LABEL[thread.status]}${thread.project ? `, in ${thread.project}` : ""}`}
                style={({ pressed }) => ({
                  flex: 1,
                  minWidth: 0,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 12,
                  paddingHorizontal: 14,
                  paddingVertical: 11,
                  backgroundColor: pressed ? theme.groupedCard : "transparent",
                })}
              >
                <StatusDot status={thread.status} />
                <View style={{ flex: 1, minWidth: 0 }}>
                  <T weight="medium" size={15} numberOfLines={1}>
                    {thread.title}
                  </T>
                  <T tone="muted" size={12} numberOfLines={1}>
                    {thread.project ? `${thread.project} · ` : ""}
                    {/* Next to the button there is room for one or the other. */}
                    {onEnter ? STATUS_LABEL[thread.status] : relativeTime(thread.updatedAt, now)}
                  </T>
                </View>
                {!onEnter && (
                  <T
                    weight="medium"
                    size={12}
                    style={{ color: statusColor(thread.status, theme.dark) }}
                  >
                    {STATUS_LABEL[thread.status]}
                  </T>
                )}
                {thread.link && <IconArrowUpRight size={14} color={theme.muted} />}
              </Pressable>
              {onEnter && (
                <Button
                  variant="outline"
                  size={38}
                  style={{ paddingHorizontal: 12, gap: 4, marginRight: 10 }}
                  hitSlop={6}
                  accessibilityRole="button"
                  accessibilityLabel={`${entering === thread.threadId ? "Entering" : "Enter"} ${thread.title}`}
                  accessibilityHint="The call goes on with this thread only."
                  disabled={entering !== undefined || ending}
                  onPress={() => onEnter(thread.threadId)}
                >
                  <T weight="medium" size={14} maxFontSizeMultiplier={BUTTON_TEXT_SCALE}>
                    {entering === thread.threadId ? "Entering…" : "Enter"}
                  </T>
                  <IconArrowRight size={14} color={theme.foreground} />
                </Button>
              )}
            </View>
          ))}
        </View>
      )}
    </View>
  );
}
