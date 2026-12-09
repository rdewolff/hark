import Foundation
import RelayCore
import Testing

@testable import WatchCore

// Against a running gateway rather than the stub: the watch's direct path, and the requests the
// iPhone relay builds, answered by the real implementation. Opt-in, because against `hark serve`
// with a real OpenAI key every turn is billed:
//
//   HARK_GATEWAY_URL=http://127.0.0.1:3774 HARK_GATEWAY_TOKEN=<device token> \
//     pnpm --filter @hark/mobile test:watch
//
// HARK_GATEWAY_CONTROL, when set, is the address of a fake OpenAI's control routes (the gateway
// run with its test fakes): it lets the "nothing heard" case run.

private let env = ProcessInfo.processInfo.environment
private let enabled = env["HARK_GATEWAY_URL"] != nil && env["HARK_GATEWAY_TOKEN"] != nil

/// An iPhone relay's gateway over URLSession, as WatchRelay sends it.
final class URLSessionGateway: RelayEngine.Gateway {
  func send(_ request: RelayEngine.HTTPRequest, completion: @escaping (RelayEngine.HTTPResponse) -> Void) {
    var urlRequest = URLRequest(url: request.url, timeoutInterval: request.timeout)
    urlRequest.httpMethod = request.method
    urlRequest.httpBody = request.body
    for (name, value) in request.headers { urlRequest.setValue(value, forHTTPHeaderField: name) }
    URLSession.shared.dataTask(with: urlRequest) { data, response, error in
      let status = (response as? HTTPURLResponse)?.statusCode ?? 0
      completion(
        status == 0
          ? .unreachable(error?.localizedDescription ?? "no answer", neverSent: false)
          : RelayEngine.HTTPResponse(status: status, body: data ?? Data()))
    }.resume()
  }
}

/// Collects what the relay sends to the watch.
final class Inbox: RelayEngine.Outbox {
  var isReachable = true
  var messages: [[String: Any]] = []
  func send(_ message: [String: Any], completion: @escaping (Bool) -> Void) {
    messages.append(message)
    completion(true)
  }
  func enqueue(_ message: [String: Any]) { messages.append(message) }
  func enqueueFile(_ data: Data, metadata: [String: Any]) {}
}

/// A short spoken recording, as the watch makes one: AAC in MPEG-4, mono, 16 kHz.
private func recording() throws -> Data {
  let file = FileManager.default.temporaryDirectory.appending(path: "hark-contract-\(UUID().uuidString).m4a")
  let say = Process()
  say.executableURL = URL(fileURLWithPath: "/usr/bin/say")
  say.arguments = ["-o", file.path, "--file-format=m4af", "--data-format=aac@16000", "What's running right now?"]
  try say.run()
  say.waitUntilExit()
  defer { try? FileManager.default.removeItem(at: file) }
  return try Data(contentsOf: file)
}

@MainActor
@Suite(.enabled(if: enabled), .serialized) struct RealGatewayTests {
  let pairing = WatchCore.LinkPairing(baseUrl: env["HARK_GATEWAY_URL"] ?? "", token: env["HARK_GATEWAY_TOKEN"] ?? "")

  func directService() -> GatewayService {
    let service = GatewayService(phone: NoPhoneAtAll(), chooser: TransportChooser(probe: { await GatewayClient.health($0, timeout: 3) }))
    service.pairing = pairing
    return service
  }

  @Test func theWatchTalksToItDirectly() async throws {
    let service = directService()
    let snapshot = try await service.state()
    #expect(service.chooser.known(for: pairing) == .direct)
    #expect(snapshot.environment.signedIn)
    let typed = try await service.turn(.text("What's running?"))
    #expect(typed.response.transcript == "What's running?")
    #expect(!typed.response.reply.isEmpty)
    if typed.audio != nil { #expect(typed.audioMime?.hasPrefix("audio/") == true) }
    let spoken = try await service.turn(.recording(try recording(), mime: "audio/mp4"))
    #expect(!spoken.response.transcript.isEmpty)
    try await service.clearInbox()
  }

  @Test func theRelaysRequestsAreUnderstood() async throws {
    let inbox = Inbox()
    let engine = RelayEngine(
      gateway: URLSessionGateway(), outbox: inbox,
      pairing: { RelayEngine.Pairing(baseUrl: pairing.baseUrl, token: pairing.token) })
    var assembler = WatchCore.LinkAssembler()
    func answer(_ id: String) async throws -> (status: Int, body: Data) {
      for _ in 0..<600 {
        for message in inbox.messages {
          for event in assembler.accept(WatchCore.LinkMessage(message)!) {
            if case .body(id, let status, let body, _) = event { return (status, body) }
          }
        }
        inbox.messages = []
        try await Task.sleep(for: .milliseconds(100))
      }
      throw Problem.noAnswer
    }
    _ = engine.handle(RelayCore.LinkMessage.request(RelayCore.LinkRequest(id: "s", route: .state)).dictionary)
    let state = try await answer("s")
    #expect(state.status == 200)
    #expect(try JSONDecoder().decode(GatewaySnapshot.self, from: state.body).environment.signedIn)

    _ = engine.handle(
      RelayCore.LinkMessage.request(RelayCore.LinkRequest(id: "t", route: .turn, text: "What's running?", speak: true))
        .dictionary)
    let typed = try await answer("t")
    #expect(typed.status == 200)
    #expect(!(try JSONDecoder().decode(TurnResponse.self, from: typed.body)).reply.isEmpty)

    let audio = try recording()
    for (index, part) in RelayCore.WatchLink.split(audio).enumerated() {
      _ = engine.handle(RelayCore.LinkMessage.upload(id: "r", index: index, data: part).dictionary)
    }
    _ = engine.handle(
      RelayCore.LinkMessage.request(
        RelayCore.LinkRequest(id: "r", route: .turn, mime: "audio/mp4", uploadParts: RelayCore.WatchLink.split(audio).count, speak: false)
      ).dictionary)
    let recorded = try await answer("r")
    #expect(recorded.status == 200)
    let turn = try JSONDecoder().decode(TurnResponse.self, from: recorded.body)
    #expect(turn.audio == nil, "speak=0 leaves the voice out")
  }

  @Test(.enabled(if: env["HARK_GATEWAY_CONTROL"] != nil)) func nothingHeardIsNoSpeech() async throws {
    let control = try #require(env["HARK_GATEWAY_CONTROL"].flatMap(URL.init(string:)))
    func transcript(_ text: String) async throws {
      var request = URLRequest(url: control.appending(path: "transcript"))
      request.httpMethod = "POST"
      request.httpBody = try JSONSerialization.data(withJSONObject: ["transcript": text])
      _ = try await URLSession.shared.data(for: request)
    }
    try await transcript("  ")
    var heard: Problem?
    do {
      _ = try await directService().turn(.recording(try recording(), mime: "audio/mp4"))
    } catch let problem as Problem {
      heard = problem
    }
    try await transcript("What's running right now?")
    let problem = try #require(heard, "expected no_speech")
    #expect(problem.text(.cli) == "Hark didn't catch any words. Hold your watch closer and try again.")
    #expect(problem.canRetry)
  }
}

@MainActor
final class NoPhoneAtAll: PhoneChannel {
  func send(_ message: WatchCore.LinkMessage) async throws -> WatchCore.LinkAck { throw Problem.phoneUnreachable }
  func notify(_ message: WatchCore.LinkMessage) {}
}
