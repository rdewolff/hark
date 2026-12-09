import Foundation

// What Hark on the iPhone and Hark on the Apple Watch say to each other over WatchConnectivity.
// This one file is compiled into both apps: the watch target links it from here
// (targets/watch/Core/WatchLink.swift is a symbolic link to this file).
//
// The watch asks the iPhone to run one of three gateway requests for it: the state, a turn, or
// clearing the inbox. The iPhone answers each message at once (the answer only says whether it took
// it), runs the request with its own pairing, and sends the gateway's answer back in messages of
// its own. A watch that is no longer reachable gets the answer queued instead, and reads it the
// next time it runs. WatchConnectivity refuses a message much over 64 KB, so anything bigger (a
// long recording, the spoken reply, a long thread list) travels in parts.

public enum WatchLink {
  /// A message of another version is refused rather than misread: during an update the iPhone app
  /// and the watch app can briefly run different builds.
  public static let version = 1

  /// The most raw bytes one message carries.
  public static let partSize = 40_000

  /// The JSON a gateway request that got no answer stands for, shaped like the gateway's own
  /// errors. `neverSent` says the request provably never reached the gateway, so sending it again
  /// cannot run it twice.
  public static func networkError(_ reason: String, neverSent: Bool) -> Data {
    let error: [String: Any] = ["error": ["code": "network", "message": reason, "neverSent": neverSent]]
    return (try? JSONSerialization.data(withJSONObject: error)) ?? Data()
  }

  /// URLSession failures that happen before a request can reach the server.
  public static func neverSent(_ error: Error) -> Bool {
    guard let code = (error as? URLError)?.code else { return false }
    let before: Set<URLError.Code> = [
      .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed, .notConnectedToInternet,
      .secureConnectionFailed, .serverCertificateUntrusted, .serverCertificateHasBadDate,
      .serverCertificateNotYetValid, .serverCertificateHasUnknownRoot, .clientCertificateRejected,
      .appTransportSecurityRequiresSecureConnection, .internationalRoamingOff, .dataNotAllowed,
      .callIsActive, .badURL, .unsupportedURL,
    ]
    return before.contains(code)
  }

  /// Splits data into parts of at most `partSize` bytes; empty data is one empty part.
  public static func split(_ data: Data) -> [Data] {
    guard !data.isEmpty else { return [Data()] }
    return stride(from: 0, to: data.count, by: partSize).map { start in
      data.subdata(in: start..<min(start + partSize, data.count))
    }
  }
}

/// The gateway requests the iPhone runs for the watch. Nothing else can be asked of it.
public enum LinkRoute: String, Equatable {
  /// `GET /v1/state`
  case state
  /// `POST /v1/turns`
  case turn
  /// `DELETE /v1/inbox`
  case clearInbox
}

public struct LinkRequest: Equatable {
  public var id: String
  public var route: LinkRoute
  /// A typed turn.
  public var text: String?
  /// A recorded turn: the recording's content type. Its bytes were sent first, as `upload` parts.
  public var mime: String?
  public var uploadParts: Int
  /// Turns only: the gateway also speaks the reply.
  public var speak: Bool

  public init(
    id: String, route: LinkRoute, text: String? = nil, mime: String? = nil, uploadParts: Int = 0,
    speak: Bool = false
  ) {
    self.id = id
    self.route = route
    self.text = text
    self.mime = mime
    self.uploadParts = uploadParts
    self.speak = speak
  }
}

public struct LinkResult: Equatable {
  public var id: String
  /// The gateway's HTTP status; 0 when the iPhone could not reach the gateway (the body then holds
  /// a `network` error).
  public var status: Int
  /// The gateway's JSON answer when it fits in this message, else nil and `bodyParts` follow.
  public var body: Data?
  public var bodyParts: Int
  /// The spoken reply of a turn, taken out of the JSON: this many `audio` parts follow (or one
  /// queued file).
  public var audioParts: Int
  public var audioMime: String?

  public init(
    id: String, status: Int, body: Data?, bodyParts: Int = 0, audioParts: Int = 0,
    audioMime: String? = nil
  ) {
    self.id = id
    self.status = status
    self.body = body
    self.bodyParts = bodyParts
    self.audioParts = audioParts
    self.audioMime = audioMime
  }
}

public enum PartKind: String, Equatable {
  case body
  case audio
}

public enum LinkMessage: Equatable {
  /// Watch → iPhone: run this request.
  case request(LinkRequest)
  /// Watch → iPhone: one part of a recording, sent before its request.
  case upload(id: String, index: Int, data: Data)
  /// Watch → iPhone: is the answer ready? Also keeps the iPhone app awake while a turn runs.
  case poll(id: String)
  /// iPhone → watch: the gateway's answer.
  case result(LinkResult)
  /// iPhone → watch: one part of an answer.
  case part(id: String, kind: PartKind, index: Int, data: Data)

  private enum Op: String {
    case request, upload, poll, result, part
  }

  public var dictionary: [String: Any] {
    var out: [String: Any] = ["v": WatchLink.version]
    switch self {
    case .request(let request):
      out["op"] = Op.request.rawValue
      out["id"] = request.id
      out["route"] = request.route.rawValue
      out["speak"] = request.speak
      out["uploadParts"] = request.uploadParts
      if let text = request.text { out["text"] = text }
      if let mime = request.mime { out["mime"] = mime }
    case .upload(let id, let index, let data):
      out["op"] = Op.upload.rawValue
      out["id"] = id
      out["index"] = index
      out["data"] = data
    case .poll(let id):
      out["op"] = Op.poll.rawValue
      out["id"] = id
    case .result(let result):
      out["op"] = Op.result.rawValue
      out["id"] = result.id
      out["status"] = result.status
      out["bodyParts"] = result.bodyParts
      out["audioParts"] = result.audioParts
      if let body = result.body { out["body"] = body }
      if let mime = result.audioMime { out["audioMime"] = mime }
    case .part(let id, let kind, let index, let data):
      out["op"] = Op.part.rawValue
      out["id"] = id
      out["kind"] = kind.rawValue
      out["index"] = index
      out["data"] = data
    }
    return out
  }

  /// Nil for anything that is not a well-formed message of this version.
  public init?(_ dictionary: [String: Any]) {
    guard LinkMessage.isCurrent(dictionary),
      let op = (dictionary["op"] as? String).flatMap(Op.init(rawValue:)),
      let id = dictionary["id"] as? String, !id.isEmpty
    else { return nil }
    switch op {
    case .request:
      guard let route = (dictionary["route"] as? String).flatMap(LinkRoute.init(rawValue:)),
        let parts = dictionary["uploadParts"] as? Int, parts >= 0
      else { return nil }
      self = .request(
        LinkRequest(
          id: id, route: route, text: dictionary["text"] as? String,
          mime: dictionary["mime"] as? String, uploadParts: parts,
          speak: dictionary["speak"] as? Bool ?? false))
    case .upload:
      guard let index = dictionary["index"] as? Int, index >= 0,
        let data = dictionary["data"] as? Data
      else { return nil }
      self = .upload(id: id, index: index, data: data)
    case .poll:
      self = .poll(id: id)
    case .result:
      guard let status = dictionary["status"] as? Int,
        let bodyParts = dictionary["bodyParts"] as? Int, bodyParts >= 0,
        let audioParts = dictionary["audioParts"] as? Int, audioParts >= 0
      else { return nil }
      self = .result(
        LinkResult(
          id: id, status: status, body: dictionary["body"] as? Data, bodyParts: bodyParts,
          audioParts: audioParts, audioMime: dictionary["audioMime"] as? String))
    case .part:
      guard let kind = (dictionary["kind"] as? String).flatMap(PartKind.init(rawValue:)),
        let index = dictionary["index"] as? Int, index >= 0,
        let data = dictionary["data"] as? Data
      else { return nil }
      self = .part(id: id, kind: kind, index: index, data: data)
    }
  }

  /// A message from the other app's build, when the two differ.
  public static func isOtherVersion(_ dictionary: [String: Any]) -> Bool {
    dictionary["op"] is String && !isCurrent(dictionary)
  }

  private static func isCurrent(_ dictionary: [String: Any]) -> Bool {
    (dictionary["v"] as? Int) == WatchLink.version
  }
}

/// The iPhone's immediate answer to a message from the watch.
public enum LinkAck: Equatable {
  /// Taken. For a request, the result follows in messages of its own.
  case accepted
  /// Not taken.
  case refused(LinkRefusal)
  /// The answer to `poll`.
  case pending(LinkPollState)

  public var dictionary: [String: Any] {
    switch self {
    case .accepted: return ["v": WatchLink.version, "ack": "accepted"]
    case .refused(let why): return ["v": WatchLink.version, "ack": "refused", "why": why.rawValue]
    case .pending(let state):
      return ["v": WatchLink.version, "ack": "pending", "state": state.rawValue]
    }
  }

  public init?(_ dictionary: [String: Any]) {
    guard (dictionary["v"] as? Int) == WatchLink.version else {
      self = .refused(.version)
      return
    }
    switch dictionary["ack"] as? String {
    case "accepted": self = .accepted
    case "refused":
      self = .refused((dictionary["why"] as? String).flatMap(LinkRefusal.init(rawValue:)) ?? .malformed)
    case "pending":
      guard let state = (dictionary["state"] as? String).flatMap(LinkPollState.init(rawValue:))
      else { return nil }
      self = .pending(state)
    default: return nil
    }
  }
}

public enum LinkRefusal: String, Equatable {
  /// Hark on the iPhone has no pairing.
  case unpaired
  /// The recording's parts did not all arrive.
  case incomplete
  /// The two apps run different builds.
  case version
  /// Not a message the iPhone understands.
  case malformed
}

public enum LinkPollState: String, Equatable {
  /// The gateway has not answered yet.
  case working
  /// The answer was sent; the iPhone sends it again now.
  case sent
  /// The iPhone does not know this request (its app was restarted in between).
  case unknown
}

/// The pairing the iPhone hands the watch by application context, so the watch can reach the
/// gateway by itself when its network allows. An empty context takes it back.
public struct LinkPairing: Equatable {
  public var baseUrl: String
  public var token: String

  public init(baseUrl: String, token: String) {
    self.baseUrl = baseUrl
    self.token = token
  }

  public static func context(_ pairing: LinkPairing?) -> [String: Any] {
    var out: [String: Any] = ["v": WatchLink.version]
    if let pairing {
      out["pairing"] = ["baseUrl": pairing.baseUrl, "token": pairing.token]
    }
    return out
  }

  /// `.some(nil)` is a context that says "not paired"; nil is a context this build cannot read.
  public static func from(context: [String: Any]) -> LinkPairing?? {
    guard (context["v"] as? Int) == WatchLink.version else { return nil }
    guard let pairing = context["pairing"] as? [String: Any] else { return .some(nil) }
    guard let baseUrl = pairing["baseUrl"] as? String, let token = pairing["token"] as? String,
      !baseUrl.isEmpty, !token.isEmpty
    else { return .some(nil) }
    return .some(LinkPairing(baseUrl: baseUrl, token: token))
  }
}

/// Metadata of a spoken reply sent as a queued file, when the watch was not reachable for parts.
public enum LinkAudioFile {
  public static func metadata(id: String, mime: String) -> [String: Any] {
    ["v": WatchLink.version, "op": "audioFile", "id": id, "mime": mime]
  }

  public static func read(_ metadata: [String: Any]?) -> (id: String, mime: String)? {
    guard let metadata, (metadata["v"] as? Int) == WatchLink.version,
      metadata["op"] as? String == "audioFile",
      let id = metadata["id"] as? String, let mime = metadata["mime"] as? String
    else { return nil }
    return (id, mime)
  }
}

/// Puts an answer back together on the watch, whatever order its parts arrive in and however
/// often (a poll can make the iPhone send an answer twice).
public struct LinkAssembler {
  public enum Event: Equatable {
    /// The gateway's status and JSON, complete; `audioToFollow` when a spoken reply comes with it
    /// (it may have arrived already).
    case body(id: String, status: Int, body: Data, audioToFollow: Bool)
    /// The spoken reply, complete.
    case audio(id: String, data: Data, mime: String)
  }

  private struct Pending {
    var head: LinkResult?
    var body: [Int: Data] = [:]
    var audio: [Int: Data] = [:]
    var bodyDone = false
    var audioDone = false
    var touched: Date
  }

  private var pending: [String: Pending] = [:]
  /// Answers already handed out; repeats of them are ignored.
  private var finished: [String: Date] = [:]

  public init() {}

  public mutating func accept(_ message: LinkMessage, now: Date = Date()) -> [Event] {
    switch message {
    case .result(let head):
      guard finished[head.id] == nil else { return [] }
      var entry = pending[head.id] ?? Pending(touched: now)
      entry.head = head
      entry.touched = now
      return settle(head.id, entry, now: now)
    case .part(let id, let kind, let index, let data):
      guard finished[id] == nil else { return [] }
      var entry = pending[id] ?? Pending(touched: now)
      if kind == .body { entry.body[index] = data } else { entry.audio[index] = data }
      entry.touched = now
      return settle(id, entry, now: now)
    default:
      return []
    }
  }

  /// The spoken reply as one queued file: it completes the audio whatever parts came before.
  public mutating func acceptAudioFile(id: String, data: Data, mime: String, now: Date = Date())
    -> [Event]
  {
    guard finished[id] == nil else { return [] }
    var entry = pending[id] ?? Pending(touched: now)
    guard !entry.audioDone else { return [] }
    entry.audioDone = true
    entry.touched = now
    pending[id] = entry
    let events: [Event] = [.audio(id: id, data: data, mime: mime)]
    return events + settle(id, entry, now: now)
  }

  /// Forgets an answer, so it is taken again when the same request is sent again.
  public mutating func forget(_ id: String) {
    pending[id] = nil
    finished[id] = nil
  }

  /// Forgets what is older than `age`, so a lost part cannot hold memory forever.
  public mutating func prune(olderThan age: TimeInterval, now: Date = Date()) {
    pending = pending.filter { now.timeIntervalSince($0.value.touched) < age }
    finished = finished.filter { now.timeIntervalSince($0.value) < age }
  }

  private mutating func settle(_ id: String, _ entry: Pending, now: Date) -> [Event] {
    var entry = entry
    var events: [Event] = []
    if let head = entry.head {
      if !entry.bodyDone, let body = head.body ?? joined(entry.body, count: head.bodyParts) {
        entry.bodyDone = true
        events.append(
          .body(id: id, status: head.status, body: body, audioToFollow: head.audioParts > 0))
      }
      if !entry.audioDone, head.audioParts > 0,
        let audio = joined(entry.audio, count: head.audioParts)
      {
        entry.audioDone = true
        events.append(.audio(id: id, data: audio, mime: head.audioMime ?? "audio/mpeg"))
      }
      if entry.bodyDone && (entry.audioDone || head.audioParts == 0) {
        pending[id] = nil
        finished[id] = now
        return events
      }
    }
    pending[id] = entry
    return events
  }

  private func joined(_ parts: [Int: Data], count: Int) -> Data? {
    guard count > 0, parts.count >= count else { return nil }
    var out = Data()
    for index in 0..<count {
      guard let part = parts[index] else { return nil }
      out.append(part)
    }
    return out
  }
}
