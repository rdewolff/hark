// electron-builder (SPEC-DESKTOP 12.2). Signing is driven by the variables of 12.3; without them
// the build is unsigned (macOS: ad-hoc), which is what CI and local packaging use.
const env = process.env;
const macSigned = Boolean(env.CSC_LINK);
const notarize = Boolean(env.APPLE_API_KEY && env.APPLE_API_KEY_ID && env.APPLE_API_ISSUER);
const azure =
  env.AZURE_TRUSTED_SIGNING_ENDPOINT &&
  env.AZURE_TRUSTED_SIGNING_ACCOUNT_NAME &&
  env.AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME &&
  // Required: the updater accepts an update only when its signer has this name, so a build
  // signed without it could never be updated.
  env.AZURE_TRUSTED_SIGNING_PUBLISHER_NAME &&
  env.AZURE_TENANT_ID &&
  env.AZURE_CLIENT_ID &&
  env.AZURE_CLIENT_SECRET
    ? {
        endpoint: env.AZURE_TRUSTED_SIGNING_ENDPOINT,
        codeSigningAccountName: env.AZURE_TRUSTED_SIGNING_ACCOUNT_NAME,
        certificateProfileName: env.AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME,
        publisherName: env.AZURE_TRUSTED_SIGNING_PUBLISHER_NAME,
      }
    : null;

export default {
  appId: "dev.hark.desktop",
  productName: "Hark",
  directories: { output: "release", buildResources: "build" },
  // Everything is bundled: the app ships no node_modules.
  files: ["dist/**", "package.json"],
  asar: true,
  npmRebuild: false,
  artifactName: "Hark-${version}-${os}-${arch}.${ext}",
  electronFuses: {
    runAsNode: false,
    enableCookieEncryption: false,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true,
    grantFileProtocolExtraPrivileges: false,
    // Flipping fuses invalidates the ad-hoc signature of an unsigned macOS build; re-sign it.
    resetAdHocDarwinSignature: !macSigned,
  },
  mac: {
    icon: "build/icon-mac.png",
    category: "public.app-category.developer-tools",
    minimumSystemVersion: "12.0",
    target: [
      { target: "dmg", arch: ["universal"] },
      // The updater needs the zip.
      { target: "zip", arch: ["universal"] },
    ],
    // Unsigned builds are signed ad hoc so they run on Apple silicon.
    ...(macSigned ? {} : { identity: "-" }),
    // The hardened runtime with an ad-hoc signature would need disable-library-validation, which
    // Hark does not take; unsigned builds run without it, signed ones with it.
    hardenedRuntime: macSigned,
    entitlements: "build/entitlements.mac.plist",
    entitlementsInherit: "build/entitlements.mac.plist",
    notarize,
    extendInfo: {
      NSMicrophoneUsageDescription:
        "Hark uses the microphone so you can talk to your T3 Code workspace.",
    },
  },
  win: {
    icon: "build/icon-win.png",
    target: [{ target: "nsis", arch: ["x64"] }],
    ...(azure ? { azureSignOptions: azure } : {}),
  },
  nsis: {
    oneClick: true,
    perMachine: false,
    differentialPackage: true,
    deleteAppDataOnUninstall: false,
  },
  publish: [{ provider: "github", owner: "rdewolff", repo: "hark", releaseType: "release" }],
};
