import { Alert, Linking } from "react-native";

import { Button, T } from "./components/ui";

const privacyPolicyUrl =
  "https://github.com/rdewolff/hark/blob/hark-privacy/docs/privacy-policy.md";

export function PrivacyPolicyLink() {
  return (
    <Button
      variant="ghost"
      accessibilityRole="link"
      onPress={() => {
        void Linking.openURL(privacyPolicyUrl).catch(() =>
          Alert.alert("Couldn't open the privacy policy"),
        );
      }}
    >
      <T tone="primary" weight="medium">
        Privacy policy
      </T>
    </Button>
  );
}

export function askForVoiceConsent(): Promise<boolean> {
  return new Promise((resolve) => {
    Alert.alert(
      "Allow voice processing by OpenAI?",
      "When you use Hark's voice features, OpenAI receives your audio, transcripts, messages and relevant T3 Code workspace context to understand your request and respond. You can turn off voice processing in Hark Settings.",
      [
        { text: "Not now", style: "cancel", onPress: () => resolve(false) },
        { text: "Allow", onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
}
