import { type HarkApi, PHASE_LABEL, toolLabel } from "@hark/core";
import { useCall, useGateway } from "@hark/core/react";
import { IconPhone, IconSettings } from "@tabler/icons-react-native";
import * as Haptics from "expo-haptics";
import { useEffect, useRef, useState } from "react";
import {
  AccessibilityInfo,
  Alert,
  AppState,
  type HostInstance,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  type ScrollViewInstance,
  useWindowDimensions,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { airPodsMute } from "./airPods";
import { afterCall, beforeCall } from "./callService";
import { useCarPlay } from "./carplay";
import { CallBar } from "./components/CallBar";
import { Logo } from "./components/Logo";
import { Notices, Rich } from "./components/Notices";
import { Orb } from "./components/Orb";
import { ThreadBar, ThreadMessage } from "./components/ThreadFocus";
import { Threads } from "./components/Threads";
import { Button, T } from "./components/ui";
import { nativeRtc } from "./rtc";
import { SettingsScreen } from "./SettingsScreen";
import { useStartRequest } from "./startRequests";
import type { MobilePrefs } from "./storage";
import { useTheme } from "./theme";
import { askForVoiceConsent } from "./voicePrivacy";

const rtcWithAirPods = { ...nativeRtc, inputMute: airPodsMute };

export function HomeScreen({
  api,
  pairedAddress,
  prefs,
  voiceConsent,
  onSaveVoiceConsent,
  onSavePrefs,
  onUnpair,
}: {
  api: HarkApi;
  pairedAddress: string;
  prefs: MobilePrefs;
  voiceConsent: boolean;
  onSaveVoiceConsent: (allowed: boolean) => Promise<void>;
  onSavePrefs: (prefs: MobilePrefs) => Promise<void>;
  onUnpair: () => void;
}) {
  const theme = useTheme();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const { width, height } = useWindowDimensions();
  const landscape = Platform.OS === "ios" && width >= 640 && width > height;
  const gateway = useGateway(api, { onUnauthorized: onUnpair });
  const call = useCall(gateway, prefs.airPodsMute ? rtcWithAirPods : nativeRtc, {
    beforeStart: async () => {
      if (!voiceConsent) {
        if (AppState.currentState !== "active" || !(await askForVoiceConsent())) {
          throw new Error("Allow voice processing in Hark to start a call.");
        }
        await onSaveVoiceConsent(true);
      }
      await beforeCall(prefs.keepAwake);
    },
    afterEnd: afterCall,
  });
  // A tap on the widget or the quick action starts the call, as the Call button below does.
  useStartRequest({ paired: true, phase: call.phase }, () => {
    if (!settingsOpen) return void call.start();
    Alert.alert("Close Settings and call?", "Unsaved edits will be discarded.", [
      { text: "Stay in Settings", style: "cancel" },
      {
        text: "Start call",
        onPress: () => {
          setSettingsOpen(false);
          void call.start();
        },
      },
    ]);
  });
  // The CarPlay screen shows this call, and opening Hark there starts one.
  useCarPlay(gateway, call);
  const { focus } = call;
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

  // Entering or leaving with a button takes the button off the screen: VoiceOver goes on from what
  // took its place, not from the top.
  const place = useRef<HostInstance>(null);
  const pressed = useRef(false);
  const insideId = focus?.threadId;
  useEffect(() => {
    if (pressed.current && place.current)
      AccessibilityInfo.sendAccessibilityEvent(place.current, "focus");
    pressed.current = false;
  }, [insideId]);

  // Notices are at the top: an error that answers a tap further down must be seen.
  const scroll = useRef<ScrollViewInstance>(null);
  const lastError = gateway.notices.filter((notice) => notice.level === "error").at(-1)?.id;
  useEffect(() => {
    if (lastError !== undefined) scroll.current?.scrollTo({ y: 0 });
  }, [lastError]);

  const phaseText =
    call.phase === "idle"
      ? null
      : call.phase === "working" && gateway.toolActivity
        ? toolLabel(gateway.toolActivity)
        : PHASE_LABEL[call.phase];
  const listening = call.phase === "listening" || call.phase === "standby";
  /** Whom the call is with, once there is a choice. */
  const scope =
    !listening || gateway.focus === undefined
      ? ""
      : focus
        ? " · this thread only"
        : " · all threads";

  /** On its side, a phone has little room for the voice column once the thread bar shows. */
  const tight = landscape && height < 500 && focus !== null;

  const notices = <Notices notices={gateway.notices} onDismiss={gateway.dismiss} />;
  const voice = (
    <View style={{ alignItems: "center", gap: landscape ? 8 : 12 }}>
      <Orb
        phase={call.phase}
        levels={call.levels}
        size={tight ? 92 : landscape ? 128 : 200}
        inside={focus !== null}
      />
      {phaseText && (
        <T
          tone="muted"
          size={14}
          accessibilityLiveRegion="polite"
          style={{ textAlign: "center" }}
        >
          {phaseText}
          {scope}
          {call.muted ? " · Muted" : ""}
        </T>
      )}
      {call.inCall ? (
        prefs.showCaptions && (
          <View style={{ minHeight: landscape ? undefined : 64, gap: 6, width: "100%" }}>
            {(tight ? call.captions.slice(-1) : call.captions).map((caption, index) => (
              <T
                key={index}
                size={16}
                tone={caption.role === "user" ? "muted" : "foreground"}
                numberOfLines={tight ? 2 : 3}
                style={{ textAlign: "center" }}
              >
                {caption.text}
              </T>
            ))}
          </View>
        )
      ) : (
        <View style={{ alignItems: "center", gap: 12 }}>
          <Button
            round
            size={landscape ? 50 : 56}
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
            Ask what's running, start work in a project, or answer a thread's question. You'll hear
            when threads finish.
          </T>
        </View>
      )}
    </View>
  );
  const activity = (
    <>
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

      {focus ? (
        <ThreadMessage focus={focus} waiting={gateway.inbox.length} />
      ) : (
        <Threads
          ref={place}
          threads={gateway.threads}
          onEnter={
            call.canEnter
              ? (threadId) => {
                  pressed.current = true;
                  void Haptics.selectionAsync();
                  void call.enterThread(threadId);
                }
              : undefined
          }
          entering={call.movingTo}
          ending={call.ending}
        />
      )}

      {gateway.snapshot && (
        <T tone="muted" size={12} style={{ paddingHorizontal: 4 }}>
          {gateway.snapshot.minutesToday} min of voice today
        </T>
      )}
    </>
  );

  return (
    <SafeAreaView
      style={{ flex: 1, backgroundColor: theme.screen }}
      edges={["top", "left", "right", "bottom"]}
    >
      <View
        style={{
          height: landscape ? 44 : 52,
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
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4, maxWidth: "70%" }}>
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
              flexShrink: 1,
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
          <Button
            variant="ghost"
            round
            accessibilityRole="button"
            accessibilityLabel="Settings"
            onPress={() => setSettingsOpen(true)}
          >
            <IconSettings size={21} color={theme.foreground} />
          </Button>
        </View>
      </View>

      {focus && (
        <ThreadBar
          ref={place}
          focus={focus}
          disabled={call.movingTo !== undefined || call.ending}
          onLeave={() => {
            pressed.current = true;
            void Haptics.selectionAsync();
            void call.leaveThread();
          }}
        />
      )}

      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
      >
        {landscape ? (
          <View style={{ flex: 1, flexDirection: "row" }}>
            <ScrollView
              ref={scroll}
              style={{ flex: 1, borderRightWidth: 1, borderRightColor: theme.border }}
              contentContainerStyle={{ padding: 16, gap: 16 }}
              keyboardShouldPersistTaps="handled"
            >
              {notices}
              {activity}
            </ScrollView>
            <ScrollView
              style={{ flex: 1 }}
              contentContainerStyle={{ flexGrow: 1, justifyContent: "center", padding: 16 }}
              keyboardShouldPersistTaps="handled"
            >
              {voice}
            </ScrollView>
          </View>
        ) : (
          <ScrollView
            ref={scroll}
            contentContainerStyle={{ padding: 16, gap: 20, paddingBottom: 32 }}
            keyboardShouldPersistTaps="handled"
          >
            {notices}
            {voice}
            {activity}
          </ScrollView>
        )}
        {call.inCall && (
          <View style={landscape ? { width: "50%", alignSelf: "flex-end" } : undefined}>
            <CallBar
              muted={call.muted}
              ending={call.ending}
              inside={focus !== null}
              onMute={call.toggleMute}
              onHangUp={() => void call.hangUp()}
              onSend={(text) => void call.sendText(text)}
            />
          </View>
        )}
      </KeyboardAvoidingView>
      {settingsOpen && (
        <SettingsScreen
          api={api}
          pairedAddress={pairedAddress}
          prefs={prefs}
          voiceConsent={voiceConsent}
          onSaveVoiceConsent={onSaveVoiceConsent}
          inCall={call.inCall}
          onSave={onSavePrefs}
          onClose={() => setSettingsOpen(false)}
          onUnpair={onUnpair}
        />
      )}
    </SafeAreaView>
  );
}
