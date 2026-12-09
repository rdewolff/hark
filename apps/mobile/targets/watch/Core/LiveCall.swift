import Foundation

/// The watch's sound for a live call: the microphone in, the voice out. `CallAudioEngine` does it
/// with AVAudioEngine; tests and simulator runs use stand-ins.
@MainActor
public protocol CallAudio: AnyObject {
  /// Starts the microphone; `onChunk` gets about 100 ms of PCM16 little-endian, mono, 16 kHz.
  func start(onChunk: @escaping (Data) -> Void) throws
  func stop()
  /// Queues the voice to play: PCM16 little-endian, mono, 16 kHz.
  func play(_ pcm: Data)
  /// Drops the voice not played yet.
  func flush()
  /// Voice is queued or playing.
  var isPlaying: Bool { get }
  /// The microphone does not hear the watch's own voice (voice processing is on).
  var echoCancelled: Bool { get }
}

/// A live call through the gateway's relay (SPEC.md §5.10), the only kind watchOS allows an
/// ordinary app: a long `GET` brings the voice and the events, short `POST`s carry the microphone.
@MainActor
public final class LiveCall: NSObject {
  public enum End: Equatable {
    case closed(reason: String?)
    case failed(Problem)
  }

  /// Phases and captions, as the phone's call reports them.
  public var onEvent: ((CallEvent) -> Void)?
  public var onMuted: ((Bool) -> Void)?
  public var onTool: ((String?) -> Void)?
  public var onEnded: ((End) -> Void)?

  public private(set) var callId: String?
  public private(set) var muted = false
  public var phase: CallPhase { machine?.phase ?? .connecting }

  /// A stream that brings nothing (not even a keepalive, every 5 s) for this long is lost.
  public var silenceTimeout: TimeInterval = 15
  /// How long a hang-up waits for the gateway's closing frames.
  public var closeTimeout: TimeInterval = 15
  /// The one reconnect waits this long: a network that changes (Wi-Fi to cellular, a moment out
  /// of range) is not back at once, and a reconnect that fails too ends the call.
  public var reconnectDelay: TimeInterval = 1.5

  /// About two seconds of microphone may wait for the network; older audio is dropped first.
  static let maxBacklog = 64_000
  /// The contract's largest chunk: one second.
  static let maxChunk = 32_000
  static let maxInFlight = 3

  private let client: GatewayClient
  private let audio: CallAudio
  private let clock: CallClock
  private var machine: CallStateMachine?
  private var parser = RelayFrameParser()
  private var stream: URLSession?
  private var streamTask: URLSessionDataTask?
  private var streamStatus = 0
  private var lastFrameAt: TimeInterval = 0
  /// A reconnect is under way and its stream has not brought a frame yet.
  private var reconnecting = false
  private var watchdog: CallTimer?
  private var closer: CallTimer?
  private var reconnect: CallTimer?
  private var ending = false
  private var ended = false
  /// Hung up before the gateway had created the call: `start` ends it as soon as it exists.
  private var hungUpEarly = false
  private var seq = 0
  private var backlog: [Data] = []
  private var inFlight = 0

  public init(client: GatewayClient, audio: CallAudio, clock: CallClock = DispatchCallClock()) {
    self.client = client
    self.audio = audio
    self.clock = clock
  }

  /// Creates the call (the gateway answers once OpenAI has confirmed the session), opens the
  /// stream, then the microphone. A hang-up meanwhile ends the call as soon as it exists, and
  /// nothing is opened.
  public func start() async throws {
    let body = try JSONSerialization.data(withJSONObject: [
      "transport": "relay", "audio": ["format": "pcm16", "rate": 16_000],
    ])
    let answer = await client.send(
      "POST", "v1/calls", body: body, contentType: "application/json", timeout: 30)
    if hungUpEarly {
      let created = try? answer.decode(CallCreated.self)
      finish(.closed(reason: "hung_up"))
      if let created { _ = await client.send("DELETE", "v1/calls/\(created.callId)", timeout: 10) }
      return
    }
    let created = try answer.decode(CallCreated.self)
    callId = created.callId
    machine = CallStateMachine(clock: clock) { [weak self] in self?.onEvent?($0) }
    openStream()
    do {
      try audio.start { [weak self] in self?.microphone($0) }
    } catch {
      await hangUp()
      throw Problem.microphoneDenied
    }
    tick()
  }

  public func setMuted(_ value: Bool) async {
    guard let callId, !ended else { return }
    muted = value
    if value { backlog = [] }
    onMuted?(value)
    let body = try? JSONSerialization.data(withJSONObject: ["muted": value])
    _ = await client.send(
      "POST", "v1/calls/\(callId)/mute", body: body, contentType: "application/json", timeout: 10)
  }

  /// Without echo cancellation the microphone is held while the voice plays; this drops the
  /// voice so the user can speak.
  public func interrupt() {
    audio.flush()
  }

  /// The microphone is held because the voice is playing and the watch would hear itself.
  public var holdingMicrophone: Bool { !audio.echoCancelled && audio.isPlaying }

  /// `DELETE /v1/calls/:id`, then waits for the closing frames (`session.closed`, then the hub's
  /// `call` closed) on the stream. Before the gateway has answered `start`, the call is ended as
  /// soon as it exists.
  public func hangUp() async {
    guard !ended, !ending else { return }
    guard let callId else {
      hungUpEarly = true
      return
    }
    ending = true
    audio.stop()
    backlog = []
    closer = clock.after(closeTimeout) { [weak self] in self?.finish(.closed(reason: "hung_up")) }
    _ = await client.send("DELETE", "v1/calls/\(callId)", timeout: 10)
  }

  // MARK: The stream

  private func openStream() {
    guard let callId,
      var request = client.makeRequest("GET", "v1/calls/\(callId)/stream", timeout: 30)
    else { return }
    request.setValue("application/octet-stream", forHTTPHeaderField: "accept")
    streamTask?.cancel()
    stream?.invalidateAndCancel()
    let configuration = URLSessionConfiguration.ephemeral
    // URLSession's own limit is for silence between packets; the watchdog below is stricter.
    configuration.timeoutIntervalForRequest = silenceTimeout * 2
    configuration.timeoutIntervalForResource = 24 * 3_600
    let session = URLSession(configuration: configuration, delegate: self, delegateQueue: .main)
    parser = RelayFrameParser()
    streamStatus = 0
    lastFrameAt = clock.now
    stream = session
    streamTask = session.dataTask(with: request)
    streamTask?.resume()
  }

  private func tick() {
    watchdog = clock.after(1) { [weak self] in
      guard let self, !self.ended else { return }
      if self.clock.now - self.lastFrameAt > self.silenceTimeout { self.lost() }
      self.tick()
    }
  }

  /// One reconnect, after `reconnectDelay`; a stream that is lost again before it brought
  /// anything ends the call.
  private func lost() {
    guard !ended, reconnect == nil else { return }
    if ending {
      finish(.closed(reason: "hung_up"))
    } else if reconnecting {
      Task { await self.giveUp() }
    } else {
      reconnecting = true
      // The silence is counted again from the reconnect.
      lastFrameAt = clock.now + reconnectDelay
      reconnect = clock.after(reconnectDelay) { [weak self] in
        guard let self, !self.ended else { return }
        self.reconnect = nil
        if self.ending {
          self.finish(.closed(reason: "hung_up"))
        } else {
          self.openStream()
        }
      }
    }
  }

  private func giveUp() async {
    guard let callId, !ended else { return }
    finish(.closed(reason: "connection_lost"))
    _ = await client.send("DELETE", "v1/calls/\(callId)", timeout: 10)
  }

  private func received(_ data: Data, on task: URLSessionDataTask) {
    guard task === streamTask, !ended else { return }
    guard streamStatus == 200 else { return }
    do {
      for frame in try parser.push(data) { handle(frame) }
    } catch {
      lost()
    }
  }

  private func handle(_ frame: RelayFrame) {
    lastFrameAt = clock.now
    reconnecting = false
    switch frame.kind {
    case .audio:
      if !ending { audio.play(frame.payload) }
    case .session:
      guard let event = frame.json else { return }
      machine?.handle(event)
      switch event["type"] as? String {
      case "session.input_audio.muted":
        muted = true
        onMuted?(true)
      case "session.input_audio.unmuted":
        muted = false
        onMuted?(false)
      default:
        break
      }
    case .hub:
      guard let json = frame.json else { return }
      hub(HubEvent(json: json))
    case .flush:
      // The user spoke over the voice: what has not been played goes, including what came just
      // before this frame.
      audio.flush()
    case .keepalive, nil:
      // A type this build does not know is skipped.
      break
    }
  }

  /// `handleGatewayEvent` in packages/core/src/call.ts. The stream's last frame is always this
  /// call's `call` event with `state: "closed"`.
  private func hub(_ event: HubEvent) {
    switch event {
    case .call(let id, let state, let reason) where id == callId:
      switch state {
      case "closed": finish(.closed(reason: reason))
      case "standby": machine?.handle(["type": "session.paused"])
      case "active": machine?.handle(["type": "session.resumed"])
      default: break
      }
    case .tool(let name, let state):
      machine?.tool(state)
      onTool?(state == "running" ? name : nil)
    default:
      break
    }
  }

  private func finished(_ task: URLSessionTask, error: Error?) {
    guard task === streamTask, !ended else { return }
    if streamStatus == 404 {
      // The gateway no longer knows the call: it ended there.
      finish(.closed(reason: "connection_lost"))
    } else {
      lost()
    }
  }

  private func finish(_ end: End) {
    guard !ended else { return }
    ended = true
    watchdog?.cancel()
    closer?.cancel()
    reconnect?.cancel()
    streamTask?.cancel()
    stream?.invalidateAndCancel()
    audio.stop()
    backlog = []
    if case .closed(let reason) = end { machine?.close(reason) } else { machine?.close(nil) }
    onEnded?(end)
  }

  // MARK: The microphone

  private func microphone(_ chunk: Data) {
    guard !ended, !ending, !muted, !holdingMicrophone else { return }
    backlog.append(chunk)
    var waiting = backlog.reduce(0) { $0 + $1.count }
    while waiting > LiveCall.maxBacklog, let oldest = backlog.first {
      waiting -= oldest.count
      backlog.removeFirst()
    }
    pump()
  }

  /// Chunks go in order, a few at a time; when the network falls behind, what waits goes as one
  /// larger chunk (up to a second). Sequence numbers are given as chunks leave, so they have no
  /// gaps of their own.
  private func pump() {
    guard let callId else { return }
    while inFlight < LiveCall.maxInFlight, !backlog.isEmpty {
      var body = backlog.removeFirst()
      while let next = backlog.first, body.count + next.count <= LiveCall.maxChunk {
        body.append(backlog.removeFirst())
      }
      let number = seq
      seq += 1
      inFlight += 1
      Task { @MainActor in
        let answer = await self.client.send(
          "POST", "v1/calls/\(callId)/audio", body: body, contentType: "application/octet-stream",
          headers: ["x-hark-seq": String(number)], timeout: 10)
        self.inFlight -= 1
        if answer.status == 404 { self.finish(.closed(reason: "connection_lost")) }
        self.pump()
      }
    }
  }
}

extension LiveCall: URLSessionDataDelegate {
  nonisolated public func urlSession(
    _ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
  ) {
    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
    MainActor.assumeIsolated {
      if dataTask === self.streamTask { self.streamStatus = status }
    }
    completionHandler(.allow)
  }

  nonisolated public func urlSession(
    _ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data
  ) {
    MainActor.assumeIsolated { self.received(data, on: dataTask) }
  }

  nonisolated public func urlSession(
    _ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?
  ) {
    MainActor.assumeIsolated { self.finished(task, error: error) }
  }
}
