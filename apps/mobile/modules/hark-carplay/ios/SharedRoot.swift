import Expo
import ExpoModulesCore
import React

// One React Native root for the whole process, whichever screen needs it first.
//
// The call lives in JavaScript, inside the React tree. A second root would run a second copy of the
// app, with a second gateway connection and a second call hook, and a root that goes away unmounts
// its tree, which hangs up its call. So the CarPlay screen and the phone's window share one:
//
// - CarPlay first: the CarPlay scene starts React Native with no window (`startWithoutWindow`).
// - The phone's window connects: Expo's generated SceneDelegate asks the React Native factory for a
//   root view as usual, and `HarkSharedRootHandler` answers with the running one.
// - The window goes away: the root stays here, alive, until a window shows it again.
//
// The generated AppDelegate and SceneDelegate are not modified. Main thread only.

@MainActor
enum SharedReactRoot {
  private static var view: UIView?

  /// The development client owns the root in a development build: it shows its launcher in the
  /// phone's window and loads the app from there. There, everything stays as Expo made it, and
  /// CarPlay waits for the app to be opened on the phone.
  private static let shared: Bool = {
    // Sharing relies on one window at a time, which only an iPhone guarantees: on an iPad with
    // several windows, a second window would take the root away from the first. CarPlay is an
    // iPhone feature, so elsewhere everything stays as Expo made it.
    guard UIDevice.current.userInterfaceIdiom == .phone else { return false }
    #if DEBUG
      return NSClassFromString("EXDevLauncherController") == nil
    #else
      return true
    #endif
  }()

  /// Every root view React Native creates passes through here (`HarkCarPlayAppDelegate`).
  static func adopt(_ rootView: UIView) {
    view = rootView
    CarPlayTrace.log("root adopted, windows: \(windowCount())")
  }

  /// Starts React Native for the CarPlay screen when nothing has started it yet. The phone's window
  /// is not needed: JavaScript, the gateway connection and the call run without one.
  static func startWithoutWindow() {
    guard shared, view == nil,
      let provider = UIApplication.shared.delegate as? ExpoReactNativeFactoryProvider,
      let factory = provider.reactNativeFactory
    else { return }
    // The same root view the factory would put into a window, through the same handlers.
    let rootView = factory.rootViewFactory.view(
      withModuleName: provider.reactNativeFactoryModuleName,
      initialProperties: nil,
      launchOptions: nil
    )
    // Any size will do until a window lays it out; a phone-sized one keeps layout code sane.
    rootView.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
    view = rootView
    CarPlayTrace.log("root started without a window, windows: \(windowCount())")
  }

  /// The running root, moved out of the view controller of a window that went away.
  static func takeForWindow() -> UIView? {
    guard shared, let view else { return nil }
    if let owner = view.next as? UIViewController, owner.view === view {
      owner.view = UIView()
    }
    CarPlayTrace.log("root reused for a new window")
    return view
  }

  static func windowCount() -> Int {
    UIApplication.shared.connectedScenes.filter { $0 is UIWindowScene }.count
  }
}

/// Consulted whenever the React Native factory creates a root view: for the phone's window, and for
/// CarPlay's start without one. Nil lets the factory create the first.
public class HarkSharedRootHandler: ExpoReactDelegateHandler {
  public override func createReactRootView(
    reactDelegate: ExpoReactDelegate,
    moduleName: String,
    initialProperties: [AnyHashable: Any]?,
    launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> UIView? {
    MainActor.assumeIsolated { SharedReactRoot.takeForWindow() }
  }
}
