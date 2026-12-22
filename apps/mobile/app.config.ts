import type { ExpoConfig } from "expo/config";

const config: ExpoConfig = {
  name: "Hark",
  slug: "hark",
  scheme: "hark",
  version: "1.1",
  orientation: "portrait",
  icon: "./assets/icon.png",
  userInterfaceStyle: "automatic",
  ios: {
    bundleIdentifier: "dev.hark.voice",
    // Raise for every TestFlight upload. The widget extension and the watch app take the same number.
    buildNumber: "10",
    // Signing needs a team; the widget target takes it from here. Not kept in the repository.
    appleTeamId: process.env.APPLE_TEAM_ID,
    supportsTablet: true,
    infoPlist: {
      UISupportedInterfaceOrientations: [
        "UIInterfaceOrientationPortrait",
        "UIInterfaceOrientationPortraitUpsideDown",
        "UIInterfaceOrientationLandscapeLeft",
        "UIInterfaceOrientationLandscapeRight",
      ],
      // Keeps the call going with the screen locked or another app in front.
      UIBackgroundModes: ["audio"],
      NSMicrophoneUsageDescription:
        "Hark uses the microphone so you can talk to your T3 Code workspace.",
      NSCameraUsageDescription:
        "Hark uses the camera to scan the pairing QR code from `hark pair`.",
      ITSAppUsesNonExemptEncryption: false,
      // The quick action on the app icon. modules/hark-trigger receives it by its type.
      UIApplicationShortcutItems: [
        {
          UIApplicationShortcutItemType: "start-call",
          UIApplicationShortcutItemTitle: "Start a call",
          UIApplicationShortcutItemIconSymbolName: "dot.circle",
        },
      ],
    },
  },
  android: {
    package: "dev.hark.voice",
    adaptiveIcon: { foregroundImage: "./assets/adaptive-icon.png", backgroundColor: "#0a0a0a" },
    permissions: [
      "RECORD_AUDIO",
      "MODIFY_AUDIO_SETTINGS",
      "BLUETOOTH_CONNECT",
      "WAKE_LOCK",
      "POST_NOTIFICATIONS",
      "CAMERA",
    ],
  },
  plugins: [
    "expo-font",
    [
      "expo-splash-screen",
      {
        image: "./assets/splash-icon.png",
        imageWidth: 120,
        resizeMode: "contain",
        backgroundColor: "#0a0a0a",
      },
    ],
    ["expo-secure-store", { faceIDPermission: false }],
    "expo-system-ui",
    [
      "expo-camera",
      {
        cameraPermission: "Hark uses the camera to scan the pairing QR code from `hark pair`.",
        recordAudioAndroid: false,
      },
    ],
    [
      "@config-plugins/react-native-webrtc",
      {
        microphonePermission: "Hark uses the microphone so you can talk to your T3 Code workspace.",
      },
    ],
    "./plugins/with-call-service.js",
    // The CarPlay scene; its entitlement only with HARK_CARPLAY_ENTITLEMENT=1 (SPEC-CARPLAY.md).
    "./plugins/with-carplay.js",
    // The Home Screen widget: a Swift target in targets/widget.
    "@bacons/apple-targets",
    [
      "expo-build-properties",
      {
        // WebRTC's AV1 decoder references a JNI binding this build does not ship; R8 asks for
        // exactly this rule (react-native-webrtc's own consumer rules keep everything else).
        android: { extraProguardRules: "-dontwarn org.webrtc.Dav1dDecoder$Natives" },
      },
    ],
  ],
};

export default config;
