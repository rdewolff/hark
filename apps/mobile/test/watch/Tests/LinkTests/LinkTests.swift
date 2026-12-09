import Foundation
import RelayCore
import Testing
@testable import WatchCore

// The watch's GatewayService and the iPhone's RelayEngine, joined the way WatchConnectivity joins
// them: by property-list dictionaries. Both sides compile WatchLink.swift, so its types exist
// twice here and are named by module.

/// The gateway behind the iPhone, answering a moment later.
@MainActor
final class Gateway: @preconcurrency RelayEngine.Gateway {
  var requests: [RelayEngine.HTTPRequest] = []
  var respond: (RelayEngine.HTTPRequest) -> (Int, Any) = { _ in (200, [:] as [String: Any]) }

  func send(_ request: RelayEngine.HTTPRequest, completion: @escaping (RelayEngine.HTTPResponse) -> Void) {
    requests.append(request)
    let (status, json) = respond(request)
    let body = (try? JSONSerialization.data(withJSONObject: json)) ?? Data()
    Task { @MainActor in completion(RelayEngine.HTTPResponse(status: status, body: body)) }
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

  func send(_ message: WatchCore.LinkMessage) async throws -> WatchCore.LinkAck {
    guard phoneReachable else { throw Problem.phoneUnreachable }
    await Task.yield()
    if dropRequests, case .request = message { try await Task.sleep(for: .seconds(3_600)) }
    let ack = WatchCore.LinkAck(engine.handle(message.dictionary)) ?? .refused(.malformed)
    if swallowAcks { try await Task.sleep(for: .seconds(3_600)) }
    return ack
  }

  func notify(_ message: WatchCore.LinkMessage) {
    guard phoneReachable else { return }
    _ = engine.handle(message.dictionary)
  }

  func send(_ message: [String: Any], completion: @escaping (Bool) -> Void) {
    Task { @MainActor in
      self.delivered += 1
      guard self.isReachable, self.delivered != self.lose, let service = self.service else {
        return completion(false)
      }
      service.receive(WatchCore.LinkMessage(message)!)
      completion(true)
    }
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

@MainActor
@Suite struct LinkTests {
  let gateway = Gateway()
  let link = Link()
  let service: GatewayService

  init() {
    // The watch cannot reach the gateway itself: everything goes through the iPhone.
    service = GatewayService(
      phone: link, chooser: TransportChooser(probe: { _ in nil }),
      sleep: { try? await Task.sleep(for: .milliseconds(Int($0 * 1000))) })
    service.pollEvery = 0.05
    service.pairing = WatchCore.LinkPairing(baseUrl: "https://mac.tail.ts.net:8443", token: "tok")
    link.service = service
    link.engine = RelayEngine(
      gateway: gateway, outbox: link,
      pairing: { RelayEngine.Pairing(baseUrl: "https://mac.tail.ts.net:8443", token: "tok") })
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
    let reply = try await service.turn(.recording(recording, mime: "audio/mp4"))
    #expect(reply.response.reply == "One thread is working: Fix login in website.")
    #expect(gateway.requests.first?.body == recording)
    #expect(gateway.requests.first?.headers["content-type"] == "audio/mp4")
    if reply.audio == nil {
      #expect(reply.audioToFollow)
      for _ in 0..<50 where heard == nil { try await Task.sleep(for: .milliseconds(10)) }
      #expect(heard?.0 == reply.requestId)
      #expect(heard?.1 == voice)
    } else {
      #expect(reply.audio == voice)
    }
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
    let again = try await service.turn(.text("Start a thread"), id: "t1")
    #expect(again.response.turnId == first.response.turnId)
    #expect(gateway.requests.count == 1)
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
    let slow = Gateway()
    let stuck = StuckGateway()
    link.engine = RelayEngine(
      gateway: stuck, outbox: link,
      pairing: { RelayEngine.Pairing(baseUrl: "https://mac.tail.ts.net:8443", token: "tok") })
    let restart = Task { @MainActor in
      try await Task.sleep(for: .milliseconds(20))
      link.engine = RelayEngine(
        gateway: slow, outbox: link,
        pairing: { RelayEngine.Pairing(baseUrl: "https://mac.tail.ts.net:8443", token: "tok") })
    }
    await #expect(throws: Problem.requestLost) { try await service.turn(.text("Hi")) }
    _ = try? await restart.value
  }

  @Test func handsOverAnAnswerQueuedWhileTheWatchAppWasAway() async {
    let stuck = StuckGateway()
    link.engine = RelayEngine(
      gateway: stuck, outbox: link,
      pairing: { RelayEngine.Pairing(baseUrl: "https://mac.tail.ts.net:8443", token: "tok") })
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
