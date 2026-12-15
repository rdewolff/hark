import type { HarkApi } from "@hark/core";
import { IconChevronRight } from "@tabler/icons-react-native";
import { BasePromptEditor } from "./BasePromptEditor";
import { useRef, useState } from "react";
import { Alert, Linking, Modal, ScrollView, Switch, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";

import { airPodsMute } from "./airPods";
import { Button, T } from "./components/ui";
import type { MobilePrefs } from "./storage";
import { useTheme } from "./theme";
import { askForVoiceConsent, PrivacyPolicyLink } from "./voicePrivacy";

export function SettingsScreen({
  api,
  pairedAddress,
  prefs,
  voiceConsent,
  onSaveVoiceConsent,
  inCall,
  onSave,
  onClose,
  onUnpair,
}: {
  api: HarkApi;
  pairedAddress: string;
  prefs: MobilePrefs;
  voiceConsent: boolean;
  onSaveVoiceConsent: (allowed: boolean) => Promise<void>;
  inCall: boolean;
  onSave: (prefs: MobilePrefs) => Promise<void>;
  onClose: () => void;
  onUnpair: () => void;
}) {
  const theme = useTheme();
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const change = async (patch: Partial<MobilePrefs>) => {
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    setError(null);
    try {
      await onSave({ ...prefs, ...patch });
    } catch {
      setError("Couldn't save your settings. Try again.");
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };
  const confirmUnpair = () => {
    if (inCall) return;
    Alert.alert(
      "Unpair this device?",
      "You’ll need a new pairing code to use Hark on this device.",
      [
        { text: "Cancel", style: "cancel" },
        { text: "Unpair", style: "destructive", onPress: onUnpair },
      ],
    );
  };
  const changeVoiceConsent = async () => {
    if (saving.current || inCall) return;
    saving.current = true;
    setBusy(true);
    setError(null);
    try {
      if (voiceConsent || (await askForVoiceConsent())) await onSaveVoiceConsent(!voiceConsent);
    } catch {
      setError("Couldn't save voice privacy settings. Try again.");
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };
  const group = {
    borderWidth: 1,
    borderColor: theme.border,
    borderRadius: 14,
    backgroundColor: theme.card,
  };

  return (
    <Modal
      visible
      onRequestClose={editing ? undefined : onClose}
      presentationStyle="fullScreen"
      supportedOrientations={[
        "portrait",
        "portrait-upside-down",
        "landscape-left",
        "landscape-right",
      ]}
    >
      <SafeAreaProvider>
        {editing ? (
          <BasePromptEditor
            api={api}
            close={() => setEditing(false)}
            saved={() => {
              setEditing(false);
              setSaved(true);
            }}
          />
        ) : (
          <SafeAreaView accessibilityViewIsModal style={{ flex: 1, backgroundColor: theme.screen }}>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingHorizontal: 16,
                borderBottomWidth: 1,
                borderBottomColor: theme.border,
              }}
            >
              <T weight="semibold" size={20} accessibilityRole="header">
                Settings
              </T>
              <Button
                variant="ghost"
                accessibilityRole="button"
                accessibilityLabel="Done"
                onPress={onClose}
              >
                <T weight="semibold" tone="primary">
                  Done
                </T>
              </Button>
            </View>
            <ScrollView
              contentContainerStyle={{
                width: "100%",
                maxWidth: 550,
                alignSelf: "center",
                padding: 16,
                paddingBottom: 28,
                gap: 24,
              }}
            >
              <View style={{ gap: 8 }}>
                <T weight="semibold" accessibilityRole="header">
                  Calls
                </T>
                <View style={group}>
                  <SettingSwitch
                    title="Show live captions"
                    detail="Show the conversation on this screen during calls."
                    value={prefs.showCaptions}
                    disabled={busy}
                    onChange={(showCaptions) => void change({ showCaptions })}
                  />
                  <View
                    style={{ height: 1, backgroundColor: theme.border, marginHorizontal: 14 }}
                  />
                  <SettingSwitch
                    title="Keep screen awake"
                    detail="Keep this screen on during your next calls."
                    value={prefs.keepAwake}
                    disabled={busy}
                    onChange={(keepAwake) => void change({ keepAwake })}
                  />
                  {airPodsMute && (
                    <>
                      <View
                        style={{ height: 1, backgroundColor: theme.border, marginHorizontal: 14 }}
                      />
                      <SettingSwitch
                        title="Mute with AirPods"
                        detail="Press the stem on compatible AirPods or AirPods Pro to mute or unmute. Choose one or two presses in iPhone Settings → AirPods. To end a call, say “Hang up” with the mic on or tap Hang up in Hark."
                        value={prefs.airPodsMute}
                        disabled={busy || inCall}
                        onChange={(airPodsMute) => void change({ airPodsMute })}
                      />
                    </>
                  )}
                </View>
              </View>
              <View style={{ gap: 8 }}>
                <T weight="semibold" accessibilityRole="header">
                  Assistant
                </T>
                <Button
                  variant="outline"
                  accessibilityRole="button"
                  accessibilityLabel="Base prompt"
                  size={72}
                  style={{ ...group, paddingHorizontal: 14, gap: 8 }}
                  onPress={() => {
                    setSaved(false);
                    setEditing(true);
                  }}
                >
                  <View style={{ flex: 1 }}>
                    <T weight="medium">Base prompt</T>
                    <T tone="muted" size={13}>
                      How Hark replies on all your devices
                    </T>
                  </View>
                  <IconChevronRight size={18} color={theme.muted} />
                </Button>
                {saved && (
                  <T accessibilityLiveRegion="polite" tone="primary" size={13}>
                    Saved for new calls and voice messages.
                  </T>
                )}
              </View>
              <View style={{ gap: 8 }}>
                <T weight="semibold" accessibilityRole="header">
                  This device
                </T>
                <View style={[group, { padding: 14, gap: 12 }]}>
                  <View>
                    <T weight="medium">Paired gateway</T>
                    <T tone="muted" size={13} selectable>
                      {pairedAddress}
                    </T>
                  </View>
                  <Button
                    variant="outline"
                    accessibilityRole="button"
                    onPress={() => {
                      setError(null);
                      void Linking.openSettings().catch(() =>
                        setError("Couldn't open device settings."),
                      );
                    }}
                  >
                    <T weight="medium">Open device permissions</T>
                  </Button>
                  <Button
                    variant="ghost"
                    accessibilityRole="button"
                    disabled={inCall}
                    onPress={confirmUnpair}
                  >
                    <T weight="medium" tone="danger">
                      Unpair this device
                    </T>
                  </Button>
                  {inCall && (
                    <T tone="muted" size={13}>
                      End the call to unpair this device.
                    </T>
                  )}
                </View>
              </View>
              <View style={{ gap: 8 }}>
                <T weight="semibold" accessibilityRole="header">
                  Privacy
                </T>
                <View style={[group, { padding: 14, gap: 8 }]}>
                  <T tone="muted" size={13}>
                    OpenAI processes calls and voice messages when you allow voice processing.
                  </T>
                  <Button
                    variant="outline"
                    accessibilityRole="button"
                    disabled={inCall || busy}
                    onPress={() => void changeVoiceConsent()}
                  >
                    <T weight="medium">{voiceConsent ? "Turn off voice" : "Allow voice"}</T>
                  </Button>
                  <PrivacyPolicyLink />
                </View>
              </View>
              {error && (
                <T accessibilityRole="alert" tone="danger">
                  {error}
                </T>
              )}
            </ScrollView>
          </SafeAreaView>
        )}
      </SafeAreaProvider>
    </Modal>
  );
}

function SettingSwitch({
  title,
  detail,
  value,
  disabled,
  onChange,
}: {
  title: string;
  detail: string;
  value: boolean;
  disabled: boolean;
  onChange: (value: boolean) => void;
}) {
  const theme = useTheme();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", padding: 14, gap: 14 }}>
      <View style={{ flex: 1 }}>
        <T weight="medium">{title}</T>
        <T tone="muted" size={13}>
          {detail}
        </T>
      </View>
      <Switch
        accessibilityLabel={title}
        accessibilityHint={detail}
        value={value}
        disabled={disabled}
        trackColor={{ true: theme.primary }}
        onValueChange={onChange}
      />
    </View>
  );
}
