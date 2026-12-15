import type { Rtc } from "@hark/core";
import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";

interface MuteTrigger {
  inputMuted(): boolean;
  setInputMuted(muted: boolean): boolean;
  addListener(event: "onInputMute", listener: () => void): { remove(): void };
}

const trigger =
  Platform.OS === "ios" && Number.parseInt(Platform.Version, 10) >= 17
    ? requireOptionalNativeModule<MuteTrigger>("HarkTrigger")
    : null;

export const airPodsMute: Rtc["inputMute"] =
  trigger?.inputMuted && trigger.setInputMuted
    ? {
        observe(changed) {
          // Notifications can arrive after another press or a local change. Read the current
          // value, never toggle or echo the notification back to iOS.
          const refresh = () => changed(trigger.inputMuted());
          const subscription = trigger.addListener("onInputMute", refresh);
          refresh();
          return () => {
            subscription.remove();
            // AVAudioApplication retains this app-wide state across recording sessions.
            trigger.setInputMuted(false);
          };
        },
        set: (muted) => trigger.setInputMuted(muted),
      }
    : undefined;
