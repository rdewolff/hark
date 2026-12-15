import type { CallPhase } from "@hark/core";
import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Animated, Easing, View } from "react-native";

import { useTheme } from "../theme";

/**
 * The ring from the web app, built from native views: scale and opacity run on the native driver,
 * fed with smoothed levels 20 times a second. A turning arc means T3 Code is working.
 */
export function Orb({
  phase,
  levels,
  size = 200,
}: {
  phase: CallPhase | "idle";
  levels: () => { mic: number; voice: number };
  size?: number;
}) {
  const theme = useTheme();
  const active = phase !== "idle" && phase !== "closed";
  const scale = useRef(new Animated.Value(1)).current;
  const glow = useRef(new Animated.Value(0)).current;
  const dot = useRef(new Animated.Value(1)).current;
  const spin = useRef(new Animated.Value(0)).current;
  const [speaker, setSpeaker] = useState<"user" | "voice">("voice");
  const [reduced, setReduced] = useState(false);
  const [bar, setBar] = useState(0);

  useEffect(() => {
    void AccessibilityInfo.isReduceMotionEnabled().then(setReduced);
    const subscription = AccessibilityInfo.addEventListener("reduceMotionChanged", setReduced);
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    if (!active) {
      scale.setValue(1);
      glow.setValue(0);
      dot.setValue(1);
      return;
    }
    const timer = setInterval(() => {
      const { mic, voice } = levels();
      const level = Math.max(mic, voice);
      setSpeaker(voice >= mic ? "voice" : "user");
      if (reduced) {
        setBar(level);
        return;
      }
      Animated.parallel([
        Animated.timing(scale, { toValue: 1 + level * 0.16, duration: 50, useNativeDriver: true }),
        Animated.timing(glow, {
          toValue: Math.min(0.35, level * 0.5),
          duration: 50,
          useNativeDriver: true,
        }),
        Animated.timing(dot, { toValue: 1 + level * 0.7, duration: 50, useNativeDriver: true }),
      ]).start();
    }, 50);
    return () => clearInterval(timer);
  }, [active, reduced, levels, scale, glow, dot]);

  const working = phase === "working" || phase === "connecting";
  useEffect(() => {
    if (!working || reduced) return;
    spin.setValue(0);
    const loop = Animated.loop(
      Animated.timing(spin, {
        toValue: 1,
        duration: 1_800,
        easing: Easing.linear,
        useNativeDriver: true,
      }),
    );
    loop.start();
    return () => loop.stop();
  }, [working, reduced, spin]);

  const color = !active
    ? theme.orbIdle
    : speaker === "voice" || phase === "speaking"
      ? theme.primary
      : theme.orbUser;
  const unit = size / 200;
  const ring = 128 * unit;
  const halo = 168 * unit;
  const arc = 154 * unit;
  const center = 18 * unit;
  const rotate = spin.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] });

  return (
    <View
      style={{ alignItems: "center", gap: 10 }}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <View
        style={{
          width: size,
          height: size,
          alignItems: "center",
          justifyContent: "center",
          opacity: active ? 1 : 0.8,
        }}
      >
        <Animated.View
          style={{
            position: "absolute",
            width: halo,
            height: halo,
            borderRadius: halo / 2,
            backgroundColor: color,
            opacity: glow,
            transform: [{ scale }],
          }}
        />
        <Animated.View
          style={{
            position: "absolute",
            width: ring,
            height: ring,
            borderRadius: ring / 2,
            borderWidth: active ? 4 : 2,
            borderColor: color,
            opacity: phase === "standby" ? 0.6 : 1,
            transform: [{ scale }],
          }}
        />
        {working && !reduced && (
          <Animated.View
            style={{
              position: "absolute",
              width: arc,
              height: arc,
              borderRadius: arc / 2,
              borderWidth: 2,
              borderColor: "transparent",
              borderTopColor: theme.primary,
              transform: [{ rotate }],
            }}
          />
        )}
        <Animated.View
          style={{
            width: center,
            height: center,
            borderRadius: center / 2,
            backgroundColor: color,
            transform: [{ scale: dot }],
          }}
        />
      </View>
      {reduced && active && (
        <View
          style={{
            width: ring,
            height: 4,
            borderRadius: 2,
            backgroundColor: theme.groupedCard,
            overflow: "hidden",
          }}
        >
          <View
            style={{
              width: `${Math.round(bar * 100)}%`,
              height: 4,
              backgroundColor: theme.primary,
            }}
          />
        </View>
      )}
    </View>
  );
}
