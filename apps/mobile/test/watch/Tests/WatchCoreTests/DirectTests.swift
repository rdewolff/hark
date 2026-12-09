import Foundation
import Testing

@testable import WatchCore

/// The iPhone, for tests where it must not be needed.
@MainActor
final class NoPhone: PhoneChannel {
  var sent: [LinkMessage] = []
  func send(_ message: LinkMessage) async throws -> LinkAck {
    sent.append(message)
    throw Problem.phoneUnreachable
  }
}

/// The watch talking to the gateway itself, over HTTP, against the contract stub.
@MainActor
@Suite(.serialized) struct DirectTests {
  let stub: StubGateway
  let phone = NoPhone()
  let service: GatewayService

  init() throws {
    stub = try StubGateway()
    service = GatewayService(phone: phone, chooser: TransportChooser(probe: { await GatewayClient.health($0, timeout: 2) }))
    service.pairing = stub.pairing
  }

  @Test func usesTheGatewayDirectlyWhenItAnswers() async throws {
    let snapshot = try await service.state()
    #expect(snapshot.threads.count == 4)
    #expect(snapshot.inbox.count == 2)
    #expect(service.chooser.known(for: service.pairing) == .direct)
    #expect(phone.sent.isEmpty)
    let paths = try await stub.log().compactMap { $0["path"] as? String }
    #expect(paths == ["/v1/health", "/v1/state"])
    #expect(try await stub.log().allSatisfy { ($0["userAgent"] as? String)?.hasPrefix("HarkWatch/") == true })
  }

  @Test func sendsATypedMessageAndGetsTheSpokenReply() async throws {
    try await stub.scenario(["turnDelayMs": 50])
    var sent = false
    let reply = try await service.turn(.text("What's running?")) { sent = true }
    #expect(sent)
    #expect(reply.response.transcript == "What's running?")
    #expect(reply.response.reply.hasPrefix("Two threads are working"))
    // About ten seconds of MP3, decoded from the JSON.
    let audio = try #require(reply.audio)
    #expect(audio.count > 100_000)
    #expect(audio.prefix(2) == Data([0xff, 0xfb]))
    #expect(!reply.audioToFollow)
  }

  @Test func sendsARecording() async throws {
    try await stub.scenario(["turnDelayMs": 50])
    let recording = Data(repeating: 1, count: 24_000)
    let reply = try await service.turn(.recording(recording, mime: "audio/mp4"))
    #expect(reply.response.transcript == "What's running right now?")
    let turn = try #require(try await stub.log().last { $0["path"] as? String == "/v1/turns" })
    #expect(turn["contentType"] as? String == "audio/mp4")
    #expect(turn["bytes"] as? Int == 24_000)
    #expect(turn["query"] as? String == "")
    // Without the spoken reply, the query says so.
    let client = try #require(GatewayClient(pairing: stub.pairing))
    let quiet = try await client.turn(recording: recording, mime: "audio/mp4", speak: false).decode(TurnResponse.self)
    #expect(quiet.audio == nil)
  }

  @Test func reportsWhatTheGatewaySays() async throws {
    try await stub.scenario(["turnDelayMs": 0, "turn": "no_speech"])
    await #expect(throws: Problem.gateway(GatewayError(code: "no_speech", message: "Nothing intelligible was heard in the recording.", status: 422))) {
      try await service.turn(.recording(Data(repeating: 0, count: 2_000), mime: "audio/mp4"))
    }
    try await stub.scenario(["turn": "t3_auth_expired"])
    do {
      _ = try await service.turn(.text("Hi"))
      Issue.record("expected a failure")
    } catch let problem as Problem {
      #expect(problem.text(.cli) == "The gateway's T3 Code sign-in expired. Run `hark login` on the host.")
      #expect(problem.retry == .none)
    }
  }

  /// The gateway confirms an action it asked about only in a turn that names the turn that asked.
  @Test func saysWhichReplyAMessageAnswers() async throws {
    try await stub.scenario(["turnDelayMs": 0])
    let asked = try await service.turn(.text("Stop the migration")).response.turnId
    _ = try await service.turn(.text("Yes"), answers: asked)
    _ = try await service.turn(.recording(Data(repeating: 1, count: 2_000), mime: "audio/mp4"), answers: asked)
    let turns = try await stub.log().filter { $0["path"] as? String == "/v1/turns" }
    #expect(turns.first?["turnId"] as? String == asked)
    #expect(turns.map { $0["answers"] as? String } == [nil, asked, asked])
    #expect(turns.last?["query"] as? String == "?answers=\(asked)")
  }

  /// A direct turn whose connection dropped once the gateway had it: it may have run, so it is
  /// not sent again through the iPhone and not offered again, and the iPhone carries the next
  /// requests until the route is checked again.
  @Test func aDirectTurnWithNoAnswerIsNotSentTwice() async throws {
    try await stub.scenario(["dropTurn": true])
    do {
      _ = try await service.turn(.text("Start a thread"))
      Issue.record("expected a failure")
    } catch let problem as Problem {
      guard case .gateway(let error) = problem else {
        Issue.record("expected a network failure, got \(problem)")
        return
      }
      #expect(error.code == "network" && !error.neverSent)
      #expect(problem.retry == .none)
    }
    #expect(phone.sent.isEmpty)
    #expect(service.chooser.known(for: service.pairing) == .phone)
    let turns = try await stub.log().filter { $0["path"] as? String == "/v1/turns" }
    #expect(turns.count == 1 && turns.first?["dropped"] as? Bool == true)
  }

  /// "Try again" after the iPhone could not be reached: the request may be on the iPhone, which
  /// alone can tell, so it goes there even though the gateway answers the watch.
  @Test func aResendGoesThroughTheIPhoneOnly() async throws {
    _ = try await service.state()
    #expect(service.chooser.known(for: service.pairing) == .direct)
    await #expect(throws: Problem.phoneUnreachable) {
      try await service.turn(.text("Start a thread"), id: "t1", phoneOnly: true)
    }
    guard case .request(let request)? = phone.sent.first else {
      Issue.record("expected the request to go to the iPhone")
      return
    }
    #expect(request.id == "t1" && phone.sent.count == 1)
    #expect(try await stub.log().allSatisfy { $0["path"] as? String != "/v1/turns" })
  }

  @Test func aRevokedTokenIsUnauthorized() async throws {
    service.pairing = LinkPairing(baseUrl: stub.baseUrl.absoluteString, token: "revoked")
    do {
      _ = try await service.state()
      Issue.record("expected a failure")
    } catch let problem as Problem {
      #expect(problem == .gateway(GatewayError(code: "unauthorized", message: "This device is not paired. Pair it again.", status: 401)))
      #expect(problem.text(.cli).contains("Hark on your iPhone is no longer paired"))
    }
  }

  @Test func marksTheInboxAsRead() async throws {
    #expect(try await service.state().inbox.count == 2)
    try await service.clearInbox()
    #expect(try await service.state().inbox.isEmpty)
  }

  @Test func goesThroughTheIPhoneWhenTheWatchCannotReachTheGateway() async throws {
    try await stub.scenario(["refuseWatch": true])
    await #expect(throws: Problem.phoneUnreachable) { try await service.state() }
    #expect(service.chooser.known(for: service.pairing) == .phone)
    #expect(phone.sent.count == 1)
    // Only the health check was tried directly (URLSession repeats a GET whose connection drops).
    let tried = try await stub.log().compactMap { $0["path"] as? String }
    #expect(!tried.isEmpty && tried.allSatisfy { $0 == "/v1/health" })
  }
}
