import type { CallPhase } from "@hark/core";
import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Animated, Easing, View } from "react-native";

import { useTheme } from "../theme";

/**
 * The ring from the web app, built from native views: scale and opacity run on the native driver,
 * fed with smoothed levels 20 times a second. A turning arc means T3 Code is working. Inside a
 * thread it is smaller and held by a second ring.
 */
export function Orb({
  phase,
  levels,
  size = 200,
  inside = false,
}: {
  phase: CallPhase | "idle";
  levels: () => { mic: number; voice: number };
  size?: number;
  inside?: boolean;
}) {
  const theme = useTheme();
  const active = phase !== "idle" && phase !== "closed";
  const scale = useRef(new Animated.Value(1)).current;
  const glow = useRef(new Animated.Value(0)).current;
  const dot = useRef(new Animated.Value(1)).current;
  const spin = useRef(new Animated.Value(0)).current;
  /** How far the orb is into a thread, 0 to 1. */
  const depth = useRef(new Animated.Value(inside ? 1 : 0)).current;
  const shrink = useRef(depth.interpolate({ inputRange: [0, 1], outputRange: [1, 0.78] })).current;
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

  useEffect(() => {
    const toValue = inside ? 1 : 0;
    if (reduced) depth.setValue(toValue);
    else
      Animated.timing(depth, {
        toValue,
        duration: 260,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }).start();
  }, [inside, reduced, depth]);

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
  const outer = 180 * unit;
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
            width: outer,
            height: outer,
            borderRadius: outer / 2,
            borderWidth: 1.5,
            borderColor: theme.orbIdle,
            opacity: depth,
          }}
        />
        <Animated.View
          style={{
            position: "absolute",
            width: halo,
            height: halo,
            borderRadius: halo / 2,
            backgroundColor: color,
            opacity: glow,
            transform: [{ scale }, { scale: shrink }],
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
            transform: [{ scale }, { scale: shrink }],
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
              transform: [{ rotate }, { scale: shrink }],
            }}
          />
        )}
        <Animated.View
          style={{
            width: center,
            height: center,
            borderRadius: center / 2,
            backgroundColor: color,
            transform: [{ scale: dot }, { scale: shrink }],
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
