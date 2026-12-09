import Foundation

/// The turns the relay started for the watch, by request id, kept on disk for a day. An answer is
/// kept only 10 minutes and only while the app runs (`RelayEngine.keepFor`); without this, the same
/// request sent again after that would run its turn a second time, and a turn can start work in
/// T3 Code.
public final class TurnLedger {
  public static let keepFor: TimeInterval = 24 * 60 * 60

  private let file: URL?
  private let now: () -> Date
  private var started: [String: Date] = [:]
  /// False while the file exists but cannot be read: before the first unlock after a restart.
  private var loaded = false

  /// Without a file, the ledger lasts as long as this object.
  public init(file: URL?, now: @escaping () -> Date = Date.init) {
    self.file = file
    self.now = now
    load()
  }

  /// Whether a turn with this id was started here in the last day. A ledger that cannot be read
  /// yet answers yes: refusing a turn is safe, running one twice is not.
  public func contains(_ id: String) -> Bool {
    load()
    guard loaded else { return true }
    guard let at = started[id] else { return false }
    return now().timeIntervalSince(at) < TurnLedger.keepFor
  }

  /// Recorded before the turn goes to the gateway.
  public func add(_ id: String) {
    let now = now()
    started = started.filter { now.timeIntervalSince($0.value) < TurnLedger.keepFor }
    started[id] = now
    guard let file,
      let data = try? JSONSerialization.data(withJSONObject: started.mapValues(\.timeIntervalSince1970))
    else { return }
    try? FileManager.default.createDirectory(
      at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
    // Readable with the phone locked, as the relay must be, once it was unlocked after a restart.
    try? data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
  }

  private func load() {
    guard !loaded else { return }
    guard let file else {
      loaded = true
      return
    }
    let data: Data
    do {
      data = try Data(contentsOf: file)
    } catch let error as CocoaError where error.code == .fileReadNoSuchFile {
      loaded = true
      return
    } catch {
      return
    }
    let saved = (try? JSONSerialization.jsonObject(with: data)) as? [String: Double] ?? [:]
    started.merge(saved.mapValues(Date.init(timeIntervalSince1970:))) { kept, _ in kept }
    loaded = true
  }
}
