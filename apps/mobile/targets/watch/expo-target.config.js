/** @type {import('@bacons/apple-targets/app.plugin').Config} */
module.exports = {
  type: "watch",
  name: "HarkWatch",
  displayName: "Hark",
  bundleIdentifier: ".watch",
  // watchOS 11: the vertical layout, toolbar placements and text entry this app uses, on every
  // watch that runs a current watchOS.
  deploymentTarget: "11.0",
  icon: "../../assets/icon.png",
  colors: { $accent: "#346bf1" },
};
