import Foundation

/// The iPhone, as `GatewayService` sees it. `PhoneLink` implements it over WatchConnectivity.
@MainActor
public protocol PhoneChannel: AnyObject {
  /// Sends one message and returns the iPhone's acknowledgement; throws
  /// `Problem.phoneUnreachable` when it does not get there.
  func send(_ message: LinkMessage) async throws -> LinkAck
}

/// Decides whether the watch talks to the gateway itself or through the iPhone: directly when
/// `GET /v1/health` answers from the watch, remembered for a while. A watch is usually not on the
/// tailnet that carries the gateway's address, so "through the iPhone" is the common answer.
@MainActor
public final class TransportChooser {
  public enum Route: Equatable {
    case direct
    case phone
  }

  public typealias Probe = (URL) async -> Health?

  /// How long an answer holds before it is checked again (in the background).
  public var directFor: TimeInterval = 300
  public var phoneFor: TimeInterval = 60
  public private(set) var lastHealth: Health?

  private let probe: Probe
  private let now: () -> Date
  private var memo: (baseUrl: String, route: Route, until: Date)?
  private var probing: Task<Route, Never>?

  public init(probe: @escaping Probe, now: @escaping () -> Date = Date.init) {
    self.probe = probe
    self.now = now
  }

  /// The last answer for this address, if any (for showing the live call, which needs `.direct`).
  public func known(for pairing: LinkPairing?) -> Route? {
    guard let pairing, let memo, memo.baseUrl == pairing.baseUrl else { return nil }
    return memo.route
  }

  /// Waits for a probe only the first time; after that the last answer is used at once and an
  /// expired one is checked again in the background, so a request never waits on the probe twice.
  public func route(for pairing: LinkPairing?) async -> Route {
    guard let pairing, let url = URL(string: pairing.baseUrl) else { return .phone }
    if let memo, memo.baseUrl == pairing.baseUrl {
      if memo.until <= now() { _ = check(url, pairing.baseUrl) }
      return memo.route
    }
    return await check(url, pairing.baseUrl).value
  }

  /// A direct request could not connect: use the iPhone until the next check.
  public func directFailed(for pairing: LinkPairing?) {
    guard let pairing else { return }
    memo = (pairing.baseUrl, .phone, now().addingTimeInterval(phoneFor))
  }

  public func forget() {
    memo = nil
    probing?.cancel()
    probing = nil
  }

  @discardableResult
  private func check(_ url: URL, _ baseUrl: String) -> Task<Route, Never> {
    if let probing { return probing }
    let task = Task { @MainActor [weak self] () -> Route in
      guard let self else { return .phone }
      let health = await self.probe(url)
      let route: Route = health == nil ? .phone : .direct
      if let health { self.lastHealth = health }
      self.memo = (baseUrl, route, self.now().addingTimeInterval(route == .direct ? self.directFor : self.phoneFor))
      self.probing = nil
      return route
    }
    probing = task
    return task
  }
}

/// State, turns and the inbox, directly or through the iPhone, with the same answers either way.
@MainActor
public final class GatewayService {
  public enum TurnInput: Equatable {
    case text(String)
    case recording(Data, mime: String)
  }

  public struct TurnReply: Equatable {
    /// The id the watch gave the request; a spoken reply that follows later carries it.
    public let requestId: String
    public let response: TurnResponse
    /// The spoken reply, when it is already here, and its content type.
    public var audio: Data?
    public var audioMime: String?
    /// A spoken reply is on its way from the iPhone (see `onAudio`).
    public let audioToFollow: Bool
  }

  /// How long one message to the iPhone may take to be acknowledged. WatchConnectivity normally
  /// reports a failure itself, but has been seen to call neither handler (an iPhone that was shut
  /// down, in the simulator).
  public var sendTimeout: TimeInterval = 10
  /// How long the watch waits for the iPhone's answer, and how often it asks after it meanwhile.
  public var turnWait: TimeInterval = 90
  public var shortWait: TimeInterval = 30
  public var pollEvery: TimeInterval = 8
  /// How long a spoken reply that follows its text is asked after, and how often.
  public var audioWait: TimeInterval = 25
  public var audioPoll: TimeInterval = 4

  /// A spoken reply that arrived after its text: request id, audio, content type.
  public var onAudio: ((String, Data, String) -> Void)?
  /// An answer nobody is waiting for: queued while the watch app was not running.
  public var onUnclaimed: ((LinkAssembler.Event) -> Void)?

  public private(set) var host: GatewayHost?
  public var audience: Audience { Audience(host: host) }

  public var pairing: LinkPairing? {
    didSet {
      guard pairing != oldValue else { return }
      chooser.forget()
      client = pairing.flatMap { GatewayClient(pairing: $0) }
    }
  }

  public let chooser: TransportChooser
  private let phone: PhoneChannel
  private let makeId: () -> String
  private let sleep: (TimeInterval) async -> Void
  private var client: GatewayClient?
  private var assembler = LinkAssembler()
  private var waiting: Set<String> = []
  private var arrived: [String: (status: Int, body: Data, audioToFollow: Bool)] = [:]
  private var arrivedAudio: [String: (data: Data, mime: String)] = [:]
  private var audioWanted: Set<String> = []
  private var wakers: [String: (token: Int, continuation: CheckedContinuation<Void, Never>)] = [:]
  private var nextToken = 0

  public init(
    phone: PhoneChannel, chooser: TransportChooser,
    makeId: @escaping () -> String = { UUID().uuidString },
    sleep: @escaping (TimeInterval) async -> Void = { try? await Task.sleep(for: .seconds($0)) }
  ) {
    self.phone = phone
    self.chooser = chooser
    self.makeId = makeId
    self.sleep = sleep
  }

  public func state() async throws -> GatewaySnapshot {
    let snapshot = try await perform(LinkRequest(id: makeId(), route: .state), upload: nil) {
      await $0.state()
    }.answer.decode(GatewaySnapshot.self)
    host = snapshot.host ?? host
    return snapshot
  }

  public func clearInbox() async throws {
    try await perform(LinkRequest(id: makeId(), route: .clearInbox), upload: nil) {
      await $0.clearInbox()
    }.answer.check()
  }

  /// Turns are always spoken: the watch plays the reply once. `answers` is the `turnId` of the
  /// reply the user last saw or heard (`ShownReply`). `phoneOnly` sends a request that may have
  /// reached the iPhone again under its id: only the iPhone can tell it was taken, so it never
  /// goes directly. `onSent` runs once the request is on its way to the gateway (the recording has
  /// reached the iPhone, or the direct request left).
  public func turn(
    _ input: TurnInput, id: String? = nil, answers: String? = nil, phoneOnly: Bool = false,
    onSent: (() -> Void)? = nil
  ) async throws -> TurnReply {
    let id = id ?? makeId()
    let request: LinkRequest
    let upload: Data?
    switch input {
    case .text(let text):
      request = LinkRequest(id: id, route: .turn, text: text, speak: true, answers: answers)
      upload = nil
    case .recording(let data, let mime):
      request = LinkRequest(
        id: id, route: .turn, mime: mime, uploadParts: WatchLink.split(data).count, speak: true,
        answers: answers)
      upload = data
    }
    let (answer, audioToFollow) = try await perform(
      request, upload: upload, phoneOnly: phoneOnly, onSent: onSent
    ) { client in
      switch input {
      case .text(let text): return await client.turn(text: text, speak: true, answers: answers)
      case .recording(let data, let mime):
        return await client.turn(recording: data, mime: mime, speak: true, answers: answers)
      }
    }
    let response = try answer.decode(TurnResponse.self)
    if let audio = response.audio {
      return TurnReply(
        requestId: id, response: response, audio: Data(base64Encoded: audio.base64),
        audioMime: audio.mime, audioToFollow: false)
    }
    if let early = arrivedAudio.removeValue(forKey: id) {
      finish(id)
      return TurnReply(
        requestId: id, response: response, audio: early.data, audioMime: early.mime,
        audioToFollow: false)
    }
    if audioToFollow {
      audioWanted.insert(id)
      Task { await self.followAudio(id) }
    }
    return TurnReply(
      requestId: id, response: response, audio: nil, audioMime: nil, audioToFollow: audioToFollow)
  }

  /// The iPhone's pairing with its token, for requests the watch sends the gateway itself (see
  /// `WatchPairing`). The token travels only in this message's answer, which nothing stores.
  public func credentials() async throws -> LinkCredentials {
    let ack: LinkAck
    do {
      ack = try await ask(.token)
    } catch is Unconfirmed {
      throw Problem.phoneUnreachable
    }
    if case .token(let credentials) = ack { return credentials }
    try check(ack)
    throw Problem.versionMismatch
  }

  /// A message from the iPhone with (part of) an answer.
  public func receive(_ message: LinkMessage) {
    deliver(assembler.accept(message))
  }

  /// A spoken reply the iPhone queued as a file.
  public func receiveAudioFile(id: String, data: Data, mime: String) {
    deliver(assembler.acceptAudioFile(id: id, data: data, mime: mime))
  }

  private func deliver(_ events: [LinkAssembler.Event]) {
    assembler.prune(olderThan: 15 * 60)
    for event in events {
      switch event {
      case .body(let id, let status, let body, let audioToFollow):
        guard waiting.contains(id) else {
          onUnclaimed?(event)
          continue
        }
        arrived[id] = (status, body, audioToFollow)
        wakers.removeValue(forKey: id)?.continuation.resume()
      case .audio(let id, let data, let mime):
        if audioWanted.remove(id) != nil {
          finish(id)
          onAudio?(id, data, mime)
        } else if waiting.contains(id) {
          arrivedAudio[id] = (data, mime)
        } else {
          onUnclaimed?(event)
        }
      }
    }
  }

  /// Asks after a spoken reply that stops arriving: a part the iPhone could not deliver is sent
  /// again on the next poll, and the parts that came already are kept.
  private func followAudio(_ id: String) async {
    let deadline = Date().addingTimeInterval(audioWait)
    while audioWanted.contains(id), deadline.timeIntervalSinceNow > 0 {
      await sleep(audioPoll)
      guard audioWanted.contains(id) else { return }
      switch try? await ask(.poll(id: id)) {
      case .pending(.unknown)?, .pending(.lost)?: return
      default: continue
      }
    }
  }

  private func finish(_ id: String) {
    waiting.remove(id)
  }

  /// Runs a request on the route the chooser gives. A direct request that got no answer makes the
  /// iPhone carry the next ones until the route is checked again. If it provably never reached the
  /// gateway it goes through the iPhone at once, and so does a state or inbox request, since
  /// repeating those changes nothing; a turn that may have reached the gateway is never sent twice.
  private func perform(
    _ request: LinkRequest, upload: Data?, phoneOnly: Bool = false, onSent: (() -> Void)? = nil,
    direct: (GatewayClient) async -> GatewayAnswer
  ) async throws -> (answer: GatewayAnswer, audioToFollow: Bool) {
    let route = await chooser.route(for: pairing)
    host = chooser.lastHealth?.host ?? host
    if route == .direct, !phoneOnly, let client {
      onSent?()
      let answer = await direct(client)
      guard answer.status == 0 else { return (answer, false) }
      chooser.directFailed(for: pairing)
      if request.route == .turn && !answer.neverSent { return (answer, false) }
    }
    return try await throughPhone(request, upload: upload, onSent: onSent)
  }

  private func throughPhone(_ request: LinkRequest, upload: Data?, onSent: (() -> Void)?) async throws
    -> (answer: GatewayAnswer, audioToFollow: Bool)
  {
    let id = request.id
    // The same request again (a retry after a timeout): its answer is taken again if it is resent.
    assembler.forget(id)
    arrived[id] = nil
    waiting.insert(id)
    var handedOver = false
    defer {
      if !handedOver { waiting.remove(id) }
    }
    if let upload {
      for (index, part) in WatchLink.split(upload).enumerated() {
        do {
          try check(try await ask(.upload(id: id, index: index, data: part)))
        } catch is Unconfirmed {
          throw Problem.phoneUnreachable
        }
      }
    }
    // A request whose acknowledgement never came may still have arrived: wait for its answer
    // anyway, and let the first poll say whether the iPhone knows it.
    var confirmed = true
    do {
      try check(try await ask(.request(request)))
    } catch is Unconfirmed {
      confirmed = false
    }
    onSent?()
    let deadline = Date().addingTimeInterval(request.route == .turn ? turnWait : shortWait)
    while true {
      if let answer = arrived.removeValue(forKey: id) {
        handedOver = answer.audioToFollow
        if !answer.audioToFollow { finish(id) }
        return (GatewayAnswer(status: answer.status, body: answer.body), answer.audioToFollow)
      }
      let left = deadline.timeIntervalSinceNow
      guard left > 0 else { throw confirmed ? Problem.noAnswer : Problem.phoneUnreachable }
      // An unacknowledged request is asked after at once: the answer to that settles it.
      if confirmed { await wait(for: id, upTo: min(pollEvery, left)) }
      guard arrived[id] == nil, deadline.timeIntervalSinceNow > 0 else { continue }
      // Asks after the answer; each message also gives the iPhone app time to keep working.
      switch try? await ask(.poll(id: id)) {
      case .pending(.unknown)?: throw confirmed ? Problem.requestLost : Problem.phoneUnreachable
      case .pending(.lost)?: throw Problem.requestLost
      case .pending?: confirmed = true
      default:
        // Two messages and no acknowledgement: the iPhone is not there.
        if !confirmed { throw Problem.phoneUnreachable }
      }
    }
  }

  private func wait(for id: String, upTo seconds: TimeInterval) async {
    nextToken += 1
    let token = nextToken
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      wakers[id] = (token, continuation)
      Task { @MainActor [weak self] in
        await self?.sleep(seconds)
        guard let self, self.wakers[id]?.token == token else { return }
        self.wakers.removeValue(forKey: id)?.continuation.resume()
      }
    }
  }

  /// One message to the iPhone, given up after `sendTimeout`. A request that timed out may still
  /// have arrived: it is sent again only with the same id and only to the iPhone, which keeps a
  /// turn's id for a day and never runs it twice.
  private func ask(_ message: LinkMessage) async throws -> LinkAck {
    let phone = self.phone
    let sleep = self.sleep
    let timeout = sendTimeout
    return try await withCheckedThrowingContinuation { continuation in
      let once = Once(continuation)
      Task { @MainActor in
        do {
          once.resume(returning: try await phone.send(message))
        } catch {
          once.resume(throwing: error)
        }
      }
      Task { @MainActor in
        await sleep(timeout)
        once.resume(throwing: Unconfirmed())
      }
    }
  }

  private func check(_ ack: LinkAck) throws {
    switch ack {
    case .accepted, .pending: return
    case .refused(.unpaired): throw Problem.notPaired
    case .refused(.version), .refused(.malformed), .token: throw Problem.versionMismatch
    case .refused(.incomplete): throw Problem.phoneUnreachable
    case .refused(.lost): throw Problem.requestLost
    }
  }
}

/// The reply the user last saw or heard. The next message answers it (`answers` in the turns
/// contract): the gateway confirms an action it asked about only in a turn that names the turn
/// that asked, so a reply that arrived but was never shown does not count, and nor does one from
/// more than 5 minutes ago.
public struct ShownReply: Equatable {
  public static let keepFor: TimeInterval = 5 * 60

  public let turnId: String
  public let at: Date

  public init(turnId: String, at: Date = Date()) {
    self.turnId = turnId
    self.at = at
  }

  /// What the next message answers, if anything.
  public func answers(at now: Date = Date()) -> String? {
    now.timeIntervalSince(at) < ShownReply.keepFor ? turnId : nil
  }
}

/// No acknowledgement in time: the message may or may not have arrived.
private struct Unconfirmed: Error {}

/// A continuation resumed by whichever of two callers comes first.
@MainActor
private final class Once<T> {
  private var continuation: CheckedContinuation<T, Error>?

  init(_ continuation: CheckedContinuation<T, Error>) {
    self.continuation = continuation
  }

  func resume(returning value: T) {
    continuation?.resume(returning: value)
    continuation = nil
  }

  func resume(throwing error: Error) {
    continuation?.resume(throwing: error)
    continuation = nil
  }
}
