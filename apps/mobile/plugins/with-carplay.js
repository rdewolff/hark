// Hark on CarPlay (SPEC-CARPLAY.md): declares the CarPlay scene that modules/hark-carplay serves.
//
// The scene is always declared; without the entitlement no car offers the app, so it stays inert.
// The entitlement (com.apple.developer.carplay-voice-based-conversation) is added only with
// HARK_CARPLAY_ENTITLEMENT=1 at prebuild: Apple grants it on request, and until a provisioning
// profile carries it, nothing that asks for it can be signed for a device or for TestFlight.
//
// With the entitlement comes UIApplicationSupportsMultipleScenes: Apple asks a CarPlay app to set
// it, to say it declares both a phone scene and a CarPlay scene. It also lets an iPad open a second
// window, so builds without the entitlement keep Expo's value.
const { withEntitlementsPlist, withInfoPlist } = require("expo/config-plugins");

const ROLE = "CPTemplateApplicationSceneSessionRoleApplication";
const ENTITLEMENT = "com.apple.developer.carplay-voice-based-conversation";

module.exports = function withCarPlay(config) {
  const entitled = process.env.HARK_CARPLAY_ENTITLEMENT === "1";
  config = withInfoPlist(config, (mod) => {
    const plist = mod.modResults;
    const manifest = plist.UIApplicationSceneManifest ?? {};
    if (entitled) manifest.UIApplicationSupportsMultipleScenes = true;
    manifest.UISceneConfigurations = {
      ...manifest.UISceneConfigurations,
      [ROLE]: [
        {
          UISceneClassName: "CPTemplateApplicationScene",
          UISceneConfigurationName: "CarPlay",
          // The Objective-C name modules/hark-carplay gives its scene delegate.
          UISceneDelegateClassName: "HarkCarPlaySceneDelegate",
        },
      ],
    };
    plist.UIApplicationSceneManifest = manifest;
    return mod;
  });
  if (!entitled) return config;
  return withEntitlementsPlist(config, (mod) => {
    mod.modResults[ENTITLEMENT] = true;
    return mod;
  });
};
