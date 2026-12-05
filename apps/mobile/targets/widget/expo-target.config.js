/** @type {import('@bacons/apple-targets/app.plugin').Config} */
module.exports = {
  type: "widget",
  name: "HarkWidget",
  displayName: "Hark",
  bundleIdentifier: ".widget",
  // The app's own minimum. Before iOS 17 the widget can only open the app (see CallWidget.swift).
  deploymentTarget: "16.4",
  colors: { $accent: "#346bf1", $widgetBackground: "#0a0a0a" },
};
