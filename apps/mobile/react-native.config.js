// react-native-background-actions keeps Android calls alive with a microphone foreground service.
// iOS keeps them alive through the `audio` background mode instead, and the library's iOS pod
// compiles its own Package.swift as source, so it is not linked on iOS at all.
module.exports = {
  dependencies: {
    "react-native-background-actions": { platforms: { ios: null } },
  },
};
