import type { MediaStreamLike, PeerLike, Rtc } from "@hark/core";

let audioContext: AudioContext | undefined;

function context(): AudioContext {
  audioContext ??= new AudioContext();
  if (audioContext.state === "suspended") void audioContext.resume();
  return audioContext;
}

export interface AudioChoice {
  deviceId: string;
  label: string;
}

/** The microphone and speaker chosen in setup or Settings; `null` is the system default. */
export interface AudioPrefs {
  microphone: AudioChoice | null;
  speaker: AudioChoice | null;
}

const AUDIO_KEY = "hark.audio";

export const audioPrefs = {
  get(): AudioPrefs {
    try {
      const parsed = JSON.parse(localStorage.getItem(AUDIO_KEY) ?? "null") as Partial<AudioPrefs>;
      return { microphone: parsed?.microphone ?? null, speaker: parsed?.speaker ?? null };
    } catch {
      return { microphone: null, speaker: null };
    }
  },
  set(next: AudioPrefs): void {
    try {
      localStorage.setItem(AUDIO_KEY, JSON.stringify(next));
    } catch {
      // private mode: the choice lasts for this page
    }
  },
};

const CONSTRAINTS = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };

/** Opens the chosen microphone, or the default one when it is gone (`fellBack`). */
export async function openMicrophone(
  choice: AudioChoice | null,
): Promise<{ stream: MediaStream; fellBack: boolean }> {
  if (choice) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { ...CONSTRAINTS, deviceId: { exact: choice.deviceId } },
      });
      return { stream, fellBack: false };
    } catch (error) {
      const name = (error as { name?: string }).name;
      if (name !== "OverconstrainedError" && name !== "NotFoundError") throw error;
    }
  }
  const stream = await navigator.mediaDevices.getUserMedia({ audio: CONSTRAINTS });
  return { stream, fellBack: choice !== null };
}

export interface BrowserRtcOptions {
  prefs: () => AudioPrefs;
  /** The chosen device is missing: the default one is used instead. */
  onFallback?: (kind: "microphone" | "speaker") => void;
}

/** WebRTC in the browser: echo-cancelled microphone, an audio element for the voice, Web Audio levels. */
export function createBrowserRtc(options: BrowserRtcOptions): Rtc {
  return {
    createPeer: () => new RTCPeerConnection() as unknown as PeerLike,
    async getUserMedia() {
      const { stream, fellBack } = await openMicrophone(options.prefs().microphone);
      if (fellBack) options.onFallback?.("microphone");
      return stream as unknown as MediaStreamLike;
    },
    playRemote(stream) {
      const audio = new Audio();
      audio.autoplay = true;
      audio.srcObject = stream as unknown as MediaStream;
      const speaker = options.prefs().speaker;
      if (speaker && typeof audio.setSinkId === "function")
        void audio.setSinkId(speaker.deviceId).catch(() => {
          options.onFallback?.("speaker");
          void audio.setSinkId("").catch(() => {});
        });
      void audio.play().catch(() => {
        // Autoplay is allowed after the tap that started the call; nothing else to do here.
      });
      return () => {
        audio.pause();
        audio.srcObject = null;
      };
    },
    meter(stream) {
      return levelMeter(stream as unknown as MediaStream);
    },
  };
}

/** RMS level, 0–1, that moves visibly for normal speech. */
export function levelMeter(stream: MediaStream): { read(): number; stop(): void } {
  try {
    const ctx = context();
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    return {
      read() {
        analyser.getFloatTimeDomainData(samples);
        let sum = 0;
        for (const sample of samples) sum += sample * sample;
        return Math.min(1, Math.sqrt(sum / samples.length) * 4);
      },
      stop() {
        source.disconnect();
      },
    };
  } catch {
    return { read: () => 0, stop: () => {} };
  }
}

export const browserRtc: Rtc = createBrowserRtc({ prefs: () => audioPrefs.get() });

export const webrtcSupported = () =>
  typeof RTCPeerConnection !== "undefined" &&
  typeof navigator.mediaDevices?.getUserMedia === "function";
