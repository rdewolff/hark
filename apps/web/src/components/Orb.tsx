import type { CallPhase } from "@hark/core";
import { useEffect, useRef, useState } from "react";

import { cn } from "../lib/cn";

const SIZE = 200;
const FRAME_MS = 1000 / 30;

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(
    () => window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
  useEffect(() => {
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return reduced;
}

function readColors() {
  const style = getComputedStyle(document.documentElement);
  const get = (name: string) => style.getPropertyValue(name).trim() || "gray";
  return { user: get("--orb-user"), voice: get("--orb-voice"), idle: get("--orb-idle") };
}

/**
 * A ring that answers to the call: it swells with the levels, sky while you speak and in the
 * primary hue while Hark speaks, with a turning arc while T3 Code works. Inside a thread it is
 * smaller and held by a second ring. Draws at 30 fps during a call and not at all otherwise.
 */
export function Orb({
  phase,
  levels,
  inside = false,
}: {
  phase: CallPhase | "idle";
  levels: () => { mic: number; voice: number };
  inside?: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const reduced = usePrefersReducedMotion();
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  /** How far the orb is into a thread, 0 to 1: it eases between the two sizes. */
  const depth = useRef(inside ? 1 : 0);
  const [bar, setBar] = useState(0);
  const active = phase !== "idle" && phase !== "closed";

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = SIZE * dpr;
    canvas.height = SIZE * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    let colors = readColors();
    const scheme = window.matchMedia("(prefers-color-scheme: dark)");
    const onScheme = () => (colors = readColors());
    scheme.addEventListener("change", onScheme);

    let raf = 0;
    let last = 0;
    let spin = 0;
    const draw = (time: number) => {
      const current = phaseRef.current;
      const live = current !== "idle" && current !== "closed";
      const { mic, voice } = live ? levels() : { mic: 0, voice: 0 };
      const c = SIZE / 2;
      const target = inside ? 1 : 0;
      depth.current = reduced ? target : depth.current + (target - depth.current) * 0.22;
      const base = SIZE * (0.32 - 0.07 * depth.current);
      const speaker = voice > mic ? "voice" : "user";
      const level = Math.max(mic, voice);
      const color = !live
        ? colors.idle
        : current === "speaking" || speaker === "voice"
          ? colors.voice
          : colors.user;
      ctx.clearRect(0, 0, SIZE, SIZE);

      // The thread around the conversation
      if (live && depth.current > 0.02) {
        ctx.globalAlpha = 0.9 * depth.current;
        ctx.strokeStyle = colors.idle;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(c, c, SIZE * 0.45, 0, Math.PI * 2);
        ctx.stroke();
      }

      // Glow
      const radius = base + level * SIZE * 0.1;
      if (live && level > 0.02) {
        const glow = ctx.createRadialGradient(c, c, base * 0.6, c, c, radius + SIZE * 0.12);
        glow.addColorStop(0, "transparent");
        glow.addColorStop(0.55, color);
        glow.addColorStop(1, "transparent");
        ctx.globalAlpha = Math.min(0.35, 0.08 + level * 0.4);
        ctx.fillStyle = glow;
        ctx.beginPath();
        ctx.arc(c, c, radius + SIZE * 0.12, 0, Math.PI * 2);
        ctx.fill();
      }

      // Ring
      ctx.globalAlpha = live ? (current === "standby" ? 0.55 : 1) : 0.8;
      ctx.strokeStyle = live ? color : colors.idle;
      ctx.lineWidth = live ? 3 + level * 6 : 2;
      ctx.beginPath();
      ctx.arc(c, c, radius, 0, Math.PI * 2);
      ctx.stroke();

      // T3 Code at work: a turning arc just outside the ring.
      if (current === "working" || current === "connecting") {
        spin = (spin + (time - last || FRAME_MS) * 0.0035) % (Math.PI * 2);
        ctx.globalAlpha = 0.9;
        ctx.strokeStyle = colors.voice;
        ctx.lineWidth = 2;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.arc(c, c, radius + 12, spin, spin + Math.PI * 0.45);
        ctx.stroke();
      }

      // Center dot, as in the icon.
      ctx.globalAlpha = live ? 1 : 0.8;
      ctx.fillStyle = live ? color : colors.idle;
      ctx.beginPath();
      ctx.arc(c, c, SIZE * 0.045 + level * SIZE * 0.03, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;
    };

    const loop = (time: number) => {
      raf = requestAnimationFrame(loop);
      if (time - last < FRAME_MS) return;
      draw(time);
      last = time;
    };

    if (active && !reduced) raf = requestAnimationFrame(loop);
    else draw(performance.now());

    // With reduced motion the ring stays still and a bar shows the level instead.
    const barTimer =
      active && reduced
        ? setInterval(() => {
            const { mic, voice } = levels();
            setBar(Math.max(mic, voice));
          }, 100)
        : undefined;

    return () => {
      cancelAnimationFrame(raf);
      if (barTimer) clearInterval(barTimer);
      scheme.removeEventListener("change", onScheme);
    };
  }, [active, reduced, levels, phase, inside]);

  return (
    <div className="flex flex-col items-center gap-3">
      <canvas
        ref={canvasRef}
        aria-hidden
        className={cn("-my-2 transition-opacity duration-300", !active && "opacity-70")}
        style={{ width: SIZE, height: SIZE }}
      />
      {reduced && active && (
        <div className="h-1 w-32 overflow-hidden rounded-full bg-accent" aria-hidden>
          <div
            className="h-full rounded-full bg-primary transition-[width] duration-100"
            style={{ width: `${Math.round(bar * 100)}%` }}
          />
        </div>
      )}
    </div>
  );
}
