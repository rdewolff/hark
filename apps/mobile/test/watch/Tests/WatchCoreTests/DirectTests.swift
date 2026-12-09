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
  func notify(_ message: LinkMessage) {}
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
      #expect(!problem.canRetry)
    }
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
