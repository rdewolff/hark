// swift-tools-version: 6.0
// Tests for the Swift that needs no device: the watch app's core (targets/watch/Core) and the
// iPhone relay's core (modules/hark-watch/ios/Core), compiled for macOS. `Sources/` links to them.
// Run with `pnpm --filter @hark/mobile test:watch`.
import PackageDescription

let package = Package(
  name: "HarkWatchTests",
  platforms: [.macOS(.v14)],
  targets: [
    .target(name: "WatchCore"),
    .target(name: "RelayCore"),
    .testTarget(name: "WatchCoreTests", dependencies: ["WatchCore"]),
    .testTarget(name: "RelayCoreTests", dependencies: ["RelayCore"]),
    // The watch's service against the iPhone's relay engine, joined by a fake WatchConnectivity.
    .testTarget(name: "LinkTests", dependencies: ["WatchCore", "RelayCore"]),
  ],
  // The app targets build in the Swift 5 language mode.
  swiftLanguageModes: [.v5]
)
