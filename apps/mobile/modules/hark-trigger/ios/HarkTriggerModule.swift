import AVFAudio
import ExpoModulesCore

// Requests to start a call that come from outside the app reach JavaScript through here. There
// are two, and iOS delivers both inside the app's own process, where no other app can produce them:
//
// - the Home Screen widget: `StartCallIntent` (targets/widget/_shared) runs in the app and posts
//   a notification on the app's own NotificationCenter;
// - the "Start a call" quick action on the app icon (declared in app.config.ts), which UIKit
//   hands to the app delegate.
//
// A request lives in memory only. It cannot outlast the process, so a tap can never start a call
// on some later launch.

let startCallNotification = Notification.Name("dev.hark.voice.startCall")
let startCallAction = "start-call"
let onStartCall = "onStartCall"

/// Main thread only.
private var requestedAt: TimeInterval?
private var onRequest: (() -> Void)?

private func recordRequest() {
  requestedAt = ProcessInfo.processInfo.systemUptime
  onRequest?()
}

/// Listens from launch, so a tap that started the app is kept until JavaScript asks for it.
public class HarkTriggerAppDelegate: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    NotificationCenter.default.addObserver(forName: startCallNotification, object: nil, queue: .main) { _ in
      recordRequest()
    }
    return true
  }

  public func application(
    _ application: UIApplication,
    performActionFor shortcutItem: UIApplicationShortcutItem,
    completionHandler: @escaping (Bool) -> Void
  ) {
    let ours = shortcutItem.type == startCallAction
    if ours {
      recordRequest()
    }
    completionHandler(ours)
  }
}

public class HarkTriggerModule: Module {
  private var muteObserver: NSObjectProtocol?

  private func stopMuteObservation() {
    if let muteObserver { NotificationCenter.default.removeObserver(muteObserver) }
    muteObserver = nil
  }

  public func definition() -> ModuleDefinition {
    Name("HarkTrigger")

    Events(onStartCall, "onInputMute")

    // Registering for this notification opts a non-CallKit voice app into Press to Mute.
    // Keep it separate from the widget listener, which lives for the whole app lifetime.
    Function("inputMuted") { () -> Bool in
      guard #available(iOS 17.0, *) else { return false }
      return AVAudioApplication.shared.isInputMuted
    }
    Function("setInputMuted") { (muted: Bool) -> Bool in
      guard #available(iOS 17.0, *) else { return false }
      let audio = AVAudioApplication.shared
      do {
        try audio.setInputMuted(muted)
      } catch {
        NSLog("Hark: could not change input mute state: %@", error.localizedDescription)
      }
      return audio.isInputMuted
    }

    OnStartObserving("onInputMute") { [weak self] in
      guard #available(iOS 17.0, *), let self, self.muteObserver == nil else { return }
      self.muteObserver = NotificationCenter.default.addObserver(
        forName: AVAudioApplication.inputMuteStateChangeNotification, object: nil, queue: .main
      ) { [weak self] _ in
        self?.sendEvent("onInputMute")
      }
    }
    OnStopObserving("onInputMute") { [weak self] in self?.stopMuteObservation() }
    OnDestroy { [weak self] in self?.stopMuteObservation() }

    /// Milliseconds since the pending tap, which this call consumes; nil when there is none.
    AsyncFunction("takeRequestAge") { () -> Double? in
      guard let at = requestedAt else { return nil }
      requestedAt = nil
      return (ProcessInfo.processInfo.systemUptime - at) * 1000
    }.runOnQueue(.main)

    OnStartObserving(onStartCall) {
      DispatchQueue.main.async {
        onRequest = { [weak self] in self?.sendEvent(onStartCall) }
      }
    }

    OnStopObserving(onStartCall) {
      DispatchQueue.main.async { onRequest = nil }
    }
  }
}
