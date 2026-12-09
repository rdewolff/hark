import Foundation
import Testing

@testable import WatchCore

/// Time that moves only when the test says, as `vi.useFakeTimers()` does in packages/core.
final class VirtualClock: CallClock {
  private(set) var now: TimeInterval = 0
  private var timers: [(at: TimeInterval, id: Int, action: () -> Void)] = []
  private var next = 0
  private var cancelled: Set<Int> = []

  final class Timer: CallTimer {
    let cancelAction: () -> Void
    init(_ cancel: @escaping () -> Void) { cancelAction = cancel }
    func cancel() { cancelAction() }
  }

  func after(_ seconds: TimeInterval, _ action: @escaping () -> Void) -> CallTimer {
    next += 1
    let id = next
    timers.append((now + seconds, id, action))
    return Timer { [weak self] in self?.cancelled.insert(id) }
  }

  func advance(by seconds: TimeInterval) {
    let end = now + seconds
    while let due = timers.filter({ $0.at <= end && !cancelled.contains($0.id) }).min(by: { $0.at < $1.at }) {
      timers.removeAll { $0.id == due.id }
      now = due.at
      due.action()
    }
    now = end
  }
}

@Suite struct FrameTests {
  @Test func readsFramesWhateverPiecesTheyArriveIn() throws {
    let frames = [
      RelayFrame(type: 0x02, payload: Data(#"{"type":"session.started"}"#.utf8)),
      RelayFrame(type: 0x01, payload: Data(repeating: 7, count: 3_200)),
      RelayFrame(type: 0x04, payload: Data()),
      RelayFrame(type: 0x7f, payload: Data("from a newer gateway".utf8)),
      RelayFrame(type: 0x05, payload: Data()),
    ]
    let bytes = frames.map(RelayFrameParser.encode).reduce(Data(), +)
    for size in [1, 2, 5, 7, 100, bytes.count] {
      var parser = RelayFrameParser()
      var read: [RelayFrame] = []
      for start in stride(from: 0, to: bytes.count, by: size) {
        read += try parser.push(bytes.subdata(in: start..<min(start + size, bytes.count)))
      }
      #expect(read == frames, "in pieces of \(size)")
    }
    #expect(frames.map(\.kind) == [.session, .audio, .flush, nil, .keepalive])
    #expect(frames[0].json?["type"] as? String == "session.started")
  }

  /// Lengths over the limit, including those with the top bit set, which a 32-bit watch
  /// (arm64_32) used to turn into a negative Int that passed the check and crashed the app.
  @Test(arguments: [0x8000_0000, 0xffff_ffff, UInt32(RelayFrameParser.maxPayload) + 1] as [UInt32])
  func refusesALengthNoFrameHas(_ length: UInt32) {
    var parser = RelayFrameParser()
    var bytes = Data([0x01])
    withUnsafeBytes(of: length.bigEndian) { bytes.append(contentsOf: $0) }
    #expect(throws: RelayFrameParser.Malformed.self) { try parser.push(bytes) }
  }

  @Test func readsTheLengthUnsigned() {
    #expect(RelayFrameParser.length(Data([0x80, 0, 0, 0])) == 0x8000_0000)
    #expect(RelayFrameParser.length(Data([0xff, 0xff, 0xff, 0xff])) == 0xffff_ffff)
    #expect(RelayFrameParser.length(Data([0, 0, 0x0c, 0x80])) == 3_200)
    // From inside a larger buffer, as the parser reads it.
    let buffer = Data([0x01, 0, 0, 0x0c, 0x80, 9])
    #expect(RelayFrameParser.length(buffer[1..<5]) == 3_200)
  }
}

/// The cases of packages/core/test/core.test.ts "CallStateMachine", with the same timings.
@Suite struct CallStateMachineTests {
  @Test func derivesPhasesAndCaptionsFromSessionEvents() {
    let clock = VirtualClock()
    var events: [CallEvent] = []
    let machine = CallStateMachine(clock: clock) { events.append($0) }
    let phases = {
      events.compactMap { event -> CallPhase? in
        if case .phase(let phase, _) = event { return phase }
        return nil
      }
    }
    machine.handle(["type": "session.started"])
    machine.handle(["type": "session.input_transcript.delta", "delta": "Start a "])
    machine.handle(["type": "session.input_transcript.delta", "delta": "thread"])
    machine.handle(["type": "session.delegation.created", "delegation": ["id": "d1"]])
    machine.handle(["type": "session.output_transcript.delta", "delta": "On it."])
    clock.advance(by: 0.8)
    machine.handle(["type": "response.event", "delegation_id": "d1", "event": ["type": "response.completed"]])
    clock.advance(by: 1.6)
    machine.handle(["type": "session.paused"])
    #expect(phases() == [.standby, .listening, .working, .speaking, .working, .listening, .standby])
    let captions = events.filter {
      if case .caption = $0 { return true }
      return false
    }
    #expect(captions.last == .caption(role: .assistant, text: "On it.", final: false))
    #expect(captions.contains(.caption(role: .user, text: "Start a thread", final: true)))
    machine.close("hung_up")
    #expect(events.last == .phase(.closed, reason: "hung_up"))
  }

  @Test func staysWorkingWhileAContinuationFollows() {
    let clock = VirtualClock()
    let machine = CallStateMachine(clock: clock) { _ in }
    machine.handle(["type": "session.started"])
    machine.handle(["type": "response.event", "delegation_id": "d", "event": ["type": "response.created"]])
    machine.handle(["type": "response.event", "delegation_id": "d", "event": ["type": "response.completed"]])
    clock.advance(by: 0.5)
    machine.handle(["type": "response.event", "delegation_id": "d", "event": ["type": "response.created"]])
    clock.advance(by: 2)
    #expect(machine.phase == .working)
  }

  @Test func readsTheGatewaysCutDownEvents() {
    // As the relay sends them: only ids, plus the gateway's own pause and resume.
    let clock = VirtualClock()
    let machine = CallStateMachine(clock: clock) { _ in }
    machine.handle(["type": "session.started", "event_id": "e1", "session": ["id": "live_1"]])
    machine.handle(["type": "session.resumed", "event_id": "hark_1"])
    #expect(machine.phase == .listening)
    machine.handle([
      "type": "response.event", "event_id": "e2", "delegation_id": "d",
      "event": ["type": "response.created", "response": ["id": "r", "status": "in_progress"]],
    ])
    #expect(machine.phase == .working)
    machine.handle(["type": "session.paused", "event_id": "hark_2"])
    machine.tool("running")
    machine.tool("done")
    machine.handle([
      "type": "response.event", "event_id": "e3", "delegation_id": "d",
      "event": ["type": "response.done", "response": ["id": "r", "status": "completed"]],
    ])
    clock.advance(by: 1.6)
    #expect(machine.phase == .standby)
  }

  @Test func forgetsToolsThatNeverReportedDone() {
    let clock = VirtualClock()
    let machine = CallStateMachine(clock: clock) { _ in }
    machine.handle(["type": "session.started"])
    machine.tool("running")
    #expect(machine.phase == .working)
    clock.advance(by: 46)
    #expect(machine.phase == .standby)
  }
}

/// The watch's microphone and speaker, for tests.
@MainActor
final class FakeCallAudio: CallAudio {
  var echoCancelled = true
  var playing = false
  var started = false
  var stopped = false
  var played: [Data] = []
  var flushes = 0
  private var onChunk: ((Data) -> Void)?
  private var spoken = 0

  var isPlaying: Bool { playing }
  func start(onChunk: @escaping (Data) -> Void) throws {
    started = true
    self.onChunk = onChunk
  }
  func stop() { stopped = true }
  func play(_ pcm: Data) { played.append(pcm) }
  func flush() {
    flushes += 1
    playing = false
  }
  /// `count` chunks of 100 ms, each filled with its number so the stub can tell which arrived.
  func speak(_ count: Int) {
    for _ in 0..<count {
      onChunk?(Data(repeating: UInt8(spoken % 256), count: 3_200))
      spoken += 1
    }
  }
}

/// A live call against the stub's relay call, which plays a fixed script of frames.
@MainActor
@Suite(.serialized) struct LiveCallTests {
  let stub: StubGateway
  let audio = FakeCallAudio()
  let call: LiveCall

  init() throws {
    stub = try StubGateway()
    call = LiveCall(client: GatewayClient(pairing: stub.pairing)!, audio: audio)
  }

  private func wait(_ seconds: Double = 5, until condition: () async -> Bool) async throws {
    let deadline = Date().addingTimeInterval(seconds)
    while await !condition(), Date() < deadline { try await Task.sleep(for: .milliseconds(20)) }
  }

  @Test func playsTheVoiceAndFollowsTheConversation() async throws {
    var events: [CallEvent] = []
    var tools: [String?] = []
    call.onEvent = { events.append($0) }
    call.onTool = { tools.append($0) }
    try await call.start()
    #expect(call.callId?.hasPrefix("relay_") == true)
    #expect(audio.started)
    try await wait { audio.flushes > 0 && audio.played.count >= 20 }
    // Fifteen frames of voice, a flush (the user spoke over it), five more.
    #expect(audio.played.count == 20)
    #expect(audio.played.allSatisfy { $0.count == 3_200 })
    #expect(audio.flushes == 1)
    #expect(events.contains(.caption(role: .user, text: "What's running?", final: true)))
    #expect(events.contains(.phase(.working, reason: nil)))
    #expect(events.contains(.phase(.speaking, reason: nil)))
    #expect(tools.contains("t3_thread_list"))
    // The script ends in standby.
    try await wait { call.phase == .standby }
    #expect(call.phase == .standby)
    var ended: LiveCall.End?
    call.onEnded = { ended = $0 }
    await call.hangUp()
    try await wait { ended != nil }
    #expect(ended == .closed(reason: "close_requested"))
    #expect(audio.stopped)
  }

  @Test func sendsTheMicrophoneInOrder() async throws {
    try await call.start()
    // At the microphone's pace: a tenth of a second at a time.
    for _ in 0..<25 {
      audio.speak(1)
      try await Task.sleep(for: .milliseconds(100))
    }
    let callId = try #require(call.callId)
    try await wait { (try? await self.calls(callId))?["bytes"] as? Int ?? 0 >= 25 * 3_200 }
    let state = try #require(try await calls(callId))
    let seqs = (state["seqs"] as? [Int] ?? []).sorted()
    #expect(seqs == Array(0..<seqs.count), "no gaps, starting at 0")
    #expect(state["bytes"] as? Int == 25 * 3_200)
    await call.setMuted(true)
    try await wait { (try? await self.calls(callId))?["muted"] as? Bool == true }
    #expect(try await calls(callId)?["muted"] as? Bool == true)
    audio.speak(10)
    try await Task.sleep(for: .milliseconds(200))
    #expect(try await calls(callId)?["bytes"] as? Int == 25 * 3_200, "nothing sent while muted")
    await call.hangUp()
  }

  /// A network that falls more than two seconds behind loses the oldest audio, not the newest. Of
  /// forty chunks spoken at once, the first three are on their way at once, the last twenty (two
  /// seconds) wait, and the seventeen between are dropped.
  @Test func dropsTheOldestAudioWhenTheNetworkFallsBehind() async throws {
    try await call.start()
    audio.speak(40)
    let callId = try #require(call.callId)
    try await wait { (try? await self.calls(callId))?["bytes"] as? Int ?? 0 >= 23 * 3_200 }
    let uploads = try #require(try await calls(callId)?["uploads"] as? [[String: Any]])
    let chunks = uploads
      .sorted { $0["seq"] as? Int ?? 0 < $1["seq"] as? Int ?? 0 }
      .flatMap { $0["runs"] as? [[Int]] ?? [] }
    #expect(chunks.map { $0[0] } == [0, 1, 2] + Array(20..<40))
    #expect(chunks.allSatisfy { $0[1] == 3_200 })
    await call.hangUp()
  }

  @Test func holdsTheMicrophoneWhileTheVoicePlaysWithoutEchoCancellation() async throws {
    audio.echoCancelled = false
    try await call.start()
    let callId = try #require(call.callId)
    audio.playing = true
    #expect(call.holdingMicrophone)
    audio.speak(5)
    try await Task.sleep(for: .milliseconds(300))
    #expect(try await calls(callId)?["bytes"] as? Int == 0)
    call.interrupt()
    #expect(!call.holdingMicrophone)
    audio.speak(5)
    try await wait { (try? await self.calls(callId))?["bytes"] as? Int == 5 * 3_200 }
    #expect(try await calls(callId)?["bytes"] as? Int == 5 * 3_200)
    await call.hangUp()
  }

  @Test func reconnectsOnceToASilentStreamThenEnds() async throws {
    try await stub.scenario(["callScript": "silent"])
    call.silenceTimeout = 1
    var ended: LiveCall.End?
    call.onEnded = { ended = $0 }
    try await call.start()
    let callId = try #require(call.callId)
    try await wait(8) { ended != nil }
    #expect(ended == .closed(reason: "connection_lost"))
    #expect(try await calls(callId)?["attaches"] as? Int == 2, "one reconnect")
    try await wait { (try? await self.calls(callId))?["closed"] as? Bool == true }
    #expect(try await calls(callId)?["closed"] as? Bool == true, "the call was ended at the gateway too")
  }

  /// The network goes away for a second and the stream breaks: the one reconnect waits for it
  /// instead of failing at once, and the call goes on.
  @Test func reconnectsOnceTheNetworkIsBack() async throws {
    try await stub.scenario(["callScript": "drop"])
    var ended: LiveCall.End?
    call.onEnded = { ended = $0 }
    try await call.start()
    let callId = try #require(call.callId)
    try await wait(6) { (try? await self.calls(callId))?["attaches"] as? Int == 2 }
    #expect(try await calls(callId)?["attaches"] as? Int == 2)
    try await Task.sleep(for: .seconds(1))
    #expect(ended == nil, "the call goes on")
    #expect(try await calls(callId)?["closed"] as? Bool == false)
    await call.hangUp()
  }

  /// The user ends the call while the gateway is still creating it: once it exists it is ended
  /// there, and neither the stream nor the microphone opens.
  @Test func aHangUpWhileConnectingOpensNothing() async throws {
    try await stub.scenario(["callDelayMs": 1_000])
    var ended: LiveCall.End?
    call.onEnded = { ended = $0 }
    let starting = Task { try await call.start() }
    try await Task.sleep(for: .milliseconds(200))
    await call.hangUp()
    try await starting.value
    #expect(ended == .closed(reason: "hung_up"))
    #expect(!audio.started, "the microphone never opened")
    try await wait { (try? await self.stub.calls())?.first?["closed"] as? Bool == true }
    let created = try #require(try await stub.calls().first)
    #expect(created["closed"] as? Bool == true, "ended at the gateway")
    #expect(created["attaches"] as? Int == 0, "no stream")
    #expect(created["bytes"] as? Int == 0)
  }

  @Test func reportsWhyACallCannotStart() async throws {
    try await stub.scenario(["call": "openai_auth"])
    do {
      try await call.start()
      Issue.record("expected a failure")
    } catch let problem as Problem {
      #expect(problem.text(.cli).hasPrefix("OpenAI rejected the API key"))
    }
    #expect(!audio.started, "the microphone never opened")
  }

  private func calls(_ id: String) async throws -> [String: Any]? {
    try await stub.calls().first { $0["callId"] as? String == id }
  }
}
