import type { MediaStreamLike, PeerLike, Rtc } from "@hark/core";

let audioContext: AudioContext | undefined;

function context(): AudioContext {
  audioContext ??= new AudioContext();
  if (audioContext.state === "suspended") void audioContext.resume();
  return audioContext;
}

/** WebRTC in the browser: echo-cancelled microphone, an audio element for the voice, Web Audio levels. */
export const browserRtc: Rtc = {
  createPeer: () => new RTCPeerConnection() as unknown as PeerLike,
  getUserMedia: async () =>
    (await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    })) as unknown as MediaStreamLike,
  playRemote(stream) {
    const audio = new Audio();
    audio.autoplay = true;
    audio.srcObject = stream as unknown as MediaStream;
    void audio.play().catch(() => {
      // Autoplay is allowed after the tap that started the call; nothing else to do here.
    });
    return () => {
      audio.pause();
      audio.srcObject = null;
    };
  },
  meter(stream) {
    try {
      const ctx = context();
      const source = ctx.createMediaStreamSource(stream as unknown as MediaStream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      source.connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      return {
        read() {
          analyser.getFloatTimeDomainData(samples);
          let sum = 0;
          for (const sample of samples) sum += sample * sample;
          // RMS to a 0–1 level that moves visibly for normal speech.
          return Math.min(1, Math.sqrt(sum / samples.length) * 4);
        },
        stop() {
          source.disconnect();
        },
      };
    } catch {
      return { read: () => 0, stop: () => {} };
    }
  },
};

export const webrtcSupported = () =>
  typeof RTCPeerConnection !== "undefined" &&
  typeof navigator.mediaDevices?.getUserMedia === "function";
