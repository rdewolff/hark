// Declares the Android foreground service that keeps a call's microphone alive with the screen off.
// react-native-background-actions runs the service; Android 14+ needs its type and permission declared.
const { AndroidConfig, withAndroidManifest } = require("expo/config-plugins");

const SERVICE = "com.asterinet.react.bgactions.RNBackgroundActionsTask";
const PERMISSIONS = [
  "android.permission.FOREGROUND_SERVICE",
  "android.permission.FOREGROUND_SERVICE_MICROPHONE",
];

module.exports = function withCallService(config) {
  return withAndroidManifest(config, (mod) => {
    const manifest = mod.modResults.manifest;
    manifest.$["xmlns:tools"] = manifest.$["xmlns:tools"] ?? "http://schemas.android.com/tools";
    manifest["uses-permission"] = manifest["uses-permission"] ?? [];
    for (const name of PERMISSIONS) {
      if (!manifest["uses-permission"].some((p) => p.$["android:name"] === name)) {
        manifest["uses-permission"].push({ $: { "android:name": name } });
      }
    }
    const application = AndroidConfig.Manifest.getMainApplicationOrThrow(mod.modResults);
    application.service = (application.service ?? []).filter(
      (s) => s.$["android:name"] !== SERVICE,
    );
    application.service.push({
      $: {
        "android:name": SERVICE,
        "android:foregroundServiceType": "microphone",
        "android:exported": "false",
        "tools:node": "merge",
      },
    });
    return mod;
  });
};
