import Foundation
import UIKit
import WatchConnectivity

/// Answers Hark on the Apple Watch. A watch usually cannot reach the gateway (it is not on the
/// tailnet), so it asks the iPhone, and this runs the request with the iPhone's pairing. It is
/// native and does not wait for JavaScript: WatchConnectivity launches the app in the background,
/// with no window scene, and Expo starts React Native only from the scene delegate.
///
/// Everything here runs on `queue`, which is also where `RelayEngine` is called.
final class WatchRelay: NSObject {
  static let shared = WatchRelay()

  private let queue = DispatchQueue(label: "dev.hark.voice.watch-relay")
  /// No cache, no cookies: recordings and answers stay in memory.
  private let http = URLSession(configuration: .ephemeral)
  /// Tells the gateway's log that a request came from the relay, not from the phone app itself.
  private let userAgent =
    "HarkRelay/\(Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "0")"
  private var pairing: RelayEngine.Pairing?
  private var started = false
  private var backgroundTask: UIBackgroundTaskIdentifier = .invalid
  private lazy var engine = RelayEngine(
    gateway: self, outbox: self,
    pairing: { [unowned self] in
      // Before the first unlock after a restart the Keychain cannot be read; look again later.
      if self.pairing == nil { self.pairing = PairingKeychain.load() }
      return self.pairing
    },
    ledger: TurnLedger(
      file: FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?
        .appendingPathComponent("HarkWatchRelay/turns.json")),
    onBusy: { [weak self] busy in self?.holdBackgroundTask(busy) })

  /// From `didFinishLaunching`, so a message that launched the app is answered.
  func start() {
    guard WCSession.isSupported() else { return }
    let first = queue.sync { () -> Bool in
      guard !started else { return false }
      started = true
      pairing = PairingKeychain.load()
      return true
    }
    guard first else { return }
    WCSession.default.delegate = self
    WCSession.default.activate()
  }

  /// JavaScript hands over the pairing when it loads or changes it (`clearPairing` once the app is
  /// unpaired). The same address and token keep their pairing id, so the watch keeps its token.
  func setPairing(baseUrl: String, token: String) {
    queue.async {
      let current = self.pairing ?? PairingKeychain.load()
      let next = RelayEngine.Pairing.handedOver(baseUrl: baseUrl, token: token, current: current)
      if next != current { PairingKeychain.save(next) }
      self.pairing = next
      self.shareWithWatch()
    }
  }

  /// Deletes the Keychain copy even when it was never read into memory (a launch before the first
  /// unlock).
  func clearPairing() {
    queue.async {
      PairingKeychain.save(nil)
      self.pairing = nil
      self.shareWithWatch()
    }
  }

  /// The watch learns by application context whether the iPhone is paired, the gateway's address
  /// and the pairing's id; it asks for the token by message (`LinkMessage.token`), because
  /// WatchConnectivity writes the context to a plain file on both devices. Sent only when it
  /// differs from the last one sent.
  private func shareWithWatch() {
    let session = WCSession.default
    guard session.activationState == .activated, session.isPaired, session.isWatchAppInstalled
    else { return }
    let context = RelayEngine.context(for: pairing)
    guard !(session.applicationContext as NSDictionary).isEqual(to: context) else { return }
    try? session.updateApplicationContext(context)
  }

  private func holdBackgroundTask(_ busy: Bool) {
    DispatchQueue.main.async {
      if busy, self.backgroundTask == .invalid {
        // Time is up: iOS suspends the app, and the request with it. If its connection survives
        // until the app runs again (a poll from the watch wakes it), the answer still goes out;
        // otherwise the watch hears that the gateway could not be reached.
        self.backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "Hark watch relay") {
          self.endBackgroundTask()
        }
      } else if !busy {
        self.endBackgroundTask()
      }
    }
  }

  private func endBackgroundTask() {
    guard backgroundTask != .invalid else { return }
    UIApplication.shared.endBackgroundTask(backgroundTask)
    backgroundTask = .invalid
  }
}

extension WatchRelay: WCSessionDelegate {
  func session(
    _ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?
  ) {
    queue.async { self.shareWithWatch() }
  }

  func sessionWatchStateDidChange(_ session: WCSession) {
    // The watch app was just installed, or another watch was paired.
    queue.async { self.shareWithWatch() }
  }

  func sessionDidBecomeInactive(_ session: WCSession) {}

  func sessionDidDeactivate(_ session: WCSession) {
    // The user switched to another watch: activate again to talk to it.
    WCSession.default.activate()
  }

  func session(
    _ session: WCSession, didReceiveMessage message: [String: Any],
    replyHandler: @escaping ([String: Any]) -> Void
  ) {
    queue.async { replyHandler(self.engine.handle(message)) }
  }

  func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
    queue.async { _ = self.engine.handle(message) }
  }

  func session(_ session: WCSession, didFinish fileTransfer: WCSessionFileTransfer, error: Error?) {
    try? FileManager.default.removeItem(at: fileTransfer.file.fileURL)
  }
}

extension WatchRelay: RelayEngine.Gateway {
  func send(
    _ request: RelayEngine.HTTPRequest, completion: @escaping (RelayEngine.HTTPResponse) -> Void
  ) {
    var urlRequest = URLRequest(url: request.url, timeoutInterval: request.timeout)
    urlRequest.httpMethod = request.method
    urlRequest.httpBody = request.body
    urlRequest.setValue(userAgent, forHTTPHeaderField: "user-agent")
    for (name, value) in request.headers { urlRequest.setValue(value, forHTTPHeaderField: name) }
    http.dataTask(with: urlRequest) { data, response, error in
      let answer =
        (response as? HTTPURLResponse).map {
          RelayEngine.HTTPResponse(status: $0.statusCode, body: data ?? Data())
        }
        ?? .unreachable(
          error?.localizedDescription ?? "No answer from the gateway.",
          neverSent: error.map(WatchLink.neverSent) ?? false)
      self.queue.async { completion(answer) }
    }.resume()
  }
}

extension WatchRelay: RelayEngine.Outbox {
  var isReachable: Bool { WCSession.default.isReachable }

  /// Gives up after 15 seconds: WatchConnectivity has been seen to call neither handler, and an
  /// answer that waits forever is never queued either.
  func send(_ message: [String: Any], completion: @escaping (Bool) -> Void) {
    var done = false
    let finish = { (delivered: Bool) in
      self.queue.async {
        guard !done else { return }
        done = true
        completion(delivered)
      }
    }
    WCSession.default.sendMessage(
      message, replyHandler: { _ in finish(true) }, errorHandler: { _ in finish(false) })
    queue.asyncAfter(deadline: .now() + 15) { finish(false) }
  }

  func enqueue(_ message: [String: Any]) {
    guard canQueue else { return }
    WCSession.default.transferUserInfo(message)
  }

  func enqueueFile(_ data: Data, metadata: [String: Any]) {
    guard canQueue else { return }
    // A file transfer needs a file. It is removed once the transfer is over (see above).
    let url = FileManager.default.temporaryDirectory
      .appendingPathComponent("hark-reply-\(UUID().uuidString)")
    do {
      try data.write(to: url, options: [.completeFileProtectionUntilFirstUserAuthentication])
      WCSession.default.transferFile(url, metadata: metadata)
    } catch {
      try? FileManager.default.removeItem(at: url)
    }
  }

  /// Only the session's own state: `isWatchAppInstalled` can read false for a moment while the
  /// watch refreshes its list of apps, and a reply dropped then would never arrive.
  private var canQueue: Bool {
    WCSession.default.activationState == .activated
  }
}
