import { DMSans_400Regular } from "@expo-google-fonts/dm-sans/400Regular";
import { DMSans_500Medium } from "@expo-google-fonts/dm-sans/500Medium";
import { DMSans_600SemiBold } from "@expo-google-fonts/dm-sans/600SemiBold";
import { useFonts } from "expo-font";
import { HarkApi } from "@hark/core";
import { StatusBar } from "expo-status-bar";
import { useCallback, useEffect, useMemo, useState } from "react";
import { AppState, View } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";

import { HomeScreen } from "./HomeScreen";
import { PairScreen } from "./PairScreen";
import {
  defaultMobilePrefs,
  type MobilePrefs,
  mobilePrefsStore,
  type Pairing,
  pairingStore,
  voiceConsentStore,
} from "./storage";
import { useTheme } from "./theme";
import { shareWithWatch } from "./watch";

export function App() {
  const theme = useTheme();
  const [fontsLoaded] = useFonts({ DMSans_400Regular, DMSans_500Medium, DMSans_600SemiBold });
  const [pairing, setPairing] = useState<Pairing | null | undefined>(undefined);
  const [prefs, setPrefs] = useState(defaultMobilePrefs);
  const [voiceConsent, setVoiceConsent] = useState<boolean | null>(null);

  useEffect(() => {
    void Promise.all([pairingStore.load(), mobilePrefsStore.load(), voiceConsentStore.load()]).then(
      ([loaded, mobilePrefs, allowed]) => {
        setPrefs(mobilePrefs);
        setVoiceConsent(allowed);
        setPairing(loaded);
      },
    );
  }, []);

  useEffect(() => {
    if (voiceConsent === null) {
      // An inaccessible Keychain is not a request to clear the watch pairing.
      const listener = AppState.addEventListener("change", (state) => {
        if (state === "active")
          void voiceConsentStore
            .load()
            .then((value) => setVoiceConsent((previous) => previous ?? value));
      });
      return () => listener.remove();
    }
    if (pairing !== undefined) shareWithWatch(voiceConsent ? pairing : null);
  }, [pairing, voiceConsent]);

  const save = useCallback((next: Pairing | null) => {
    setPairing(next);
    void pairingStore.save(next);
  }, []);

  const savePrefs = useCallback(async (next: MobilePrefs) => {
    await mobilePrefsStore.save(next);
    setPrefs(next);
  }, []);

  const saveVoiceConsent = useCallback(async (allowed: boolean) => {
    await voiceConsentStore.save(allowed);
    setVoiceConsent(allowed);
  }, []);

  const api = useMemo(
    () => (pairing ? new HarkApi({ baseUrl: pairing.baseUrl, token: pairing.token }) : null),
    [pairing],
  );

  return (
    <SafeAreaProvider>
      <StatusBar style={theme.dark ? "light" : "dark"} />
      {!fontsLoaded || pairing === undefined ? (
        <View style={{ flex: 1, backgroundColor: theme.screen }} />
      ) : api && pairing ? (
        <HomeScreen
          api={api}
          pairedAddress={pairing.baseUrl}
          prefs={prefs}
          voiceConsent={voiceConsent ?? false}
          onSaveVoiceConsent={saveVoiceConsent}
          onSavePrefs={savePrefs}
          onUnpair={() => save(null)}
        />
      ) : (
        <PairScreen onPaired={save} />
      )}
    </SafeAreaProvider>
  );
}
