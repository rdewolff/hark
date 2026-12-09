import Foundation

/// Time for the call's state: real on the watch, virtual in tests.
public protocol CallClock: AnyObject {
  /// Seconds, from any fixed origin.
  var now: TimeInterval { get }
  func after(_ seconds: TimeInterval, _ action: @escaping () -> Void) -> CallTimer
}

public protocol CallTimer {
  func cancel()
}

/// The main queue's clock.
public final class DispatchCallClock: CallClock {
  public init() {}

  public var now: TimeInterval { ProcessInfo.processInfo.systemUptime }

  public func after(_ seconds: TimeInterval, _ action: @escaping () -> Void) -> CallTimer {
    let item = DispatchWorkItem(block: action)
    DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: item)
    return item
  }
}

extension DispatchWorkItem: CallTimer {}

public enum CaptionRole: String, Equatable {
  case user, assistant
}

/// What the call screen shows, as `CallEvent` in packages/core/src/call.ts.
public enum CallEvent: Equatable {
  case phase(CallPhase, reason: String?)
  case caption(role: CaptionRole, text: String, final: Bool)
}

/// Turns session events into one phase and captions per speaker: a port of `CallStateMachine` in
/// packages/core/src/call.ts, timings included, so the watch's call reads like the phone's.
public final class CallStateMachine {
  static let speakingHold: TimeInterval = 0.7
  static let workingHold: TimeInterval = 1.5
  /// No T3 tool call runs this long (the gateway times them out at 30 s).
  static let toolsQuiet: TimeInterval = 45

  public private(set) var phase: CallPhase = .connecting
  public private(set) var started = false

  private var ready: CallPhase = .standby
  private var speakingUntil: TimeInterval = 0
  private var working: Set<String> = []
  private var tools = 0
  private var toolsTimer: CallTimer?
  private var closed = false
  private var captionRole: CaptionRole?
  private var captionText = ""
  private var timer: CallTimer?
  private var releases: [String: CallTimer] = [:]

  private let emit: (CallEvent) -> Void
  private let clock: CallClock

  public init(clock: CallClock, emit: @escaping (CallEvent) -> Void) {
    self.clock = clock
    self.emit = emit
  }

  public func handle(_ event: [String: Any]) {
    guard !closed else { return }
    switch event["type"] as? String {
    case "session.started":
      started = true
    case "session.resumed":
      ready = .listening
    case "session.paused":
      ready = .standby
    case "session.input_transcript.delta":
      ready = .listening
      caption(.user, event["delta"] as? String ?? "")
    case "session.output_transcript.delta":
      ready = .listening
      speakingUntil = clock.now + CallStateMachine.speakingHold
      caption(.assistant, event["delta"] as? String ?? "")
      schedule(CallStateMachine.speakingHold + 0.01)
    case "session.delegation.created":
      if let id = (event["delegation"] as? [String: Any])?["id"] as? String, !id.isEmpty { busy(id) }
    case "response.event":
      let inner = (event["event"] as? [String: Any])?["type"] as? String
      let id = event["delegation_id"] as? String ?? ""
      if inner == "response.created" {
        busy(id)
      } else if let inner, ["completed", "done", "failed", "incomplete", "cancelled"].map({ "response.\($0)" }).contains(inner) {
        release(id)
      }
    default:
      return
    }
    update()
  }

  /// Tool activity reported by the gateway also counts as working. A missed "done" must not leave
  /// the call looking busy, so the count resets after a quiet spell.
  public func tool(_ state: String) {
    tools = max(0, tools + (state == "running" ? 1 : -1))
    toolsTimer?.cancel()
    toolsTimer =
      tools > 0
      ? clock.after(CallStateMachine.toolsQuiet) { [weak self] in
        self?.tools = 0
        self?.update()
      } : nil
    update()
  }

  public func close(_ reason: String?) {
    guard !closed else { return }
    closed = true
    timer?.cancel()
    for release in releases.values { release.cancel() }
    toolsTimer?.cancel()
    phase = .closed
    emit(.phase(.closed, reason: reason))
  }

  private func busy(_ id: String) {
    releases.removeValue(forKey: id)?.cancel()
    working.insert(id)
  }

  /// A finished response may be followed by its continuation, so leaving "working" waits a moment.
  private func release(_ id: String) {
    releases.removeValue(forKey: id)?.cancel()
    releases[id] = clock.after(CallStateMachine.workingHold) { [weak self] in
      guard let self else { return }
      self.releases[id] = nil
      self.working.remove(id)
      self.update()
    }
  }

  private func caption(_ role: CaptionRole, _ delta: String) {
    if captionRole != role {
      if let previous = captionRole, !captionText.trimmed.isEmpty {
        emit(.caption(role: previous, text: captionText.trimmed, final: true))
      }
      captionRole = role
      captionText = ""
    }
    captionText += delta
    emit(.caption(role: role, text: captionText.trimmed, final: false))
  }

  private func schedule(_ seconds: TimeInterval) {
    timer?.cancel()
    timer = clock.after(seconds) { [weak self] in self?.update() }
  }

  private func update() {
    guard !closed else { return }
    let next: CallPhase
    if !started {
      next = .connecting
    } else if clock.now < speakingUntil {
      next = .speaking
    } else if !working.isEmpty || tools > 0 {
      next = .working
    } else {
      next = ready
    }
    if next != phase {
      phase = next
      emit(.phase(next, reason: nil))
    }
  }
}

extension String {
  fileprivate var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
}
