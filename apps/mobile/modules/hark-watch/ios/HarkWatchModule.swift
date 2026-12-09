import ExpoModulesCore

/// Starts the relay at launch, before any window or JavaScript exists: a message from the watch
/// can be what launched the app.
public class HarkWatchAppDelegate: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    WatchRelay.shared.start()
    return true
  }
}

/// JavaScript hands the pairing over when it loads or changes it (src/watch.ts).
public class HarkWatchModule: Module {
  public func definition() -> ModuleDefinition {
    Name("HarkWatch")

    Function("setPairing") { (baseUrl: String, token: String) in
      WatchRelay.shared.setPairing(RelayEngine.Pairing(baseUrl: baseUrl, token: token))
    }

    Function("clearPairing") {
      WatchRelay.shared.setPairing(nil)
    }
  }
}
