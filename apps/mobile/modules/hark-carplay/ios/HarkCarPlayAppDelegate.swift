import ExpoModulesCore

/// Keeps the React Native root that the factory creates, for the phone's window or for CarPlay,
/// so that it outlives any window (SharedRoot.swift).
public class HarkCarPlayAppDelegate: ExpoAppDelegateSubscriber {
  public func customizeRootView(_ rootView: UIView) {
    MainActor.assumeIsolated { SharedReactRoot.adopt(rootView) }
  }

  #if HARK_CARPLAY_TEST_HOOKS && targetEnvironment(simulator)
    public func application(
      _ application: UIApplication,
      didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
      MainActor.assumeIsolated { CarPlayTestHooks.install() }
      return true
    }
  #endif
}
