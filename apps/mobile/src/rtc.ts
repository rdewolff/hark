import type { MediaStreamLike, PeerLike, Rtc } from "@hark/core";
import { mediaDevices, RTCPeerConnection } from "react-native-webrtc";

/**
 * react-native-webrtc as Hark's platform layer. Remote audio plays on its own; levels come from
 * WebRTC stats. Echo cancellation and noise suppression are on by default in the native stack.
 */
export const nativeRtc: Rtc = {
  createPeer: () => new RTCPeerConnection({}) as unknown as PeerLike,
  getUserMedia: async () =>
    (await mediaDevices.getUserMedia({ audio: true, video: false })) as unknown as MediaStreamLike,
};
