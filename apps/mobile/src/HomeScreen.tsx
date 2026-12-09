import { type HarkApi, PHASE_LABEL, toolLabel } from "@hark/core";
import { useCall, useGateway } from "@hark/core/react";
import { IconPhone } from "@tabler/icons-react-native";
import * as Haptics from "expo-haptics";
import { useEffect } from "react";
import {
  AppState,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { afterCall, beforeCall } from "./callService";
import { useCarPlay } from "./carplay";
import { CallBar } from "./components/CallBar";
import { Logo } from "./components/Logo";
import { Notices, Rich } from "./components/Notices";
import { Orb } from "./components/Orb";
import { Threads } from "./components/Threads";
import { Button, T } from "./components/ui";
import { nativeRtc } from "./rtc";
import { useStartRequest } from "./startRequests";
import { useTheme } from "./theme";

const HOOKS = { beforeStart: beforeCall, afterEnd: afterCall };

export function HomeScreen({ api, onUnpair }: { api: HarkApi; onUnpair: () => void }) {
  const theme = useTheme();
  const gateway = useGateway(api, { onUnauthorized: onUnpair });
  const call = useCall(gateway, nativeRtc, HOOKS);
  // A tap on the widget or the quick action starts the call, as the Call button below does.
  useStartRequest({ paired: true, phase: call.phase }, () => void call.start());
  // The CarPlay screen shows this call, and opening Hark there starts one.
  useCarPlay(gateway, call);
  const connected = gateway.connection === "connected";
  const signedIn = gateway.snapshot?.environment.signedIn ?? false;
  const host = gateway.snapshot?.environment.origin
    ? new URL(gateway.snapshot.environment.origin).host
    : "T3 Code";

  // Refresh when the app comes back to the front: thread states may have moved on.
  const { refresh } = gateway;
  useEffect(() => {
    const subscription = AppState.addEventListener(
      "change",
      (state) => state === "active" && void refresh(),
    );
    return () => subscription.remove();
  }, [refresh]);

  const phaseText =
    call.phase === "idle"
      ? null
      : call.phase === "working" && gateway.toolActivity
        ? toolLabel(gateway.toolActivity)
        : PHASE_LABEL[call.phase];

  return (
    <SafeAreaView
      style={{ flex: 1, backgroundColor: theme.screen }}
      edges={["top", "left", "right", "bottom"]}
    >
      <View
        style={{
          height: 52,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: 16,
          borderBottomWidth: 1,
          borderBottomColor: theme.border,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Logo size={24} />
          <T weight="semibold">Hark</T>
        </View>
        <View
          accessibilityLabel={
            connected
              ? signedIn
                ? `Connected to T3 Code at ${host}`
                : "Not signed in to T3 Code"
              : "Reconnecting to the gateway"
          }
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            borderWidth: 1,
            borderColor: theme.border,
            borderRadius: 999,
            paddingHorizontal: 10,
            paddingVertical: 4,
            maxWidth: "60%",
          }}
        >
          <View
            style={{
              width: 6,
              height: 6,
              borderRadius: 3,
              backgroundColor:
                connected && signedIn ? "#10b981" : connected ? "#f59e0b" : theme.muted,
            }}
          />
          <T tone="muted" size={12} numberOfLines={1}>
            {connected ? host : "Reconnecting…"}
          </T>
        </View>
      </View>

      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
      >
        <ScrollView contentContainerStyle={{ padding: 16, gap: 20, paddingBottom: 32 }}>
          <Notices notices={gateway.notices} onDismiss={gateway.dismiss} />

          <View style={{ alignItems: "center", gap: 12 }}>
            <Orb phase={call.phase} levels={call.levels} />
            {phaseText && (
              <T tone="muted" size={14} accessibilityLiveRegion="polite">
                {phaseText}
                {call.muted ? " · Muted" : ""}
              </T>
            )}
            {call.inCall ? (
              <View style={{ minHeight: 64, gap: 6, width: "100%" }}>
                {call.captions.map((caption, index) => (
                  <T
                    key={index}
                    size={16}
                    tone={caption.role === "user" ? "muted" : "foreground"}
                    numberOfLines={3}
                    style={{ textAlign: "center" }}
                  >
                    {caption.text}
                  </T>
                ))}
              </View>
            ) : (
              <View style={{ alignItems: "center", gap: 12 }}>
                <Button
                  round
                  size={56}
                  style={{ paddingHorizontal: 28, borderRadius: 28 }}
                  disabled={call.phase !== "idle"}
                  onPress={() => {
                    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
                    void call.start();
                  }}
                  accessibilityLabel="Start a voice call"
                >
                  <IconPhone size={22} color="#fff" />
                  <T weight="medium" size={17} style={{ color: "#fff" }}>
                    Call
                  </T>
                </Button>
                <T tone="muted" size={14} style={{ textAlign: "center", maxWidth: 320 }}>
                  Ask what's running, start work in a project, or answer a thread's question. You'll
                  hear when threads finish.
                </T>
              </View>
            )}
          </View>

          {!call.inCall && gateway.inbox.length > 0 && (
            <View
              style={{
                borderWidth: 1,
                borderColor: theme.border,
                borderRadius: 14,
                backgroundColor: theme.card,
                padding: 14,
                gap: 8,
              }}
            >
              <View>
                <T weight="medium" size={14} accessibilityRole="header">
                  While you were away
                </T>
                <T tone="muted" size={12}>
                  Hark tells you about these at the start of your next call.
                </T>
              </View>
              {gateway.inbox.map((item) => (
                <Rich key={item.at + item.text} text={item.text} />
              ))}
            </View>
          )}

          <Threads threads={gateway.threads} />

          <View
            style={{ flexDirection: "row", justifyContent: "space-between", paddingHorizontal: 4 }}
          >
            <T tone="muted" size={12}>
              {gateway.snapshot ? `${gateway.snapshot.minutesToday} min of voice today` : ""}
            </T>
            <Pressable onPress={onUnpair} hitSlop={8} accessibilityRole="button">
              <T tone="muted" size={12} style={{ textDecorationLine: "underline" }}>
                Unpair
              </T>
            </Pressable>
          </View>
        </ScrollView>
        {call.inCall && (
          <CallBar
            muted={call.muted}
            ending={call.ending}
            onMute={call.toggleMute}
            onHangUp={() => void call.hangUp()}
            onSend={(text) => void call.sendText(text)}
          />
        )}
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}
