import { useEffect, useId, useRef, useState } from "react";

import { type AudioChoice, audioPrefs, levelMeter, openMicrophone } from "../lib/rtc";

/**
 * Microphone and speaker pickers with a live level bar, for setup and Settings. Works in any
 * Chromium; the speaker picker hides where `setSinkId` is missing.
 */
export function AudioDevices({ onLevel }: { onLevel?: (level: number) => void }) {
  const [prefs, setPrefs] = useState(() => audioPrefs.get());
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [level, setLevel] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const micId = useId();
  const speakerId = useId();
  const onLevelRef = useRef(onLevel);
  onLevelRef.current = onLevel;
  const speakers = typeof HTMLMediaElement.prototype.setSinkId === "function";

  useEffect(() => {
    let stopped = false;
    let stream: MediaStream | undefined;
    let meter: ReturnType<typeof levelMeter> | undefined;
    let frame = 0;
    void (async () => {
      try {
        const opened = await openMicrophone(prefs.microphone);
        if (stopped) {
          for (const track of opened.stream.getTracks()) track.stop();
          return;
        }
        stream = opened.stream;
        meter = levelMeter(stream);
        setError(null);
        // Labels are only readable once the microphone is open.
        const found = await navigator.mediaDevices.enumerateDevices();
        // Closed meanwhile: the cleanup has run and would never cancel a loop started now.
        if (stopped) return;
        setDevices(found);
        const tick = () => {
          const value = meter?.read() ?? 0;
          setLevel(value);
          onLevelRef.current?.(value);
          frame = requestAnimationFrame(tick);
        };
        tick();
      } catch (failure) {
        setError(
          (failure as Error).name === "NotFoundError"
            ? "No microphone found. Connect one."
            : "The microphone could not be opened.",
        );
      }
    })();
    const onChange = () => void navigator.mediaDevices.enumerateDevices().then(setDevices);
    navigator.mediaDevices.addEventListener("devicechange", onChange);
    return () => {
      stopped = true;
      cancelAnimationFrame(frame);
      meter?.stop();
      for (const track of stream?.getTracks() ?? []) track.stop();
      navigator.mediaDevices.removeEventListener("devicechange", onChange);
    };
  }, [prefs.microphone]);

  const choose = (kind: "microphone" | "speaker", deviceId: string) => {
    const device = devices.find((candidate) => candidate.deviceId === deviceId);
    const choice: AudioChoice | null =
      deviceId && device ? { deviceId, label: device.label } : null;
    const next = { ...prefs, [kind]: choice };
    audioPrefs.set(next);
    setPrefs(next);
  };

  const inputs = devices.filter(
    (device) => device.kind === "audioinput" && device.deviceId !== "default",
  );
  const outputs = devices.filter(
    (device) => device.kind === "audiooutput" && device.deviceId !== "default",
  );
  const select =
    "mt-1.5 h-9 w-full rounded-lg border border-input bg-background px-2 text-sm dark:bg-input/32";

  return (
    <div className="flex flex-col gap-3">
      <div>
        <label htmlFor={micId} className="block text-xs font-medium text-muted-foreground">
          Microphone
        </label>
        <select
          id={micId}
          className={select}
          value={prefs.microphone?.deviceId ?? ""}
          onChange={(event) => choose("microphone", event.target.value)}
        >
          <option value="">System default</option>
          {inputs.map((device) => (
            <option key={device.deviceId} value={device.deviceId}>
              {device.label || "Microphone"}
            </option>
          ))}
        </select>
        <div
          className="mt-2 h-1.5 overflow-hidden rounded-full bg-accent"
          role="meter"
          aria-label="Microphone level"
          aria-valuemin={0}
          aria-valuemax={1}
          aria-valuenow={Math.round(level * 100) / 100}
        >
          <div
            className="h-full rounded-full bg-emerald-500 transition-[width] duration-75"
            style={{ width: `${Math.round(Math.min(1, level) * 100)}%` }}
          />
        </div>
        {error && <p className="mt-1.5 text-sm text-destructive-foreground">{error}</p>}
      </div>
      {speakers && (
        <div>
          <label htmlFor={speakerId} className="block text-xs font-medium text-muted-foreground">
            Speaker
          </label>
          <select
            id={speakerId}
            className={select}
            value={prefs.speaker?.deviceId ?? ""}
            onChange={(event) => choose("speaker", event.target.value)}
          >
            <option value="">System default</option>
            {outputs.map((device) => (
              <option key={device.deviceId} value={device.deviceId}>
                {device.label || "Speaker"}
              </option>
            ))}
          </select>
        </div>
      )}
    </div>
  );
}
