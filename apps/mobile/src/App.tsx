import { DMSans_400Regular } from "@expo-google-fonts/dm-sans/400Regular";
import { DMSans_500Medium } from "@expo-google-fonts/dm-sans/500Medium";
import { DMSans_600SemiBold } from "@expo-google-fonts/dm-sans/600SemiBold";
import { useFonts } from "expo-font";
import { HarkApi } from "@hark/core";
import { StatusBar } from "expo-status-bar";
import { useCallback, useEffect, useMemo, useState } from "react";
import { View } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";

import { HomeScreen } from "./HomeScreen";
import { PairScreen } from "./PairScreen";
import { type Pairing, pairingStore } from "./storage";
import { useTheme } from "./theme";
import { shareWithWatch } from "./watch";

export function App() {
  const theme = useTheme();
  const [fontsLoaded] = useFonts({ DMSans_400Regular, DMSans_500Medium, DMSans_600SemiBold });
  const [pairing, setPairing] = useState<Pairing | null | undefined>(undefined);

  useEffect(() => {
    void pairingStore.load().then((loaded) => {
      setPairing(loaded);
      shareWithWatch(loaded);
    });
  }, []);

  const save = useCallback((next: Pairing | null) => {
    setPairing(next);
    void pairingStore.save(next);
    shareWithWatch(next);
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
      ) : api ? (
        <HomeScreen api={api} onUnpair={() => save(null)} />
      ) : (
        <PairScreen onPaired={save} />
      )}
    </SafeAreaProvider>
  );
}
