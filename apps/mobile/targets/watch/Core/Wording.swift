import Foundation

// User-facing words. Where the phone says the same thing, the text is packages/core's, word for
// word (src/messages.ts and src/labels.ts; a test checks they still match). Text in backticks is a
// command to run on the host and is shown in a fixed-width font.

/// Who reads the words: a phone or watch paired with a gateway that `hark serve` runs ("cli"),
/// or one that the desktop app runs ("app-remote"). Same as `audienceFor` in packages/core.
public enum Audience: Equatable {
  case cli
  case appRemote

  public init(host: GatewayHost?) {
    self = host == .app ? .appRemote : .cli
  }
}

/// A failed gateway request: the gateway's own code and message, or `network` with status 0 when
/// no answer came.
public struct GatewayError: Error, Equatable {
  public let code: String
  public let message: String
  public let status: Int
  /// A `network` error from before the request reached the gateway.
  public let neverSent: Bool

  public init(code: String, message: String, status: Int, neverSent: Bool = false) {
    self.code = code
    self.message = message
    self.status = status
    self.neverSent = neverSent
  }
}

/// Everything that can stop the watch, each with its sentence.
public enum Problem: Error, Equatable {
  case gateway(GatewayError)
  /// WatchConnectivity could not reach the iPhone.
  case phoneUnreachable
  /// Hark on the iPhone has no pairing (or has not handed it over yet).
  case notPaired
  /// The iPhone and watch apps are different builds.
  case versionMismatch
  case microphoneDenied
  case recordingFailed
  /// The iPhone took a request and no answer came back in time.
  case noAnswer
  /// The iPhone no longer knows a request it took (its app was restarted).
  case requestLost

  public func text(_ audience: Audience) -> String {
    switch self {
    case .gateway(let error): return Wording.describe(error, audience)
    case .phoneUnreachable:
      return "Can't reach your iPhone. Keep it nearby and open Hark on it, then try again."
    case .notPaired: return "Pair Hark on your iPhone and allow voice in Settings → Privacy."
    case .versionMismatch:
      return "Hark on your iPhone and on this watch don't match. Update both, then try again."
    case .microphoneDenied:
      return
        "Hark isn't allowed to use the microphone. Turn it on in Settings on this watch, under Privacy & Security."
    case .recordingFailed: return "The recording didn't work. Try again."
    case .noAnswer: return "No answer came back. Check Threads to see what happened."
    case .requestLost: return "Your iPhone lost this message. Check Threads to see what happened."
    }
  }

  /// What "Try again" does after a message failed this way. A message can start work in T3 Code,
  /// so it is offered only where sending it again cannot run it twice; anything less certain (a
  /// dropped connection, a failure halfway) is not offered.
  public var retry: Retry {
    switch self {
    case .phoneUnreachable: return .sameRequest
    case .recordingFailed: return .record
    case .gateway(let error):
      switch error.code {
      case "no_speech": return .record
      // The gateway, or the iPhone for it, answered: the message was never sent, or refused before
      // anything was done. Under its old id the iPhone would only repeat that answer.
      case "network": return error.neverSent ? .newRequest : .none
      case "openai_quota": return .newRequest
      default: return .none
      }
    default: return .none
    }
  }

  public enum Retry: Equatable {
    /// The same request again, under its id and through the iPhone only: it may have reached the
    /// iPhone, which runs an id once and keeps a turn's id for a day.
    case sameRequest
    /// The message again, as a new request.
    case newRequest
    /// Record a new message: nothing was heard in this one.
    case record
    case none
  }
}

public enum Wording {
  /// messages.ts `ERROR_TEXT`, for the two audiences a watch can be.
  static let errorText: [String: (cli: String, appRemote: String)] = [
    "openai_auth": (
      "OpenAI rejected the API key, or none is set. Run `hark login` on the host, or set OPENAI_API_KEY.",
      "OpenAI rejected the API key. Enter a working key in Hark on the computer."
    ),
    "t3_unreachable": (
      "T3 Code isn't reachable from the gateway. Check that T3 Code is running on the host.",
      "T3 Code isn't running on the computer."
    ),
    "t3_auth_expired": (
      "The gateway's T3 Code sign-in expired. Run `hark login` on the host.",
      "Hark's connection to T3 Code ended. Open Hark on the computer to reconnect."
    ),
    "network": (
      "Can't reach the Hark gateway. Check that `hark serve` is running and this device can reach it.",
      "Can't reach Hark on the computer. Check that Hark is open there."
    ),
  ]

  /// messages.ts `SAME_TEXT`.
  static let sameText: [String: String] = [
    "openai_quota":
      "OpenAI's rate limit or quota is reached. Try again later or check the API account's billing.",
    "gateway_down": "Hark isn't running its gateway right now.",
  ]

  /// The phone's text for a revoked pairing speaks of "this device"; on the watch the device to pair
  /// again is the iPhone.
  static let unpairedText = (
    cli: "Hark on your iPhone is no longer paired. Pair it again with a code from `hark pair`.",
    appRemote: "Hark on your iPhone is no longer paired. Pair it again from Hark on the computer."
  )

  /// Codes the phone app never sees: answers of `POST /v1/turns`.
  static let turnText: [String: String] = [
    "no_speech": "Hark didn't catch any words. Hold your watch closer and try again.",
    "turn_failed": "OpenAI couldn't answer this time. Try again in a moment.",
  ]

  /// What to tell the user for a failed gateway request (messages.ts `describeError`).
  public static func describe(_ error: GatewayError, _ audience: Audience) -> String {
    // The gateway itself could not reach something: its message says what.
    if error.code == "network" && error.status > 0 { return error.message }
    if let worded = errorText[error.code] {
      return audience == .cli ? worded.cli : worded.appRemote
    }
    if error.code == "unauthorized" {
      return audience == .cli ? unpairedText.cli : unpairedText.appRemote
    }
    if let same = sameText[error.code] ?? turnText[error.code] { return same }
    if error.code == "live_rejected" {
      return audience != .cli && error.message.range(of: "could not reach openai", options: .caseInsensitive) != nil
        ? "Can't reach OpenAI. Check the internet connection."
        : "OpenAI refused the voice session. \(error.message)"
    }
    return error.message
  }

  /// messages.ts `SETUP_NOTICES`: what the state says is missing on the gateway.
  public static func setupNotice(_ snapshot: GatewaySnapshot) -> String? {
    let audience = Audience(host: snapshot.host)
    if !snapshot.environment.signedIn {
      return audience == .cli
        ? "The gateway isn't signed in to T3 Code. Run `hark login` on the host."
        : "Hark isn't connected to T3 Code. Finish setting up Hark on the computer."
    }
    if !snapshot.voiceConfigured {
      return audience == .cli
        ? "The gateway has no OpenAI API key, so calls can't start. Run `hark login` on the host, or set OPENAI_API_KEY."
        : "Hark has no OpenAI key yet. Finish setting up Hark on the computer."
    }
    return nil
  }

  /// react.ts `CLOSE_MESSAGES`: why a call ended, for the reasons worth telling.
  static let closeMessages: [String: String] = [
    "replaced": "This call was replaced by a call from another device.",
    "revoked": "This device was unpaired, so the call ended.",
    "standby_timeout": "Hung up after a quiet while.",
    "max_duration": "Hung up at the call time limit.",
    "control_lost": "Lost the connection to T3 Code. Call again.",
    "connection_lost": "The connection dropped. Call again.",
    "connection_failed": "The connection failed. Check the network and call again.",
    "disconnected": "The connection dropped. Call again.",
    "t3_auth_expired": "T3 Code sign-in expired. Run `hark login` on the host.",
    "configuration_rejected": "OpenAI rejected the call setup. See the gateway log.",
    "content": "The call was ended by OpenAI's safety filter.",
    "expired": "The call reached OpenAI's session limit.",
  ]

  /// react.ts `closeMessage`.
  public static func closeMessage(_ reason: String, _ audience: Audience) -> String? {
    if audience == .appRemote {
      if reason == "t3_auth_expired" { return errorText["t3_auth_expired"]!.appRemote }
      if reason == "configuration_rejected" {
        return "OpenAI rejected the call setup. See the log in Hark on the computer."
      }
    }
    return closeMessages[reason]
  }
}

// labels.ts

public enum CallPhase: String, Equatable {
  case connecting, standby, listening, speaking, working, closed
}

public enum Labels {
  public static func status(_ status: CardStatus) -> String {
    switch status {
    case .running: return "Working"
    case .needsInput: return "Awaiting Input"
    case .needsApproval: return "Pending Approval"
    case .completed: return "Completed"
    case .failed: return "Failed"
    case .interrupted: return "Stopped"
    }
  }

  public static func phase(_ phase: CallPhase) -> String {
    switch phase {
    case .connecting: return "Connecting"
    case .standby, .listening: return "Listening"
    case .speaking: return "Speaking"
    case .working: return "Working in T3 Code"
    case .closed: return "Call ended"
    }
  }

  static let toolLabels: [String: String] = [
    "t3_thread_launch": "Starting a thread",
    "t3_thread_send": "Messaging a thread",
    "t3_thread_read": "Reading a thread",
    "t3_thread_list": "Checking threads",
    "t3_thread_search": "Searching threads",
    "t3_thread_interrupt": "Stopping a thread",
    "t3_queue": "Updating the queue",
    "t3_pending_request": "Answering a question",
    "t3_thread_configure": "Changing the model",
    "t3_project_list": "Checking projects",
    "orchestrator_capabilities": "Checking models",
    "end_call": "Hanging up",
  ]

  public static func tool(_ name: String) -> String {
    if let label = toolLabels[name] { return label }
    if name.hasPrefix("pull_request") || name.hasPrefix("ci_") { return "Working on a pull request" }
    if name.contains("issue") { return "Working on an issue" }
    if name.contains("schedule") { return "Working on a schedule" }
    if name.hasPrefix("t3_project") { return "Working on a project" }
    return "Working in T3 Code"
  }

  private static let iso: ISO8601DateFormatter = {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter
  }()
  private static let isoWhole = ISO8601DateFormatter()

  public static func relativeTime(_ isoDate: String, now: Date = Date()) -> String {
    guard let date = iso.date(from: isoDate) ?? isoWhole.date(from: isoDate) else { return "" }
    let seconds = max(0, (now.timeIntervalSince(date)).rounded())
    if seconds < 45 { return "just now" }
    let minutes = (seconds / 60).rounded()
    if minutes < 60 { return "\(Int(minutes))m ago" }
    let hours = (minutes / 60).rounded()
    if hours < 24 { return "\(Int(hours))h ago" }
    return "\(Int((hours / 24).rounded()))d ago"
  }
}
