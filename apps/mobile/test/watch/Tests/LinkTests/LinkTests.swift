import Foundation
import Testing
@testable import RelayCore
@testable import WatchCore

// The watch's GatewayService and the iPhone's RelayEngine, joined the way WatchConnectivity joins
// them: by property-list dictionaries. Both sides compile WatchLink.swift, so its types exist
// twice here and are named by module.

/// The gateway behind the iPhone, answering a moment later.
@MainActor
final class Gateway: @preconcurrency RelayEngine.Gateway {
  var requests: [RelayEngine.HTTPRequest] = []
  var respond: (RelayEngine.HTTPRequest) -> (Int, Any) = { _ in (200, [:] as [String: Any]) }
  /// The iPhone cannot reach the gateway, and knows whether the request left.
  var unreachable: (reason: String, neverSent: Bool)?

  func send(_ request: RelayEngine.HTTPRequest, completion: @escaping (RelayEngine.HTTPResponse) -> Void) {
    requests.append(request)
    let response: RelayEngine.HTTPResponse
    if let unreachable {
      response = .unreachable(unreachable.reason, neverSent: unreachable.neverSent)
    } else {
      let (status, json) = respond(request)
      let body = (try? JSONSerialization.data(withJSONObject: json)) ?? Data()
      response = RelayEngine.HTTPResponse(status: status, body: body)
    }
    Task { @MainActor in completion(response) }
  }
}

/// WatchConnectivity in both directions.
@MainActor
final class Link: PhoneChannel, @preconcurrency RelayEngine.Outbox {
  var engine: RelayEngine!
  weak var service: GatewayService?
  /// Watch → iPhone.
  var phoneReachable = true
  /// iPhone → watch: the watch app is running.
  var isReachable = true
  var queued: [[String: Any]] = []
  var files: [(Data, [String: Any])] = []
  /// iPhone → watch messages so far, and the one that gets lost (it never reaches the watch).
  var delivered = 0
  var lose: Int?
  /// The iPhone gets watch → iPhone messages, but its acknowledgements never come back.
  var swallowAcks = false
  /// Requests are lost on the way and nothing comes back; other messages go through.
  var dropRequests = false
  /// iPhone → watch parts of a spoken reply wait for `releaseAudio()`.
  var holdAudio = false
  private var heldAudio: [(message: [String: Any], completion: (Bool) -> Void)] = []
  /// iPhone → watch messages that reached the watch, in order.
  var received: [WatchCore.LinkMessage] = []

  func send(_ message: WatchCore.LinkMessage) async throws -> WatchCore.LinkAck {
    guard phoneReachable else { throw Problem.phoneUnreachable }
    await Task.yield()
    if dropRequests, case .request = message { try await Task.sleep(for: .seconds(3_600)) }
    let ack = WatchCore.LinkAck(engine.handle(message.dictionary)) ?? .refused(.malformed)
    if swallowAcks { try await Task.sleep(for: .seconds(3_600)) }
    return ack
  }

  func send(_ message: [String: Any], completion: @escaping (Bool) -> Void) {
    if holdAudio, case .part(_, .audio, _, _)? = WatchCore.LinkMessage(message) {
      heldAudio.append((message, completion))
      return
    }
    Task { @MainActor in
      self.delivered += 1
      guard self.isReachable, self.delivered != self.lose, let service = self.service else {
        return completion(false)
      }
      let received = WatchCore.LinkMessage(message)!
      self.received.append(received)
      service.receive(received)
      completion(true)
    }
  }

  func releaseAudio() {
    holdAudio = false
    let held = heldAudio
    heldAudio = []
    for (message, completion) in held { send(message, completion: completion) }
  }

  func enqueue(_ message: [String: Any]) { queued.append(message) }
  func enqueueFile(_ data: Data, metadata: [String: Any]) { files.append((data, metadata)) }

  /// The watch app launches again and reads what was queued for it.
  func deliverQueued() {
    for message in queued { service?.receive(WatchCore.LinkMessage(message)!) }
    for (data, metadata) in files {
      let file = WatchCore.LinkAudioFile.read(metadata)!
      service?.receiveAudioFile(id: file.id, data: data, mime: file.mime)
    }
    queued = []
    files = []
  }
}

/// What became of the iPhone app after a request it took went unanswered.
enum Afterwards: CaseIterable, Sendable {
  case stillRunning
  /// iOS ended it: a new app, with nothing in memory.
  case ended
  /// Still running, past the 10 minutes it keeps answers.
  case answerForgotten
}

@MainActor
@Suite struct LinkTests {
  static let relayPairing = RelayEngine.Pairing(
    baseUrl: "https://mac.tail.ts.net:8443", token: "tok", pairingId: "p1")

  let gateway = Gateway()
  let link = Link()
  let service: GatewayService
  /// Where the relay keeps the ids of the turns it started.
  let ledgerFile = FileManager.default.temporaryDirectory
    .appending(path: "hark-link-tests-\(UUID().uuidString)/turns.json")

  init() {
    // The watch cannot reach the gateway itself: everything goes through the iPhone.
    service = GatewayService(
      phone: link, chooser: TransportChooser(probe: { _ in nil }),
      sleep: { try? await Task.sleep(for: .milliseconds(Int($0 * 1000))) })
    service.pollEvery = 0.05
    service.pairing = WatchCore.LinkPairing(baseUrl: "https://mac.tail.ts.net:8443", token: "tok")
    link.service = service
    link.engine = relay()
  }

  /// The iPhone app's relay; a second call is the app launched again.
  func relay(_ gateway: RelayEngine.Gateway? = nil, now: @escaping () -> Date = Date.init) -> RelayEngine {
    RelayEngine(
      gateway: gateway ?? self.gateway, outbox: link, pairing: { LinkTests.relayPairing },
      ledger: TurnLedger(file: ledgerFile, now: now), now: now)
  }

  static let snapshot: [String: Any] = [
    "version": "0.2.0", "host": "cli",
    "environment": ["origin": NSNull(), "signedIn": true, "expiresAt": NSNull(), "access": "auto"],
    "voiceConfigured": true, "call": NSNull(), "minutesToday": 0,
    "threads": [["threadId": "t1", "title": "Fix login", "project": "website", "link": NSNull(), "status": "running", "updatedAt": "2026-12-09T10:00:00.000Z"]],
    "inbox": [["at": "2026-12-09T09:00:00.000Z", "text": "Thread \"Docs\" completed."]],
  ]

  static func turn(audio: Data?) -> [String: Any] {
    [
      "turnId": "turn_1", "transcript": "What's running?",
      "reply": "One thread is working: Fix login in website.",
      "audio": audio.map { ["mime": "audio/mpeg", "base64": $0.base64EncodedString()] as Any } ?? NSNull(),
      "threads": [], "inbox": [],
    ]
  }

  @Test func readsTheStateThroughTheIPhone() async throws {
    gateway.respond = { _ in (200, LinkTests.snapshot) }
    let snapshot = try await service.state()
    #expect(snapshot.threads.map(\.title) == ["Fix login"])
    #expect(gateway.requests.map(\.url.path) == ["/v1/state"])
  }

  @Test func sendsARecordingAndGetsTheTextThenTheVoice() async throws {
    let recording = Data(repeating: 5, count: 100_000)
    let voice = Data((0..<128_000).map { UInt8($0 % 256) })
    gateway.respond = { _ in (200, LinkTests.turn(audio: voice)) }
    var heard: (String, Data, String)?
    service.onAudio = { heard = ($0, $1, $2) }
    link.holdAudio = true
    let reply = try await service.turn(.recording(recording, mime: "audio/mp4"))
    #expect(gateway.requests.first?.body == recording)
    #expect(gateway.requests.first?.headers["content-type"] == "audio/mp4")
    // The text is here while the voice is still on its way.
    #expect(reply.response.reply == "One thread is working: Fix login in website.")
    #expect(reply.audio == nil && reply.audioToFollow)
    #expect(heard == nil)
    link.releaseAudio()
    for _ in 0..<100 where heard == nil { try await Task.sleep(for: .milliseconds(10)) }
    #expect(heard?.0 == reply.requestId)
    #expect(heard?.1 == voice)
    #expect(heard?.2 == "audio/mpeg")
    guard case .result? = link.received.first else {
      Issue.record("the reply's text comes first")
      return
    }
    let parts = link.received.dropFirst().map { message -> Int? in
      guard case .part(_, .audio, let index, _) = message else { return nil }
      return index
    }
    #expect(parts == [0, 1, 2, 3])
  }

  /// A part that did not get through, and a queued copy that never arrives either: the watch asks
  /// again, and the iPhone sends the answer again.
  @Test func asksAgainForAVoiceThatStoppedArriving() async throws {
    service.audioPoll = 0.05
    let voice = Data((0..<128_000).map { UInt8($0 % 251) })
    gateway.respond = { _ in (200, LinkTests.turn(audio: voice)) }
    link.lose = 3
    var heard: Data?
    service.onAudio = { _, data, _ in heard = data }
    let reply = try await service.turn(.text("What's running?"))
    #expect(reply.audioToFollow)
    for _ in 0..<200 where heard == nil { try await Task.sleep(for: .milliseconds(10)) }
    #expect(heard == voice)
    #expect(link.files.count == 1, "the queued copy was made, and lost")
  }

  /// The request reaches the iPhone but no acknowledgement comes back: the watch waits for the
  /// answer anyway, and asking again under the same id never runs the turn a second time.
  @Test func anUnacknowledgedRequestIsNeverRunTwice() async throws {
    service.sendTimeout = 0.1
    gateway.respond = { _ in (200, LinkTests.turn(audio: nil)) }
    link.swallowAcks = true
    let first = try await service.turn(.text("Start a thread"), id: "t1")
    #expect(first.response.reply == "One thread is working: Fix login in website.")
    link.swallowAcks = false
    let again = try await service.turn(.text("Start a thread"), id: "t1", phoneOnly: true)
    #expect(again.response.turnId == first.response.turnId)
    #expect(gateway.requests.count == 1)
  }

  /// The request reaches the iPhone and runs, but neither its acknowledgement nor its answer gets
  /// back: the watch says the iPhone could not be reached and offers the same request again,
  /// through the iPhone only. However late that comes, and whatever became of the iPhone app,
  /// the turn runs once.
  @Test(arguments: Afterwards.allCases)
  func aTurnThatMayHaveRunIsNeverRunTwice(_ afterwards: Afterwards) async throws {
    var now = Date()
    link.engine = relay(now: { now })
    service.sendTimeout = 0.1
    gateway.respond = { _ in (200, LinkTests.turn(audio: nil)) }
    link.swallowAcks = true
    link.isReachable = false
    var failure: Problem?
    do {
      _ = try await service.turn(.text("Start a thread"), id: "t1")
    } catch let problem as Problem {
      failure = problem
    }
    #expect(failure == .phoneUnreachable)
    #expect(failure?.retry == .sameRequest)
    #expect(gateway.requests.count == 1, "it ran")
    link.swallowAcks = false
    link.isReachable = true
    let again = { try await service.turn(.text("Start a thread"), id: "t1", phoneOnly: true) }
    switch afterwards {
    case .stillRunning:
      #expect(try await again().response.turnId == "turn_1", "the answer it kept")
    case .ended:
      link.engine = relay(now: { now })
      await #expect(throws: Problem.requestLost) { try await again() }
    case .answerForgotten:
      now = now.addingTimeInterval(RelayEngine.keepFor + 1)
      await #expect(throws: Problem.requestLost) { try await again() }
    }
    #expect(gateway.requests.count == 1)
  }

  /// The iPhone could not reach the gateway and knows the request never left. Under its id the
  /// iPhone would only repeat that answer, so "Try again" sends a new request.
  @Test func aFailureTheIPhoneReportedIsTriedAgainAsANewRequest() async throws {
    gateway.unreachable = ("The Internet connection appears to be offline.", true)
    var failure: Problem?
    do {
      _ = try await service.turn(.text("Start a thread"), id: "t1")
    } catch let problem as Problem {
      failure = problem
    }
    let problem = try #require(failure)
    #expect(problem.retry == .newRequest)
    gateway.unreachable = nil
    gateway.respond = { _ in (200, LinkTests.turn(audio: nil)) }
    await #expect(throws: problem) { try await service.turn(.text("Start a thread"), id: "t1") }
    #expect(gateway.requests.count == 1)
    #expect(try await service.turn(.text("Start a thread")).response.turnId == "turn_1")
    #expect(gateway.requests.count == 2)
  }

  /// A request that never got to the iPhone: the first poll says it does not know it.
  @Test func anUnacknowledgedRequestTheIPhoneNeverGotIsReported() async {
    service.sendTimeout = 0.1
    link.dropRequests = true
    await #expect(throws: Problem.phoneUnreachable) { try await service.turn(.text("Hi"), id: "t2") }
    #expect(gateway.requests.isEmpty)
  }

  @Test func saysWhenTheIPhoneIsNotPaired() async {
    link.engine = RelayEngine(gateway: gateway, outbox: link, pairing: { nil })
    await #expect(throws: Problem.notPaired) { try await service.state() }
    await #expect(throws: Problem.notPaired) { try await service.credentials() }
  }

  /// The gateway confirms an action it asked about only in a turn that names the turn that asked.
  @Test func saysWhichReplyAMessageAnswers() async throws {
    gateway.respond = { _ in (200, LinkTests.turn(audio: nil)) }
    _ = try await service.turn(.text("Yes, stop it"), answers: "turn_0")
    _ = try await service.turn(.recording(Data(repeating: 5, count: 1_000), mime: "audio/mp4"), answers: "turn_0")
    _ = try await service.turn(.text("What's running?"))
    let bodies = gateway.requests.map { $0.body.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } }
    #expect(bodies[0]?["answers"] as? String == "turn_0")
    #expect(gateway.requests[1].url.query == "answers=turn_0")
    #expect(bodies[2]?["answers"] == nil)
  }

  /// The token travels only in the answer to a message: the context says which pairing it is, and
  /// the watch's copy goes when that changes.
  @Test func theWatchAsksForTheTokenAndDropsItWithThePairing() async throws {
    var current: RelayEngine.Pairing? = LinkTests.relayPairing
    link.engine = RelayEngine(gateway: gateway, outbox: link, pairing: { current })
    let vault = MemoryVault()
    let pairing = WatchPairing(vault: vault, ask: { [service] in try await service.credentials() })
    func context() throws -> WatchCore.LinkContext {
      let context = WatchCore.LinkContext(RelayEngine.context(for: current))
      return try #require(context)
    }
    #expect(pairing.update(try context()))
    #expect(pairing.paired == true && pairing.pairing == nil && pairing.needsToken)
    #expect(await pairing.fetchToken())
    #expect(pairing.pairing == WatchCore.LinkPairing(baseUrl: "https://mac.tail.ts.net:8443", token: "tok"))
    #expect(vault.stored?.pairingId == "p1")
    #expect(!pairing.update(try context()), "the same pairing again changes nothing")
    // Paired again with another token: the old one goes, the new one is asked for.
    current = .handedOver(baseUrl: "https://mac.tail.ts.net:8443", token: "tok2", current: current)
    #expect(pairing.update(try context()))
    #expect(pairing.pairing == nil && vault.stored == nil)
    #expect(await pairing.fetchToken())
    #expect(pairing.pairing?.token == "tok2" && vault.stored?.token == "tok2")
    // Unpaired on the iPhone.
    current = nil
    #expect(pairing.update(try context()))
    #expect(pairing.paired == false && pairing.pairing == nil && vault.stored == nil)
    #expect(!pairing.needsToken)
  }

  @Test func saysWhenTheIPhoneCannotBeReached() async {
    link.phoneReachable = false
    await #expect(throws: Problem.phoneUnreachable) { try await service.turn(.text("Hello")) }
    #expect(gateway.requests.isEmpty)
  }

  @Test func passesTheGatewaysOwnErrorsOn() async {
    gateway.respond = { _ in (503, ["error": ["code": "t3_auth_expired", "message": "expired"]]) }
    await #expect(throws: Problem.gateway(GatewayError(code: "t3_auth_expired", message: "expired", status: 503))) {
      try await service.turn(.text("What's running?"))
    }
  }

  @Test func reportsALostRequest() async {
    // The iPhone app restarts while the gateway works: the new one knows nothing of the request.
    let stuck = StuckGateway()
    link.engine = relay(stuck)
    let restart = Task { @MainActor in
      try await Task.sleep(for: .milliseconds(20))
      link.engine = relay()
    }
    await #expect(throws: Problem.requestLost) { try await service.turn(.text("Hi")) }
    _ = try? await restart.value
    #expect(gateway.requests.isEmpty, "the new app did not run it again")
  }

  @Test func handsOverAnAnswerQueuedWhileTheWatchAppWasAway() async {
    let stuck = StuckGateway()
    link.engine = relay(stuck)
    service.turnWait = 0.2
    await #expect(throws: Problem.noAnswer) { try await service.turn(.text("Start a thread")) }
    // The answer comes once the watch app is gone, so it is queued; the next launch reads it.
    link.isReachable = false
    let voice = Data(repeating: 9, count: 60_000)
    stuck.finish(200, LinkTests.turn(audio: voice))
    #expect(link.queued.count == 1 && link.files.count == 1)
    var unclaimed: [WatchCore.LinkAssembler.Event] = []
    service.onUnclaimed = { unclaimed.append($0) }
    link.deliverQueued()
    #expect(unclaimed.count == 2)
    guard case .body(let id, 200, let body, true)? = unclaimed.first,
      let turn = try? JSONDecoder().decode(TurnResponse.self, from: body)
    else {
      Issue.record("expected the queued reply")
      return
    }
    #expect(turn.reply == "One thread is working: Fix login in website.")
    #expect(unclaimed.last == .audio(id: id, data: voice, mime: "audio/mpeg"))
  }

  @Test func goesThroughTheIPhoneWhenTheGatewayCannotBeReachedDirectly() async throws {
    // Health answered, then the gateway stopped accepting connections (port 9 is the discard port,
    // closed on a Mac): the request never left, so the iPhone sends it instead.
    service.pairing = WatchCore.LinkPairing(baseUrl: "http://127.0.0.1:9", token: "tok")
    let direct = GatewayService(
      phone: link, chooser: TransportChooser(probe: { _ in Health(ok: true, host: .cli) }),
      sleep: { try? await Task.sleep(for: .milliseconds(Int($0 * 1000))) })
    direct.pollEvery = 0.05
    direct.pairing = WatchCore.LinkPairing(baseUrl: "http://127.0.0.1:9", token: "tok")
    link.service = direct
    gateway.respond = { _ in (200, LinkTests.snapshot) }
    let snapshot = try await direct.state()
    #expect(snapshot.inbox.count == 1)
    #expect(gateway.requests.count == 1)
    #expect(await direct.chooser.route(for: direct.pairing) == .phone)
  }
}

/// A gateway that answers only when told to.
@MainActor
final class StuckGateway: @preconcurrency RelayEngine.Gateway {
  private var completion: ((RelayEngine.HTTPResponse) -> Void)?

  func send(_ request: RelayEngine.HTTPRequest, completion: @escaping (RelayEngine.HTTPResponse) -> Void) {
    self.completion = completion
  }

  func finish(_ status: Int, _ json: Any) {
    let body = (try? JSONSerialization.data(withJSONObject: json)) ?? Data()
    completion?(RelayEngine.HTTPResponse(status: status, body: body))
  }
}

/// The watch's Keychain.
final class MemoryVault: WatchPairing.Vault {
  var stored: WatchCore.LinkCredentials?

  func read() -> WatchCore.LinkCredentials? { stored }
  func write(_ credentials: WatchCore.LinkCredentials?) { stored = credentials }
}
