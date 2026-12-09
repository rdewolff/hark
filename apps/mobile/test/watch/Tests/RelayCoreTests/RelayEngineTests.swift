import Foundation
import Testing

@testable import RelayCore

/// The gateway, answering when the test says so.
final class FakeGateway: RelayEngine.Gateway {
  var requests: [RelayEngine.HTTPRequest] = []
  var pending: [(RelayEngine.HTTPResponse) -> Void] = []

  func send(_ request: RelayEngine.HTTPRequest, completion: @escaping (RelayEngine.HTTPResponse) -> Void) {
    requests.append(request)
    pending.append(completion)
  }

  func answer(_ status: Int, _ json: Any) {
    let body = (try? JSONSerialization.data(withJSONObject: json)) ?? Data()
    pending.removeFirst()(RelayEngine.HTTPResponse(status: status, body: body))
  }

  func fail(_ reason: String, neverSent: Bool) {
    pending.removeFirst()(.unreachable(reason, neverSent: neverSent))
  }
}

/// WatchConnectivity, as the relay uses it.
final class FakeOutbox: RelayEngine.Outbox {
  var isReachable = true
  /// Messages after this many are not acknowledged (the watch went away mid-answer).
  var acknowledgeUpTo = Int.max
  /// The watch's acknowledgements wait until `release()`: an answer stays on its way.
  var holding = false
  var sent: [LinkMessage] = []
  var queued: [LinkMessage] = []
  var files: [(data: Data, metadata: [String: Any])] = []
  private var held: [(Bool) -> Void] = []

  func send(_ message: [String: Any], completion: @escaping (Bool) -> Void) {
    sent.append(LinkMessage(message)!)
    if holding {
      held.append(completion)
    } else {
      completion(sent.count <= acknowledgeUpTo)
    }
  }

  func release() {
    holding = false
    while !held.isEmpty { held.removeFirst()(true) }
  }

  func enqueue(_ message: [String: Any]) {
    queued.append(LinkMessage(message)!)
  }

  func enqueueFile(_ data: Data, metadata: [String: Any]) {
    files.append((data, metadata))
  }
}

@Suite struct RelayEngineTests {
  let gateway = FakeGateway()
  let outbox = FakeOutbox()
  var pairing: RelayEngine.Pairing? = RelayEngine.Pairing(
    baseUrl: "https://mac.tail.ts.net:8443", token: "tok", pairingId: "p1")
  /// The ledger's file, as the app keeps it in Application Support.
  let ledgerFile = FileManager.default.temporaryDirectory
    .appending(path: "hark-relay-tests-\(UUID().uuidString)/turns.json")

  func engine(
    paired: Bool = true, ledger: TurnLedger? = nil, now: @escaping () -> Date = Date.init,
    onBusy: @escaping (Bool) -> Void = { _ in }
  ) -> RelayEngine {
    let pairing = paired ? self.pairing : nil
    return RelayEngine(
      gateway: gateway, outbox: outbox, pairing: { pairing },
      ledger: ledger ?? TurnLedger(file: ledgerFile, now: now), now: now, onBusy: onBusy)
  }

  func poll(_ relay: RelayEngine, _ id: String) -> LinkAck? {
    LinkAck(relay.handle(LinkMessage.poll(id: id).dictionary))
  }

  func turn(_ id: String, _ text: String = "Start a thread to fix the login bug") -> [String: Any] {
    LinkMessage.request(LinkRequest(id: id, route: .turn, text: text, speak: true)).dictionary
  }

  @Test func refusesWithoutAPairing() {
    let reply = engine(paired: false).handle(LinkMessage.request(LinkRequest(id: "1", route: .state)).dictionary)
    #expect(LinkAck(reply) == .refused(.unpaired))
    #expect(gateway.requests.isEmpty)
  }

  @Test func refusesAnotherBuildAndGarbage() {
    let relay = engine()
    #expect(LinkAck(relay.handle(["v": 9, "op": "poll", "id": "x"])) == .refused(.version))
    #expect(LinkAck(relay.handle(["nonsense": true])) == .refused(.malformed))
  }

  @Test func fetchesTheStateAndSendsItBack() throws {
    let relay = engine()
    let reply = relay.handle(LinkMessage.request(LinkRequest(id: "s1", route: .state)).dictionary)
    #expect(LinkAck(reply) == .accepted)
    let request = try #require(gateway.requests.first)
    #expect(request.method == "GET")
    #expect(request.url.absoluteString == "https://mac.tail.ts.net:8443/v1/state")
    #expect(request.headers["authorization"] == "Bearer tok")
    gateway.answer(200, ["threads": [], "inbox": []])
    guard case .result(let result) = try #require(outbox.sent.first) else {
      Issue.record("expected a result")
      return
    }
    #expect(result.id == "s1" && result.status == 200 && result.bodyParts == 0 && result.audioParts == 0)
    #expect(try JSONSerialization.jsonObject(with: #require(result.body)) as? [String: [Int]] == ["threads": [], "inbox": []])
  }

  @Test func sendsATypedTurnAsJson() throws {
    let relay = engine()
    _ = relay.handle(LinkMessage.request(LinkRequest(id: "t", route: .turn, text: "Stop the migration", speak: true)).dictionary)
    let request = try #require(gateway.requests.first)
    #expect(request.method == "POST")
    #expect(request.url.path == "/v1/turns")
    #expect(request.headers["content-type"] == "application/json")
    let body = try JSONSerialization.jsonObject(with: #require(request.body)) as? [String: Any]
    #expect(body?["text"] as? String == "Stop the migration")
    #expect(body?["speak"] as? Bool == true)
    #expect(body?["answers"] == nil, "answers nothing when the watch showed nothing")
  }

  /// The reply the user saw, which the next message answers: in the body, or next to `speak=0`.
  @Test func saysWhichReplyATurnAnswers() throws {
    let relay = engine()
    _ = relay.handle(
      LinkMessage.request(LinkRequest(id: "t", route: .turn, text: "Yes, stop it", speak: true, answers: "turn_9")).dictionary)
    let typed = try #require(gateway.requests.first)
    let body = try JSONSerialization.jsonObject(with: #require(typed.body)) as? [String: Any]
    #expect(body?["answers"] as? String == "turn_9")
    _ = relay.handle(LinkMessage.upload(id: "r", index: 0, data: Data(repeating: 1, count: 100)).dictionary)
    _ = relay.handle(
      LinkMessage.request(LinkRequest(id: "r", route: .turn, mime: "audio/mp4", uploadParts: 1, speak: false, answers: "turn_9")).dictionary)
    let recorded = try #require(gateway.requests.last)
    #expect(recorded.url.query == "speak=0&answers=turn_9")
  }

  @Test func sendsARecordingOnceAllItsPartsAreHere() throws {
    let relay = engine()
    let recording = Data((0..<90_000).map { UInt8($0 % 251) })
    let parts = WatchLink.split(recording)
    #expect(parts.count == 3)
    // A missing part: refused, nothing sent.
    _ = relay.handle(LinkMessage.upload(id: "r", index: 0, data: parts[0]).dictionary)
    let early = relay.handle(
      LinkMessage.request(LinkRequest(id: "r", route: .turn, mime: "audio/mp4", uploadParts: 3, speak: false)).dictionary)
    #expect(LinkAck(early) == .refused(.incomplete))
    #expect(gateway.requests.isEmpty)
    for (index, part) in parts.enumerated().dropFirst().reversed() {
      #expect(LinkAck(relay.handle(LinkMessage.upload(id: "r", index: index, data: part).dictionary)) == .accepted)
    }
    let reply = relay.handle(
      LinkMessage.request(LinkRequest(id: "r", route: .turn, mime: "audio/mp4", uploadParts: 3, speak: false)).dictionary)
    #expect(LinkAck(reply) == .accepted)
    let request = try #require(gateway.requests.first)
    #expect(request.headers["content-type"] == "audio/mp4")
    #expect(request.url.query == "speak=0")
    #expect(request.body == recording)
    #expect(request.timeout >= 60)
  }

  @Test func refusesARecordingOverTheContractsLimit() {
    let relay = engine()
    let big = Data(count: WatchLink.partSize)
    var last: LinkAck?
    for index in 0...(RelayEngine.maxUpload / WatchLink.partSize) {
      last = LinkAck(relay.handle(LinkMessage.upload(id: "big", index: index, data: big).dictionary))
    }
    #expect(last == .refused(.malformed))
  }

  /// A spoken reply of realistic length: about eight seconds of MP3 at 128 kbit/s.
  @Test func sendsTheReplyTextFirstAndTheAudioInParts() throws {
    let relay = engine()
    _ = relay.handle(LinkMessage.request(LinkRequest(id: "t", route: .turn, text: "What's running?", speak: true)).dictionary)
    let mp3 = Data((0..<128_000).map { UInt8($0 % 256) })
    gateway.answer(200, [
      "turnId": "turn_1", "transcript": "What's running?",
      "reply": "Two threads are working. The migration finished ten minutes ago.",
      "audio": ["mime": "audio/mpeg", "base64": mp3.base64EncodedString()],
      "threads": [], "inbox": [],
    ])
    #expect(outbox.sent.count == 1 + 4)
    guard case .result(let head) = outbox.sent[0] else {
      Issue.record("the reply's text comes first")
      return
    }
    #expect(head.audioParts == 4 && head.audioMime == "audio/mpeg" && head.bodyParts == 0)
    let json = try JSONSerialization.jsonObject(with: #require(head.body)) as? [String: Any]
    #expect(json?["reply"] as? String == "Two threads are working. The migration finished ten minutes ago.")
    #expect(json?["audio"] is NSNull)
    #expect(head.body!.count < 1_000)
    var audio = Data()
    for (index, message) in outbox.sent.dropFirst().enumerated() {
      guard case .part(let id, .audio, let at, let data) = message else {
        Issue.record("expected audio parts")
        return
      }
      #expect(id == "t" && at == index && data.count <= WatchLink.partSize)
      #expect(message.dictionary.description.count > 0)
      audio.append(data)
    }
    #expect(audio == mp3)
  }

  @Test func neverRunsTheSameRequestTwiceWhileItHasTheAnswer() {
    let relay = engine()
    #expect(LinkAck(relay.handle(turn("t"))) == .accepted)
    #expect(LinkAck(relay.handle(turn("t"))) == .accepted)
    #expect(gateway.requests.count == 1)
    gateway.answer(200, ["turnId": "x"])
    #expect(outbox.sent.count == 1)
    // Asked again after it was answered: the answer is sent again, the turn is not run again.
    #expect(LinkAck(relay.handle(turn("t"))) == .accepted)
    #expect(gateway.requests.count == 1)
    #expect(outbox.sent.count == 2)
  }

  /// iOS ended the app between the turn and the watch asking again: the new app has no answer and
  /// does not run the turn a second time, whether it had finished or not.
  @Test func neverRunsATurnTwiceAfterTheAppWasEnded() {
    let first = engine()
    _ = first.handle(turn("done"))
    gateway.answer(200, ["turnId": "x"])
    _ = first.handle(turn("running"))
    #expect(gateway.requests.count == 2)
    let restarted = engine()
    #expect(LinkAck(restarted.handle(turn("done"))) == .refused(.lost))
    #expect(LinkAck(restarted.handle(turn("running"))) == .refused(.lost))
    #expect(poll(restarted, "done") == .pending(.lost))
    #expect(gateway.requests.count == 2)
    // A request the old app never got is run as usual.
    #expect(LinkAck(restarted.handle(turn("new"))) == .accepted)
    #expect(gateway.requests.count == 3)
  }

  /// Answers are kept 10 minutes; the turn's id is kept for a day, so the request is not run again.
  @Test func neverRunsATurnTwiceAfterItsAnswerWasForgotten() {
    var now = Date(timeIntervalSince1970: 0)
    let relay = engine(now: { now })
    _ = relay.handle(turn("t"))
    gateway.answer(200, ["turnId": "x"])
    now = now.addingTimeInterval(RelayEngine.keepFor + 1)
    #expect(poll(relay, "t") == .pending(.lost))
    #expect(LinkAck(relay.handle(turn("t"))) == .refused(.lost))
    #expect(gateway.requests.count == 1)
  }

  @Test func theLedgerKeepsATurnForADayOnDisk() throws {
    var now = Date(timeIntervalSince1970: 0)
    TurnLedger(file: ledgerFile, now: { now }).add("t")
    let reread = TurnLedger(file: ledgerFile, now: { now })
    #expect(reread.contains("t"))
    #expect(!reread.contains("other"))
    now = now.addingTimeInterval(TurnLedger.keepFor + 1)
    #expect(!TurnLedger(file: ledgerFile, now: { now }).contains("t"))
    // A ledger that cannot be read (before the first unlock) refuses rather than runs a turn twice.
    let unreadable = ledgerFile.deletingLastPathComponent().appending(path: "locked.json")
    try FileManager.default.createDirectory(at: unreadable, withIntermediateDirectories: true)
    #expect(TurnLedger(file: unreadable).contains("anything"))
  }

  @Test func queuesTheAnswerForAWatchThatIsNotRunning() throws {
    let relay = engine()
    outbox.isReachable = false
    _ = relay.handle(LinkMessage.request(LinkRequest(id: "t", route: .turn, text: "Hi", speak: true)).dictionary)
    let mp3 = Data(repeating: 3, count: 50_000)
    gateway.answer(200, ["turnId": "x", "audio": ["mime": "audio/mpeg", "base64": mp3.base64EncodedString()]])
    #expect(outbox.sent.isEmpty)
    #expect(outbox.queued.count == 1)
    let file = try #require(outbox.files.first)
    #expect(outbox.files.count == 1)
    #expect(file.data == mp3)
    let metadata = try #require(LinkAudioFile.read(file.metadata))
    #expect(metadata.id == "t" && metadata.mime == "audio/mpeg")
  }

  @Test func queuesWhatIsLeftWhenTheWatchGoesAwayMidAnswer() {
    let relay = engine()
    outbox.acknowledgeUpTo = 2
    _ = relay.handle(LinkMessage.request(LinkRequest(id: "t", route: .turn, text: "Hi", speak: true)).dictionary)
    let mp3 = Data(repeating: 3, count: 100_000)
    gateway.answer(200, ["turnId": "x", "audio": ["mime": "audio/mpeg", "base64": mp3.base64EncodedString()]])
    // Head and first audio part went; the second was not acknowledged, so the audio goes as a file.
    #expect(outbox.sent.count == 3)
    #expect(outbox.queued.isEmpty)
    #expect(outbox.files.count == 1)
  }

  @Test func pollsSayWhereTheAnswerIs() {
    let relay = engine()
    #expect(poll(relay, "t") == .pending(.unknown))
    _ = relay.handle(LinkMessage.request(LinkRequest(id: "t", route: .state)).dictionary)
    #expect(poll(relay, "t") == .pending(.working))
    outbox.holding = true
    gateway.answer(200, [:] as [String: Any])
    #expect(outbox.sent.count == 1, "on its way, not acknowledged yet")
    #expect(poll(relay, "t") == .pending(.sent))
    #expect(outbox.sent.count == 1, "a poll meanwhile does not send it again")
    outbox.release()
    // Asked after it was delivered: sent again, for a watch that lost it.
    #expect(poll(relay, "t") == .pending(.sent))
    #expect(outbox.sent.count == 2)
  }

  /// The watch asks after a voice every 4 seconds while its parts travel: each poll used to send
  /// the result and every part again from the first, alongside the delivery under way.
  @Test func aPollWhileTheVoiceTravelsDoesNotSendItAgain() {
    let relay = engine()
    _ = relay.handle(turn("t", "What's running?"))
    outbox.holding = true
    let mp3 = Data((0..<128_000).map { UInt8($0 % 256) })
    gateway.answer(200, ["turnId": "x", "audio": ["mime": "audio/mpeg", "base64": mp3.base64EncodedString()]])
    for _ in 0..<3 { #expect(poll(relay, "t") == .pending(.sent)) }
    outbox.release()
    #expect(outbox.sent.count == 1 + 4, "the result and four parts, once")
  }

  @Test func forgetsAnswersAfterTenMinutes() {
    var now = Date(timeIntervalSince1970: 0)
    let relay = engine(now: { now })
    _ = relay.handle(LinkMessage.request(LinkRequest(id: "s", route: .state)).dictionary)
    gateway.answer(200, [:] as [String: Any])
    now = now.addingTimeInterval(RelayEngine.keepFor + 1)
    #expect(poll(relay, "s") == .pending(.unknown))
  }

  @Test(arguments: [false, true]) func reportsAGatewayItCannotReach(neverSent: Bool) throws {
    let relay = engine()
    _ = relay.handle(LinkMessage.request(LinkRequest(id: "s", route: .state)).dictionary)
    gateway.fail("The Internet connection appears to be offline.", neverSent: neverSent)
    guard case .result(let result) = try #require(outbox.sent.first) else {
      Issue.record("expected a result")
      return
    }
    #expect(result.status == 0)
    let json = try JSONSerialization.jsonObject(with: #require(result.body)) as? [String: [String: Any]]
    #expect(json?["error"]?["code"] as? String == "network")
    #expect(json?["error"]?["neverSent"] as? Bool == neverSent)
  }

  @Test func handsTheTokenOverOnlyInAnAnswer() {
    #expect(
      LinkAck(engine().handle(LinkMessage.token.dictionary))
        == .token(LinkCredentials(pairingId: "p1", baseUrl: "https://mac.tail.ts.net:8443", token: "tok")))
    #expect(LinkAck(engine(paired: false).handle(LinkMessage.token.dictionary)) == .refused(.unpaired))
    #expect(gateway.requests.isEmpty)
  }

  @Test func holdsTheAppAwakeWhileItWorks() {
    var changes: [Bool] = []
    let relay = engine(onBusy: { changes.append($0) })
    _ = relay.handle(LinkMessage.request(LinkRequest(id: "a", route: .state)).dictionary)
    _ = relay.handle(LinkMessage.request(LinkRequest(id: "b", route: .clearInbox)).dictionary)
    #expect(changes == [true])
    gateway.answer(200, [:] as [String: Any])
    #expect(changes == [true])
    gateway.answer(204, [:] as [String: Any])
    #expect(changes == [true, false])
  }

  @Test func clearsTheInbox() throws {
    _ = engine().handle(LinkMessage.request(LinkRequest(id: "c", route: .clearInbox)).dictionary)
    let request = try #require(gateway.requests.first)
    #expect(request.method == "DELETE" && request.url.path == "/v1/inbox")
  }

  @Test func largeStateTravelsInParts() {
    let relay = engine()
    _ = relay.handle(LinkMessage.request(LinkRequest(id: "s", route: .state)).dictionary)
    let threads = (0..<400).map { ["threadId": "t\($0)", "title": String(repeating: "x", count: 200)] }
    gateway.answer(200, ["threads": threads])
    guard case .result(let head) = outbox.sent.first else {
      Issue.record("expected a result")
      return
    }
    #expect(head.body == nil && head.bodyParts > 1 && head.bodyParts == outbox.sent.count - 1)
  }
}
