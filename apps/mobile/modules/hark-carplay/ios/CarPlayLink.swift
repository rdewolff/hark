import CarPlay

/// The CarPlay side of the app, between the CarPlay scene, which can connect before React Native
/// runs, and JavaScript, which runs the call. State goes down (`show`), the car's events and buttons
/// go up (`send`). Main thread only.
@MainActor
final class CarPlayLink {
  static let shared = CarPlayLink()

  private(set) var connected = false
  /// Hark is in front on the car's screen. Coming to the front is what starts a call.
  private var inFront = false
  /// When Hark last came to the front, until JavaScript takes it. In memory only, like a widget tap.
  private var openedAt: TimeInterval?
  private var state = CarPlayState.starting
  /// The templates, while a car is connected (a `CarPlayScreen` on iOS 26.4 and later).
  private var screen: AnyObject?
  /// Set while JavaScript listens.
  var send: ((_ event: String, _ body: [String: Any]) -> Void)?

  func connect(_ controller: CPInterfaceController?, inFront: Bool) {
    connected = true
    if #available(iOS 26.4, *), let controller {
      screen = CarPlayScreen(controller: controller, state: state) { [weak self] command in
        self?.command(command)
      }
    }
    CarPlayTrace.log("connected, windows: \(SharedReactRoot.windowCount())")
    SharedReactRoot.startWithoutWindow()
    send?("onConnection", ["connected": true])
    if inFront { cameToFront() }
  }

  func disconnect() {
    connected = false
    inFront = false
    openedAt = nil
    screen = nil
    CarPlayTrace.log("disconnected")
    send?("onConnection", ["connected": false])
  }

  func cameToFront() {
    guard connected, !inFront else { return }
    inFront = true
    openedAt = ProcessInfo.processInfo.systemUptime
    CarPlayTrace.log("opened")
    send?("onOpen", [:])
  }

  func wentToBack() {
    inFront = false
  }

  /// Milliseconds since Hark came to the front, which this consumes; nil when there is nothing new.
  func takeOpeningAge() -> Double? {
    guard let at = openedAt else { return nil }
    openedAt = nil
    return (ProcessInfo.processInfo.systemUptime - at) * 1000
  }

  func show(_ next: CarPlayState) {
    guard next != state else { return }
    state = next
    CarPlayTrace.show(next)
    if #available(iOS 26.4, *) { (screen as? CarPlayScreen)?.show(next) }
  }

  func command(_ name: String) {
    CarPlayTrace.log("button \(name)")
    send?("onCommand", ["command": name])
  }
}

/// The CarPlay scene, declared in Info.plist by plugins/with-carplay.js. Only a car can connect it,
/// and only with the CarPlay entitlement, which needs iOS 26.4 for a voice app.
@objc(HarkCarPlaySceneDelegate)
public final class HarkCarPlaySceneDelegate: UIResponder, CPTemplateApplicationSceneDelegate {
  public func templateApplicationScene(
    _ templateApplicationScene: CPTemplateApplicationScene,
    didConnect interfaceController: CPInterfaceController
  ) {
    guard #available(iOS 26.4, *) else { return }
    // CarPlay may connect the scene before it shows it, or without showing it: it counts as opened
    // only once it is in front. A scene not yet attached reports that through
    // `sceneWillEnterForeground` below.
    let activation = templateApplicationScene.activationState
    CarPlayLink.shared.connect(
      interfaceController,
      inFront: activation == .foregroundActive || activation == .foregroundInactive
    )
  }

  public func templateApplicationScene(
    _ templateApplicationScene: CPTemplateApplicationScene,
    didDisconnectInterfaceController interfaceController: CPInterfaceController
  ) {
    CarPlayLink.shared.disconnect()
  }

  public func sceneWillEnterForeground(_ scene: UIScene) {
    CarPlayLink.shared.cameToFront()
  }

  public func sceneDidEnterBackground(_ scene: UIScene) {
    CarPlayLink.shared.wentToBack()
  }
}
