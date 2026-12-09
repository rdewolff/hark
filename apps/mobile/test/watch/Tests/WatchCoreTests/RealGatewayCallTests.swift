import Foundation
import Testing

@testable import WatchCore

// A relay call through a running gateway that uses its own fake OpenAI (the gateway with its test
// fakes): the fake speaks on the call, and checks what reached it. Opt-in, with the addresses of
// RealGatewayTests (LinkTests) and HARK_GATEWAY_CONTROL, the fake's control routes.

private let env = ProcessInfo.processInfo.environment

@MainActor
@Suite(
  .enabled(
    if: env["HARK_GATEWAY_URL"] != nil && env["HARK_GATEWAY_TOKEN"] != nil
      && env["HARK_GATEWAY_CONTROL"] != nil))
struct RealGatewayCallTests {
  let control = URL(string: env["HARK_GATEWAY_CONTROL"] ?? "http://127.0.0.1")!

  private func post(_ path: String, _ json: [String: Any]) async throws {
    var request = URLRequest(url: control.appending(path: path))
    request.httpMethod = "POST"
    request.httpBody = try JSONSerialization.data(withJSONObject: json)
    _ = try await URLSession.shared.data(for: request)
  }

  /// What the gateway sent to the fake OpenAI, in order.
  private func received() async throws -> [[String: Any]] {
    var request = URLRequest(url: control.appending(path: "received"))
    request.httpMethod = "POST"
    let (data, _) = try await URLSession.shared.data(for: request)
    return try JSONSerialization.jsonObject(with: data) as? [[String: Any]] ?? []
  }

  private func wait(_ seconds: Double = 5, until condition: () async throws -> Bool) async throws {
    let deadline = Date().addingTimeInterval(seconds)
    while try await !condition(), Date() < deadline { try await Task.sleep(for: .milliseconds(50)) }
  }

  @Test func aRelayCallRunsThroughTheGateway() async throws {
    let pairing = LinkPairing(baseUrl: env["HARK_GATEWAY_URL"]!, token: env["HARK_GATEWAY_TOKEN"]!)
    let audio = FakeCallAudio()
    let call = LiveCall(client: try #require(GatewayClient(pairing: pairing)), audio: audio)
    var events: [CallEvent] = []
    var ended: LiveCall.End?
    call.onEvent = { events.append($0) }
    call.onEnded = { ended = $0 }
    let before = try await received().count
    try await call.start()
    // The gateway answers once OpenAI confirmed the session; the stream replays session.started.
    try await wait { call.phase != .connecting }
    #expect([.listening, .standby].contains(call.phase))

    // The fake speaks: words and a fifth of a second of voice.
    try await post("emit", ["type": "session.output_transcript.delta", "delta": "Two threads are working."])
    let voice = Data(repeating: 1, count: 6_400)
    try await post("emit", ["type": "session.output_audio.delta", "delta": voice.base64EncodedString()])
    try await wait { audio.played.reduce(0) { $0 + $1.count } >= voice.count }
    #expect(audio.played.reduce(Data(), +) == voice)
    #expect(events.contains(.caption(role: .assistant, text: "Two threads are working.", final: false)))

    // The microphone reaches OpenAI, then mute stops it there.
    audio.speak(3)
    try await wait { try await received().dropFirst(before).contains { $0["type"] as? String == "session.input_audio.append" } }
    #expect(try await received().dropFirst(before).contains { $0["type"] as? String == "session.input_audio.append" })
    await call.setMuted(true)
    try await wait { try await received().dropFirst(before).contains { $0["type"] as? String == "session.input_audio.mute" } }
    #expect(try await received().dropFirst(before).contains { $0["type"] as? String == "session.input_audio.mute" })

    // Hanging up closes the session; OpenAI's confirmation comes back on the stream.
    await call.hangUp()
    try await wait(10) { ended != nil }
    #expect(ended == .closed(reason: "close_requested"))
    #expect(try await received().dropFirst(before).contains { $0["type"] as? String == "session.close" })
  }
}
