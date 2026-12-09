import Foundation
import WatchConnectivity

/// WatchConnectivity on the watch: requests to Hark on the iPhone, its answers back, and its
/// application context: whether it is paired, the gateway's address and the pairing's id.
///
/// WatchConnectivity stores the last context received in a plain file in this app's container, so
/// the context never holds the token: the watch asks for that by message (`WatchPairing`).
@MainActor
final class PhoneLink: NSObject, PhoneChannel {
  /// The latest context: the stored one at activation, then each new one.
  var onContext: ((LinkContext) -> Void)?
  var onMessage: ((LinkMessage) -> Void)?
  var onAudioFile: ((String, Data, String) -> Void)?

  private var activated = false
  private var waiting: [CheckedContinuation<Void, Never>] = []

  func activate() {
    guard WCSession.isSupported() else { return }
    WCSession.default.delegate = self
    WCSession.default.activate()
  }

  func send(_ message: LinkMessage) async throws -> LinkAck {
    await activation()
    let session = WCSession.default
    // Reachable means the iPhone is connected; its app does not need to be running; this message
    // launches it in the background.
    guard session.activationState == .activated, session.isReachable else {
      throw Problem.phoneUnreachable
    }
    return try await withCheckedThrowingContinuation { continuation in
      session.sendMessage(
        message.dictionary,
        replyHandler: { reply in
          continuation.resume(returning: LinkAck(reply) ?? .refused(.malformed))
        },
        errorHandler: { _ in continuation.resume(throwing: Problem.phoneUnreachable) })
    }
  }

  /// Activation done, so the last context has been read.
  func ready() async {
    await activation()
  }

  /// Waits at most 5 seconds: a session that never reports its activation fails its messages
  /// instead of holding them.
  private func activation() async {
    guard !activated, WCSession.isSupported() else { return }
    await withCheckedContinuation { continuation in
      waiting.append(continuation)
      Task { @MainActor in
        try? await Task.sleep(for: .seconds(5))
        self.release()
      }
    }
  }

  private func release() {
    let waiting = self.waiting
    self.waiting = []
    for continuation in waiting { continuation.resume() }
  }

  private func didActivate(context: [String: Any]) {
    activated = true
    // The context first: what waited for activation needs the pairing.
    if let context = LinkContext(context) { onContext?(context) }
    release()
  }
}

extension PhoneLink: WCSessionDelegate {
  nonisolated func session(
    _ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?
  ) {
    let context = session.receivedApplicationContext
    Task { @MainActor in self.didActivate(context: context) }
  }

  nonisolated func session(_ session: WCSession, didReceiveApplicationContext context: [String: Any]) {
    Task { @MainActor in
      if let context = LinkContext(context) { self.onContext?(context) }
    }
  }

  nonisolated func session(
    _ session: WCSession, didReceiveMessage message: [String: Any],
    replyHandler: @escaping ([String: Any]) -> Void
  ) {
    Task { @MainActor in
      if let message = LinkMessage(message) { self.onMessage?(message) }
      // The answer tells the iPhone this part arrived.
      replyHandler([:])
    }
  }

  nonisolated func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
    Task { @MainActor in
      if let message = LinkMessage(message) { self.onMessage?(message) }
    }
  }

  /// Answers the iPhone queued while this app was not running.
  nonisolated func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any] = [:]) {
    Task { @MainActor in
      if let message = LinkMessage(userInfo) { self.onMessage?(message) }
    }
  }

  /// A spoken reply queued as a file. The file is deleted when this returns, so it is read now.
  nonisolated func session(_ session: WCSession, didReceive file: WCSessionFile) {
    guard let meta = LinkAudioFile.read(file.metadata),
      let data = try? Data(contentsOf: file.fileURL)
    else { return }
    Task { @MainActor in self.onAudioFile?(meta.id, data, meta.mime) }
  }
}
