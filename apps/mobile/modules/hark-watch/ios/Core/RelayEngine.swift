import Foundation

/// The iPhone's side of the watch relay, without WatchConnectivity or UIKit so it can be tested:
/// it takes the watch's messages, runs the gateway requests they ask for with the iPhone's
/// pairing, and hands the answers to an outbox.
///
/// It runs with no JavaScript (WatchConnectivity often launches the app in the background, where
/// React Native does not start) and must be called on one serial queue.
public final class RelayEngine {
  public struct Pairing: Equatable {
    public let baseUrl: String
    public let token: String
    /// Random and new with every pairing: the watch drops its copy of the token when it changes.
    public let pairingId: String

    public init(baseUrl: String, token: String, pairingId: String) {
      self.baseUrl = baseUrl
      self.token = token
      self.pairingId = pairingId
    }

    /// The pairing JavaScript hands over, under the current id while it is the same pairing.
    public static func handedOver(
      baseUrl: String, token: String, current: Pairing?, makeId: () -> String = { UUID().uuidString }
    ) -> Pairing {
      if let current, current.baseUrl == baseUrl, current.token == token { return current }
      return Pairing(baseUrl: baseUrl, token: token, pairingId: makeId())
    }
  }

  /// The application context for the watch, which never holds the token (see `LinkContext`).
  public static func context(for pairing: Pairing?) -> [String: Any] {
    let context = pairing.map { LinkContext.paired(baseUrl: $0.baseUrl, pairingId: $0.pairingId) }
    return (context ?? .unpaired).dictionary
  }

  public struct HTTPRequest: Equatable {
    public var method: String
    public var url: URL
    public var headers: [String: String]
    public var body: Data?
    public var timeout: TimeInterval
  }

  public struct HTTPResponse: Equatable {
    /// 0 when no answer came (the body then says why, as a gateway-style `network` error).
    public var status: Int
    public var body: Data

    public init(status: Int, body: Data) {
      self.status = status
      self.body = body
    }

    public static func unreachable(_ reason: String, neverSent: Bool) -> HTTPResponse {
      HTTPResponse(status: 0, body: WatchLink.networkError(reason, neverSent: neverSent))
    }
  }

  public protocol Gateway: AnyObject {
    func send(_ request: HTTPRequest, completion: @escaping (HTTPResponse) -> Void)
  }

  public protocol Outbox: AnyObject {
    /// The watch app is running and can take messages now.
    var isReachable: Bool { get }
    /// Sends one message; `completion(true)` once the watch acknowledged it.
    func send(_ message: [String: Any], completion: @escaping (Bool) -> Void)
    /// Queues a message for when the watch app next runs (in order, delivery guaranteed).
    func enqueue(_ message: [String: Any])
    /// Queues a file the same way.
    func enqueueFile(_ data: Data, metadata: [String: Any])
  }

  /// A turn can take about 40 seconds at the gateway, plus the upload.
  static let turnTimeout: TimeInterval = 75
  static let shortTimeout: TimeInterval = 20
  /// Answers and recordings are kept this long, in memory: until then the same request id is
  /// answered from memory. A turn's id is kept longer, on disk (`TurnLedger`).
  static let keepFor: TimeInterval = 10 * 60
  /// The contract's limit for one recording.
  static let maxUpload = 2 * 1024 * 1024

  private enum Job {
    case running
    case answered([LinkMessage], audio: (data: Data, mime: String)?)
  }

  private let gateway: Gateway
  private let outbox: Outbox
  private let pairing: () -> Pairing?
  private let ledger: TurnLedger
  private let now: () -> Date
  /// True while a request or a delivery is under way: the app holds a background task meanwhile.
  private let onBusy: (Bool) -> Void

  private var jobs: [String: (job: Job, at: Date)] = [:]
  private var uploads: [String: (parts: [Int: Data], at: Date)] = [:]
  /// Answers being sent now: a poll meanwhile does not start sending them again from the start.
  private var delivering: Set<String> = []
  private var busy = 0 {
    didSet {
      if (oldValue == 0) != (busy == 0) { onBusy(busy > 0) }
    }
  }

  public init(
    gateway: Gateway, outbox: Outbox, pairing: @escaping () -> Pairing?,
    ledger: TurnLedger = TurnLedger(file: nil), now: @escaping () -> Date = Date.init,
    onBusy: @escaping (Bool) -> Void = { _ in }
  ) {
    self.gateway = gateway
    self.outbox = outbox
    self.pairing = pairing
    self.ledger = ledger
    self.now = now
    self.onBusy = onBusy
  }

  /// Handles one message from the watch and returns the immediate answer.
  public func handle(_ dictionary: [String: Any]) -> [String: Any] {
    prune()
    guard let message = LinkMessage(dictionary) else {
      return LinkAck.refused(LinkMessage.isOtherVersion(dictionary) ? .version : .malformed)
        .dictionary
    }
    switch message {
    case .upload(let id, let index, let data):
      var entry = uploads[id] ?? (parts: [:], at: now())
      entry.parts[index] = data
      entry.at = now()
      guard entry.parts.values.reduce(0, { $0 + $1.count }) <= RelayEngine.maxUpload else {
        uploads[id] = nil
        return LinkAck.refused(.malformed).dictionary
      }
      uploads[id] = entry
      return LinkAck.accepted.dictionary
    case .request(let request):
      return start(request).dictionary
    case .poll(let id):
      switch jobs[id]?.job {
      case .running: return LinkAck.pending(.working).dictionary
      case .answered:
        deliver(id)
        return LinkAck.pending(.sent).dictionary
      case nil: return LinkAck.pending(ledger.contains(id) ? .lost : .unknown).dictionary
      }
    case .token:
      guard let pairing = pairing() else { return LinkAck.refused(.unpaired).dictionary }
      return LinkAck.token(
        LinkCredentials(pairingId: pairing.pairingId, baseUrl: pairing.baseUrl, token: pairing.token)
      ).dictionary
    case .result, .part:
      return LinkAck.refused(.malformed).dictionary
    }
  }

  private func start(_ request: LinkRequest) -> LinkAck {
    // The same request again (its first answer was lost on the way): never run it twice, since a
    // turn can start work in T3 Code. Send the answer again if there is one.
    if let existing = jobs[request.id] {
      if case .answered = existing.job { deliver(request.id) }
      return .accepted
    }
    guard let pairing = pairing() else { return .refused(.unpaired) }
    // Started before and its answer is gone (past 10 minutes, or iOS ended the app): the turn may
    // have run.
    if request.route == .turn && ledger.contains(request.id) {
      uploads[request.id] = nil
      return .refused(.lost)
    }
    var recording: Data?
    if request.route == .turn && request.text == nil {
      guard let parts = uploads[request.id]?.parts, request.uploadParts > 0,
        let joined = RelayEngine.join(parts, count: request.uploadParts)
      else { return .refused(.incomplete) }
      recording = joined
    }
    guard let http = RelayEngine.httpRequest(for: request, recording: recording, pairing: pairing)
    else { return .refused(.malformed) }
    uploads[request.id] = nil
    if request.route == .turn { ledger.add(request.id) }
    jobs[request.id] = (.running, now())
    busy += 1
    gateway.send(http) { [weak self] response in
      guard let self else { return }
      let (messages, audio) = RelayEngine.answer(id: request.id, route: request.route, response)
      self.jobs[request.id] = (.answered(messages, audio: audio), self.now())
      self.deliver(request.id)
      self.busy -= 1
    }
    return .accepted
  }

  /// Sends an answer as messages while the watch takes them; whatever is left once it stops
  /// (or when it is not running at all) is queued for its next launch.
  private func deliver(_ id: String) {
    guard case .answered(let messages, let audio)? = jobs[id]?.job, !delivering.contains(id)
    else { return }
    delivering.insert(id)
    busy += 1
    send(id, messages, from: 0, audio: audio)
  }

  private func send(
    _ id: String, _ messages: [LinkMessage], from index: Int, audio: (data: Data, mime: String)?
  ) {
    guard index < messages.count else { return delivered(id) }
    guard outbox.isReachable else {
      enqueue(Array(messages[index...]), audio: audio)
      return delivered(id)
    }
    outbox.send(messages[index].dictionary) { [weak self] taken in
      guard let self else { return }
      if taken {
        self.send(id, messages, from: index + 1, audio: audio)
      } else {
        self.enqueue(Array(messages[index...]), audio: audio)
        self.delivered(id)
      }
    }
  }

  private func delivered(_ id: String) {
    delivering.remove(id)
    busy -= 1
  }

  /// Queued messages arrive in order. The spoken reply goes as one file instead of parts.
  private func enqueue(_ messages: [LinkMessage], audio: (data: Data, mime: String)?) {
    var audioQueued = false
    for message in messages {
      if case .part(let id, .audio, _, _) = message {
        if !audioQueued, let audio {
          outbox.enqueueFile(audio.data, metadata: LinkAudioFile.metadata(id: id, mime: audio.mime))
          audioQueued = true
        }
      } else {
        outbox.enqueue(message.dictionary)
      }
    }
  }

  private func prune() {
    let cutoff = now().addingTimeInterval(-RelayEngine.keepFor)
    jobs = jobs.filter {
      if case .running = $0.value.job { return true }
      return $0.value.at > cutoff
    }
    uploads = uploads.filter { $0.value.at > cutoff }
  }

  // MARK: - Pure parts, tested directly

  static func join(_ parts: [Int: Data], count: Int) -> Data? {
    var out = Data()
    for index in 0..<count {
      guard let part = parts[index] else { return nil }
      out.append(part)
    }
    return out
  }

  /// The gateway request a watch request stands for.
  static func httpRequest(for request: LinkRequest, recording: Data?, pairing: Pairing)
    -> HTTPRequest?
  {
    guard let base = URL(string: pairing.baseUrl.trimmingCharacters(in: ["/"])) else { return nil }
    var headers = ["authorization": "Bearer \(pairing.token)"]
    switch request.route {
    case .state:
      return HTTPRequest(
        method: "GET", url: base.appendingPathComponent("v1/state"), headers: headers, body: nil,
        timeout: shortTimeout)
    case .clearInbox:
      return HTTPRequest(
        method: "DELETE", url: base.appendingPathComponent("v1/inbox"), headers: headers,
        body: nil, timeout: shortTimeout)
    case .turn:
      let url = base.appendingPathComponent("v1/turns")
      if let text = request.text {
        headers["content-type"] = "application/json"
        var json: [String: Any] = ["text": text, "speak": request.speak]
        if let answers = request.answers { json["answers"] = answers }
        let body = try? JSONSerialization.data(withJSONObject: json)
        return HTTPRequest(
          method: "POST", url: url, headers: headers, body: body, timeout: turnTimeout)
      }
      guard let recording, let mime = request.mime else { return nil }
      headers["content-type"] = mime
      var query: [URLQueryItem] = []
      if !request.speak { query.append(URLQueryItem(name: "speak", value: "0")) }
      if let answers = request.answers { query.append(URLQueryItem(name: "answers", value: answers)) }
      var components = URLComponents(url: url, resolvingAgainstBaseURL: false)
      if !query.isEmpty { components?.queryItems = query }
      guard let target = components?.url else { return nil }
      return HTTPRequest(
        method: "POST", url: target, headers: headers, body: recording, timeout: turnTimeout)
    }
  }

  /// The messages that carry an answer to the watch. A turn's spoken reply is taken out of its JSON
  /// and sent as raw bytes after it, so the reply's text arrives first and the audio does not grow
  /// by a third as base64.
  static func answer(id: String, route: LinkRoute, _ response: HTTPResponse)
    -> ([LinkMessage], audio: (data: Data, mime: String)?)
  {
    var body = response.body
    var audio: (data: Data, mime: String)?
    if route == .turn, response.status == 200,
      var json = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any],
      let spoken = json["audio"] as? [String: Any],
      let base64 = spoken["base64"] as? String,
      let bytes = Data(base64Encoded: base64)
    {
      audio = (bytes, spoken["mime"] as? String ?? "audio/mpeg")
      json["audio"] = NSNull()
      body = (try? JSONSerialization.data(withJSONObject: json)) ?? body
    }
    let bodyParts = body.count > WatchLink.partSize ? WatchLink.split(body) : []
    let audioParts = audio.map { WatchLink.split($0.data) } ?? []
    var messages: [LinkMessage] = [
      .result(
        LinkResult(
          id: id, status: response.status, body: bodyParts.isEmpty ? body : nil,
          bodyParts: bodyParts.count, audioParts: audioParts.count, audioMime: audio?.mime))
    ]
    messages += bodyParts.enumerated().map { .part(id: id, kind: .body, index: $0, data: $1) }
    messages += audioParts.enumerated().map { .part(id: id, kind: .audio, index: $0, data: $1) }
    return (messages, audio)
  }
}
