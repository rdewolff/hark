import Svg, { Circle, Defs, LinearGradient, Rect, Stop } from "react-native-svg";

export function Logo({ size = 28 }: { size?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 64 64">
      <Defs>
        <LinearGradient id="hark" x1="0" y1="0" x2="1" y2="1">
          <Stop offset="0" stopColor="#7dd3fc" />
          <Stop offset="1" stopColor="#346bf1" />
        </LinearGradient>
      </Defs>
      <Rect width="64" height="64" rx="14" fill="#0a0a0a" />
      <Circle cx="32" cy="32" r="18.5" fill="none" stroke="url(#hark)" strokeWidth="4.8" />
      <Circle cx="32" cy="32" r="5.4" fill="#f5f5f5" />
    </Svg>
  );
}
