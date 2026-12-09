import CarPlay

/// What the car's side does, in the simulator's log. Empty unless the test hooks are compiled in.
enum CarPlayTrace {
  static func log(_ message: @autoclosure () -> String) {
    #if HARK_CARPLAY_TEST_HOOKS && targetEnvironment(simulator)
      NSLog("HarkCarPlay: %@", message())
    #endif
  }

  static func show(_ state: CarPlayState) {
    #if HARK_CARPLAY_TEST_HOOKS && targetEnvironment(simulator)
      if let call = state.call {
        log("show call state=\(call.state) title=\"\(call.titles[call.state] ?? "")\" muted=\(call.muted) ending=\(call.ending) buttons=\(call.muted ? "Unmute" : "Mute"),End")
      } else {
        log("show root status=\"\(state.status)\" button=\(state.action ?? "none")")
      }
    #endif
  }
}

#if HARK_CARPLAY_TEST_HOOKS && targetEnvironment(simulator)
  import notify

  /// Simulator test hooks, compiled in only by HARK_CARPLAY_TEST_HOOKS=1 at prebuild (the podspec),
  /// and never into a device build, whatever the environment says: any app on a phone could post
  /// these notifications and start a call.
  /// The iOS 27.2 simulator runs no CarPlay screen for an app (SPEC-CARPLAY.md §0.2), so these play
  /// the car's part through the same entry points the CarPlay scene uses, minus the templates: a
  /// Darwin notification `dev.hark.test.carplay.<name>` posted in the simulator, or the launch
  /// environment `HARK_TEST_CARPLAY_AT_LAUNCH=<name>`, run while the app finishes launching, before
  /// any scene connects, which is when CarPlay connects its scene when it launches the app.
  @MainActor
  enum CarPlayTestHooks {
    private static var tokens: [Int32] = []

    private static let actions: [String: @MainActor () -> Void] = [
      "connect": { CarPlayLink.shared.connect(nil, inFront: true) },
      "foreground": { CarPlayLink.shared.cameToFront() },
      "background": { CarPlayLink.shared.wentToBack() },
      "disconnect": { CarPlayLink.shared.disconnect() },
      "call": { CarPlayLink.shared.command("call") },
      "mute": { CarPlayLink.shared.command("mute") },
      "unmute": { CarPlayLink.shared.command("unmute") },
      "end": { CarPlayLink.shared.command("end") },
      "dump": dump,
    ]

    static func install() {
      for (name, action) in actions {
        var token: Int32 = 0
        notify_register_dispatch("dev.hark.test.carplay.\(name)", &token, .main) { _ in
          MainActor.assumeIsolated {
            CarPlayTrace.log("test hook \(name)")
            action()
          }
        }
        tokens.append(token)
      }
      CarPlayTrace.log("test hooks installed, windows: \(SharedReactRoot.windowCount())")
      if let name = ProcessInfo.processInfo.environment["HARK_TEST_CARPLAY_AT_LAUNCH"],
        let action = actions[name]
      {
        CarPlayTrace.log("test launch \(name), windows: \(SharedReactRoot.windowCount())")
        action()
      }
    }

    /// Builds what the car would show for each voice state, and writes the state images to the
    /// app's tmp folder as PNG files (the first frame of each, and every frame side by side).
    private static func dump() {
      let folder = FileManager.default.temporaryDirectory.appendingPathComponent("carplay")
      try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
      guard #available(iOS 26.4, *) else { return }
      for id in CarPlayScreen.voiceStates {
        let image = CarPlayArt.image(for: id, scale: 2)
        let frames = image.images ?? [image]
        try? frames[0].pngData()?.write(to: folder.appendingPathComponent("\(id).png"))
        let strip = UIGraphicsImageRenderer(
          size: CGSize(width: CarPlayArt.size.width * CGFloat(frames.count), height: CarPlayArt.size.height)
        ).image { _ in
          for (index, frame) in frames.enumerated() {
            frame.draw(at: CGPoint(x: CarPlayArt.size.width * CGFloat(index), y: 0))
          }
        }
        try? strip.pngData()?.write(to: folder.appendingPathComponent("\(id)-frames.png"))
        CarPlayTrace.log("image \(id): \(frames.count) frames, \(image.duration)s")
      }
      let call = CarPlayState.Call(
        state: "working",
        titles: ["connecting": "Connecting", "listening": "Listening", "speaking": "Speaking", "working": "Starting a thread"],
        muted: false,
        ending: false
      )
      let template = CarPlayScreen.voiceTemplate(for: call, images: [:]) { _ in }
      CarPlayTrace.log(
        "voice template: states \(template.voiceControlStates.map { "\($0.identifier)=\($0.titleVariants ?? [])" }), buttons \(template.voiceControlStates.first?.actionButtons.map { $0.title ?? "" } ?? []), max buttons \(CPVoiceControlState.maximumActionButtonCount)"
      )
      CarPlayTrace.log("dumped to \(folder.path)")
    }
  }
#endif
