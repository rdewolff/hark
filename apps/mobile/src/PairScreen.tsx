import { describeError, HarkApi, parsePairingUrl } from "@hark/core";
import { IconQrcode } from "@tabler/icons-react-native";
import { CameraView, useCameraPermissions } from "expo-camera";
import * as Device from "expo-device";
import { useRef, useState } from "react";
import { KeyboardAvoidingView, Platform, ScrollView, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { Logo } from "./components/Logo";
import { Rich } from "./components/Notices";
import { Button, T } from "./components/ui";
import { useCarPlayUnpaired } from "./carplay";
import { useStartRequest } from "./startRequests";
import type { Pairing } from "./storage";
import { FONT, useTheme } from "./theme";
import { PrivacyPolicyLink } from "./voicePrivacy";

function deviceName(): string {
  return Device.deviceName ?? `${Platform.OS === "ios" ? "iPhone" : "Android"} app`;
}

export function PairScreen({ onPaired }: { onPaired: (pairing: Pairing) => void }) {
  const theme = useTheme();
  const [permission, requestPermission] = useCameraPermissions();
  const [scanning, setScanning] = useState(false);
  const [address, setAddress] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const handled = useRef(false);
  // Not paired: a tap on the widget ends here, and pairing afterwards must not start a call.
  useStartRequest({ paired: false, phase: "idle" }, () => undefined);
  useCarPlayUnpaired();

  const pair = async (baseUrl: string, pairingCode: string) => {
    setBusy(true);
    setError(null);
    try {
      const url = new URL(baseUrl.trim());
      if (url.protocol !== "https:")
        throw new Error("Use the gateway's HTTPS address, for example from `tailscale serve`.");
      const api = new HarkApi({ baseUrl: url.origin });
      const token = await api.pair(pairingCode.trim(), deviceName());
      onPaired({ baseUrl: url.origin, token });
    } catch (failure) {
      setError(describeError(failure));
      handled.current = false;
    } finally {
      setBusy(false);
    }
  };

  const scan = async () => {
    const result = permission?.granted ? permission : await requestPermission();
    if (!result.granted) {
      setError("Camera access is off. Enter the address and code below instead.");
      return;
    }
    handled.current = false;
    setScanning(true);
  };

  const inputStyle = {
    height: 46,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: theme.inputBorder,
    backgroundColor: theme.input,
    paddingHorizontal: 14,
    color: theme.foreground,
    fontSize: 16,
  } as const;

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: theme.screen }}>
      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
      >
        <ScrollView
          contentContainerStyle={{
            width: "100%",
            maxWidth: 480,
            alignSelf: "center",
            padding: 20,
            gap: 16,
            flexGrow: 1,
            justifyContent: "center",
          }}
          keyboardShouldPersistTaps="handled"
        >
          <Logo size={44} />
          <View style={{ gap: 6 }}>
            <T weight="semibold" size={22}>
              Pair with Hark
            </T>
            <Rich
              text="On the computer running Hark, run `hark pair` and scan its QR code."
              size={15}
            />
          </View>

          {scanning ? (
            <View
              style={{
                aspectRatio: 1,
                borderRadius: 18,
                overflow: "hidden",
                borderWidth: 1,
                borderColor: theme.border,
              }}
            >
              <CameraView
                style={{ flex: 1 }}
                facing="back"
                barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
                onBarcodeScanned={({ data }) => {
                  if (handled.current) return;
                  const parsed = parsePairingUrl(data);
                  if (!parsed) {
                    setError("That QR code is not a Hark pairing code.");
                    return;
                  }
                  handled.current = true;
                  setScanning(false);
                  void pair(parsed.baseUrl, parsed.code);
                }}
              />
            </View>
          ) : (
            <Button
              onPress={() => void scan()}
              busy={busy}
              accessibilityLabel="Scan the pairing QR code"
            >
              <IconQrcode size={20} color="#fff" />
              <T weight="medium" style={{ color: "#fff" }}>
                Scan QR code
              </T>
            </Button>
          )}

          <View style={{ gap: 10, marginTop: 8 }}>
            <T tone="muted" size={13}>
              Or enter the gateway's address and the code
            </T>
            <TextInput
              value={address}
              onChangeText={setAddress}
              placeholder="https://your-mac.tailnet.ts.net:8443"
              placeholderTextColor={theme.muted}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              style={[inputStyle, { fontFamily: FONT.regular }]}
              accessibilityLabel="Gateway address"
            />
            <TextInput
              value={code}
              onChangeText={(value) => setCode(value.toUpperCase())}
              placeholder="XXXX-XXXX"
              placeholderTextColor={theme.muted}
              autoCapitalize="characters"
              autoCorrect={false}
              maxLength={9}
              style={[inputStyle, { fontFamily: FONT.mono, letterSpacing: 3 }]}
              accessibilityLabel="Pairing code"
            />
            <Button
              variant="outline"
              onPress={() => void pair(address, code)}
              disabled={!address || code.replace("-", "").length !== 8}
              busy={busy}
            >
              <T weight="medium">Pair</T>
            </Button>
          </View>
          {error && (
            <View accessibilityRole="alert">
              <T tone="danger" size={14}>
                {error}
              </T>
            </View>
          )}
          <PrivacyPolicyLink />
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}
