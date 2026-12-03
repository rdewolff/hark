import { relativeTime, STATUS_LABEL, type ThreadCard } from "@hark/core";
import { IconArrowUpRight } from "@tabler/icons-react-native";
import { useEffect, useState } from "react";
import { Linking, Pressable, View } from "react-native";

import { statusColor, useTheme } from "../theme";
import { T } from "./ui";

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

export function Threads({ threads }: { threads: ThreadCard[] }) {
  const theme = useTheme();
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  return (
    <View style={{ gap: 8 }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", paddingHorizontal: 4 }}>
        <T weight="medium" size={14} accessibilityRole="header">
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
            <Pressable
              key={thread.threadId}
              disabled={!thread.link}
              onPress={() => thread.link && void Linking.openURL(thread.link)}
              accessibilityRole={thread.link ? "link" : "text"}
              accessibilityLabel={`${thread.title}, ${STATUS_LABEL[thread.status]}${thread.project ? `, in ${thread.project}` : ""}`}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 12,
                paddingHorizontal: 14,
                paddingVertical: 11,
                borderTopWidth: index === 0 ? 0 : 1,
                borderTopColor: theme.border,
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
                  {relativeTime(thread.updatedAt, now)}
                </T>
              </View>
              <T
                weight="medium"
                size={12}
                style={{ color: statusColor(thread.status, theme.dark) }}
              >
                {STATUS_LABEL[thread.status]}
              </T>
              {thread.link && <IconArrowUpRight size={14} color={theme.muted} />}
            </Pressable>
          ))}
        </View>
      )}
    </View>
  );
}
