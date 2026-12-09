import Foundation

// The gateway's JSON, as packages/core/src/wire.ts defines it, for the parts the watch shows.

public enum CardStatus: String, Decodable, Equatable {
  case running
  case needsInput = "needs_input"
  case needsApproval = "needs_approval"
  case completed
  case failed
  case interrupted

  /// A status a newer gateway added shows as "running" rather than breaking the list.
  public init(from decoder: Decoder) throws {
    let raw = try decoder.singleValueContainer().decode(String.self)
    self = CardStatus(rawValue: raw) ?? .running
  }
}

public struct ThreadCard: Decodable, Equatable, Identifiable {
  public let threadId: String
  public let title: String
  public let project: String?
  public let status: CardStatus
  public let updatedAt: String

  public var id: String { threadId }

  public init(threadId: String, title: String, project: String?, status: CardStatus, updatedAt: String) {
    self.threadId = threadId
    self.title = title
    self.project = project
    self.status = status
    self.updatedAt = updatedAt
  }
}

public struct InboxItem: Decodable, Equatable, Identifiable {
  public let at: String
  public let text: String

  public var id: String { at + text }

  public init(at: String, text: String) {
    self.at = at
    self.text = text
  }
}

/// Who runs the gateway decides how its errors are worded (see `Audience`).
public enum GatewayHost: String, Decodable, Equatable {
  case app
  case cli
}

public struct GatewaySnapshot: Decodable, Equatable {
  public struct Environment: Decodable, Equatable {
    public let signedIn: Bool
  }

  public let host: GatewayHost?
  public let environment: Environment
  public let voiceConfigured: Bool
  public let threads: [ThreadCard]
  public let inbox: [InboxItem]
}

public struct TurnResponse: Decodable, Equatable {
  public struct Audio: Decodable, Equatable {
    public let mime: String
    public let base64: String
  }

  public let turnId: String
  /// The user's words: the transcription, or the text that was sent.
  public let transcript: String
  public let reply: String
  /// Nil when the reply is not spoken, or when it comes separately (through the iPhone).
  public let audio: Audio?
  public let threads: [ThreadCard]
  public let inbox: [InboxItem]
}

public struct Health: Decodable, Equatable {
  public let ok: Bool
  public let host: GatewayHost?
}

public struct ErrorBody: Decodable {
  public struct Detail: Decodable {
    public let code: String
    public let message: String
    /// Only on the `network` errors the watch and the iPhone write themselves.
    public let neverSent: Bool?
  }

  public let error: Detail
}

public struct CallCreated: Decodable, Equatable {
  public let callId: String
}

/// `GET /v1/events` and the call stream's hub frames.
public enum HubEvent: Equatable {
  case call(callId: String?, state: String, reason: String?)
  case tool(name: String, state: String)
  case notice(level: String, text: String, code: String?)
  case other

  public init(json: [String: Any]) {
    switch json["type"] as? String {
    case "call":
      self = .call(
        callId: json["callId"] as? String, state: json["state"] as? String ?? "",
        reason: json["reason"] as? String)
    case "tool":
      self = .tool(name: json["name"] as? String ?? "", state: json["state"] as? String ?? "")
    case "notice":
      self = .notice(
        level: json["level"] as? String ?? "info", text: json["text"] as? String ?? "",
        code: json["code"] as? String)
    default:
      self = .other
    }
  }
}
