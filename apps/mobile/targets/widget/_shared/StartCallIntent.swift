import AppIntents
import Foundation

/// What a tap on the widget runs. This file is compiled into the app and into the widget
/// extension: the widget names the intent, and because it opens the app, iOS runs `perform()`
/// inside the app's process.
///
/// It is the only way a call starts without the Call button, so it has to be something no other
/// app or web page can produce. iOS runs an App Intent only for the app that declares it, from
/// that app's own widgets or from Shortcuts; `isDiscoverable = false` keeps it out of Shortcuts,
/// Siri and Spotlight, where an automation could run it with nobody tapping. The hand-over is a
/// notification on the app's own NotificationCenter (see modules/hark-trigger), in memory only.
/// The URL scheme is not involved: `hark://call` only ever shows the app.
@available(iOS 17.0, *)
struct StartCallIntent: AppIntent {
  static let title: LocalizedStringResource = "Start a call"
  static let description = IntentDescription("Opens Hark and starts a voice call.")
  static let isDiscoverable = false
  static let openAppWhenRun = true
  /// From the Lock Screen, the phone is unlocked first.
  static let authenticationPolicy = IntentAuthenticationPolicy.requiresAuthentication

  /// iOS 26 replaced `openAppWhenRun`.
  @available(iOS 26.0, *)
  static var supportedModes: IntentModes { .foreground }

  @MainActor
  func perform() async throws -> some IntentResult {
    NotificationCenter.default.post(name: Notification.Name("dev.hark.voice.startCall"), object: nil)
    return .result()
  }
}
