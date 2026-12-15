import { HarkError } from "@hark/core";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import { PermissionsAndroid, Platform } from "react-native";
import InCallManager from "react-native-incall-manager";

import { carPlayConnected } from "./carplay";

const KEEP_AWAKE_TAG = "hark-call";

type BackgroundServiceModule = typeof import("react-native-background-actions").default;

/**
 * Android only: the library creates a native event emitter when imported, which throws where its
 * native module is absent (it is not linked on iOS; see react-native.config.js).
 */
function backgroundService(): BackgroundServiceModule | null {
  if (Platform.OS !== "android") return null;
  return (require("react-native-background-actions") as { default: BackgroundServiceModule })
    .default;
}
let releaseTask: (() => void) | undefined;

/**
 * Before the microphone opens: route audio to the loudspeaker unless a headset is connected, keep
 * the screen on, and on Android start a microphone foreground service so the call survives the
 * screen locking or another app coming to the front. iOS keeps it alive through the `audio`
 * background mode and the active voice audio session.
 *
 * With CarPlay connected the call belongs in the car. InCallManager's "video" mode is iOS's video
 * chat mode, which falls back to the loudspeaker; its "audio" mode is voice chat, the mode of phone
 * and VoIP calls, which CarPlay routes to the car and which never picks the loudspeaker by itself.
 * Either way the session is active from here to `afterCall` only, as CarPlay asks.
 */
export async function beforeCall(keepAwake: boolean): Promise<void> {
  if (Platform.OS === "android") {
    const granted = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO);
    if (granted !== PermissionsAndroid.RESULTS.GRANTED) {
      throw new HarkError("microphone_denied", "Microphone access is off for Hark.");
    }
    if (Number(Platform.Version) >= 33) {
      await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS).catch(
        () => undefined,
      );
    }
  }
  // InCallManager's "video" media type defaults to the speaker and still follows wired and Bluetooth headsets.
  InCallManager.start({ media: (await carPlayConnected()) ? "audio" : "video", auto: true });
  if (keepAwake) await activateKeepAwakeAsync(KEEP_AWAKE_TAG).catch(() => undefined);
  const BackgroundService = backgroundService();
  if (BackgroundService && !BackgroundService.isRunning()) {
    await BackgroundService.start(() => new Promise<void>((resolve) => (releaseTask = resolve)), {
      taskName: "hark-call",
      taskTitle: "Hark call in progress",
      taskDesc: "Talking to T3 Code. Tap to return to the call.",
      taskIcon: { name: "ic_launcher", type: "mipmap" },
      color: "#346bf1",
      linkingURI: "hark://call",
      foregroundServiceType: ["microphone"],
    }).catch(() => undefined);
  }
}

export function afterCall(): void {
  releaseTask?.();
  releaseTask = undefined;
  void backgroundService()
    ?.stop()
    .catch(() => undefined);
  InCallManager.stop();
  void deactivateKeepAwake(KEEP_AWAKE_TAG).catch(() => undefined);
}
