import Foundation
import Observation
import WatchKit

/// What the screens show and do. Voice messages, typed messages, threads and the inbox go to the
/// gateway directly or through the iPhone; `GatewayService` decides which.
@MainActor
@Observable
final class AppModel {
  enum Talk: Equatable {
    case idle
    case recording(since: Date)
    case sending
    case working
    case reply(Reply)
    case failed(Failure)
  }

  struct Reply: Equatable {
    let requestId: String
    let turnId: String
    let transcript: String
    let text: String
    /// The gateway's spoken reply and its content type; without one the watch speaks `text`.
    var audio: Data?
    var audioMime: String?
    /// The spoken reply is still on its way from the iPhone.
    var audioToFollow: Bool
  }

  struct Failure: Equatable {
    let problem: Problem
    let retry: Retry
  }

  /// What "Try again" does after a failure (`Problem.retry`).
  enum Retry: Equatable {
    /// The same request again, under its id and through the iPhone only.
    case resend(GatewayService.TurnInput, id: String)
    /// The same message again, as a new request.
    case sendAgain(GatewayService.TurnInput)
    /// Record a new message (nothing was heard in the last one).
    case record
    case none
  }

  private(set) var talk: Talk = .idle
  /// The microphone level while recording, 0 to 1.
  private(set) var level: Double = 0
  private(set) var playing = false
  private(set) var snapshot: GatewaySnapshot?
  private(set) var threads: [ThreadCard] = []
  private(set) var inbox: [InboxItem] = []
  /// Why the last refresh failed; shown until one works.
  private(set) var refreshProblem: Problem?
  /// Whether Hark on the iPhone is paired: nil until the iPhone said.
  private(set) var paired: Bool?
  private(set) var refreshing = false
  /// Asked for while one ran: the pairing may have changed under it.
  private var refreshAgain = false
  private(set) var clearing = false

  let service: GatewayService
  private let link = PhoneLink()
  /// The iPhone's pairing, and its token for the requests the watch sends itself.
  private let phonePairing: WatchPairing
  private let recorder = Recorder()
  private let player = ReplyPlayer()
  private var meter: Task<Void, Never>?
  /// The next message answers this reply (`answers`), if it is recent enough.
  private var shownReply: ShownReply?

  var audience: Audience { service.audience }
  var setupNotice: String? { snapshot.flatMap(Wording.setupNotice) }
  var pairing: LinkPairing? { service.pairing }
  /// The gateway answers from the watch itself, which the live call needs. Copied from the
  /// chooser after each request, so the screens see it change.
  private(set) var direct = false

  init() {
    let chooser = TransportChooser(probe: { await GatewayClient.health($0, timeout: 3) })
    let service = GatewayService(phone: link, chooser: chooser)
    self.service = service
    phonePairing = WatchPairing(vault: WatchKeychain(), ask: { try await service.credentials() })
    link.onContext = { [weak self] in self?.contextArrived($0) }
    link.onMessage = { [weak self] in self?.service.receive($0) }
    link.onAudioFile = { [weak self] in self?.service.receiveAudioFile(id: $0, data: $1, mime: $2) }
    service.onAudio = { [weak self] in self?.audioArrived($0, $1, mime: $2) }
    service.onUnclaimed = { [weak self] in self?.lateAnswer($0) }
    recorder.onLimit = { [weak self] in self?.finishRecording() }
    player.onChange = { [weak self] in self?.playing = $0 }
  }

  func start() {
    link.activate()
    #if targetEnvironment(simulator)
      // Simulator runs only (never in a device build): a pairing given at launch, for screenshots
      // on a watch that has no paired iPhone.
      let defaults = UserDefaults.standard
      if let baseUrl = defaults.string(forKey: "HarkTestBaseUrl"),
        let token = defaults.string(forKey: "HarkTestToken")
      {
        service.pairing = LinkPairing(baseUrl: baseUrl, token: token)
        paired = true
      }
    #endif
    // The first state needs the pairing, which comes with the session's activation.
    Task {
      await link.ready()
      await refresh()
    }
  }

  func becameActive() {
    Task { await refresh() }
  }

  // MARK: State

  func refresh() async {
    guard !refreshing else {
      refreshAgain = true
      return
    }
    refreshing = true
    repeat {
      refreshAgain = false
      await refreshOnce()
    } while refreshAgain
    refreshing = false
  }

  private func refreshOnce() async {
    defer { direct = service.chooser.known(for: service.pairing) == .direct }
    // The token could not be asked for when the pairing came (the iPhone was away): again now.
    if phonePairing.needsToken { Task { await fetchToken() } }
    do {
      let snapshot = try await service.state()
      self.snapshot = snapshot
      threads = snapshot.threads
      inbox = snapshot.inbox
      refreshProblem = nil
      paired = true
    } catch let problem as Problem {
      if problem == .notPaired {
        refreshProblem = nil
        unpaired()
      } else {
        refreshProblem = problem
      }
    } catch {}
  }

  func clearInbox() async {
    clearing = true
    defer { clearing = false }
    do {
      try await service.clearInbox()
      inbox = []
    } catch let problem as Problem {
      refreshProblem = problem
    } catch {}
  }

  /// The iPhone's context: whether it is paired, and which pairing. The token is asked for by
  /// message when this pairing's is not on the watch yet.
  private func contextArrived(_ context: LinkContext) {
    guard phonePairing.update(context) else { return }
    pairingChanged()
    Task { await fetchToken() }
  }

  private func fetchToken() async {
    if await phonePairing.fetchToken() { pairingChanged() }
  }

  /// The pairing changed, or its token came: the screens and the next requests follow.
  private func pairingChanged() {
    service.pairing = phonePairing.pairing
    direct = false
    if phonePairing.paired == false {
      unpaired()
    } else {
      paired = true
    }
    Task { await refresh() }
  }

  /// Hark on the iPhone was unpaired: nothing of the workspace stays on screen or on the watch.
  private func unpaired() {
    paired = false
    snapshot = nil
    threads = []
    inbox = []
    PendingTurn.clear()
    switch talk {
    case .reply, .failed:
      player.stop()
      talk = .idle
    default: break
    }
  }

  // MARK: Messages

  func talkTapped() {
    switch talk {
    case .idle, .reply, .failed: Task { await startRecording() }
    case .recording: finishRecording()
    case .sending, .working: break
    }
  }

  func startRecording() async {
    player.stop()
    guard await recorder.permission() else { return fail(.microphoneDenied, retry: .none) }
    do {
      try recorder.start()
    } catch {
      return fail(.recordingFailed, retry: .record)
    }
    talk = .recording(since: Date())
    WKInterfaceDevice.current().play(.start)
    meter = Task { @MainActor [weak self] in
      while let self, case .recording = self.talk, !Task.isCancelled {
        self.level = self.recorder.level()
        try? await Task.sleep(for: .milliseconds(50))
      }
    }
  }

  /// Tap to send, or the minute ran out.
  func finishRecording() {
    guard case .recording = talk else { return }
    stopMeter()
    WKInterfaceDevice.current().play(.stop)
    guard let data = recorder.finish(), !data.isEmpty else {
      return fail(.recordingFailed, retry: .record)
    }
    send(.recording(data, mime: Recorder.mime))
  }

  func cancelRecording() {
    stopMeter()
    recorder.cancel()
    talk = .idle
  }

  /// Typed, dictated or scribbled.
  func send(text: String) {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    if case .recording = talk { cancelRecording() }
    send(.text(String(trimmed.prefix(4_000))))
  }

  func retry() {
    guard case .failed(let failure) = talk else { return }
    switch failure.retry {
    case .resend(let input, let id): send(input, id: id, phoneOnly: true)
    case .sendAgain(let input): send(input)
    case .record: Task { await startRecording() }
    case .none: talk = .idle
    }
  }

  func dismiss() {
    player.stop()
    talk = .idle
  }

  func replay() {
    guard case .reply(let reply) = talk else { return }
    say(reply)
  }

  func stopPlayback() {
    player.stop()
  }

  private func send(
    _ input: GatewayService.TurnInput, id: String = UUID().uuidString, phoneOnly: Bool = false
  ) {
    player.stop()
    talk = .sending
    // Through the iPhone, an answer can arrive after this app was suspended; it is shown then.
    PendingTurn.save(id)
    let answers = shownReply?.answers()
    Task { @MainActor in
      do {
        let reply = try await BackgroundTime.keep("Sending a message to Hark") {
          try await self.service.turn(input, id: id, answers: answers, phoneOnly: phoneOnly) {
            if case .sending = self.talk { self.talk = .working }
          }
        }
        PendingTurn.clear()
        show(reply)
      } catch let problem as Problem {
        // The iPhone may still answer these; the answer is shown if it comes.
        if ![.noAnswer, .requestLost, .phoneUnreachable].contains(problem) { PendingTurn.clear() }
        fail(problem, retry: retry(after: problem, input, id: id))
      } catch {
        fail(.recordingFailed, retry: .none)
      }
    }
  }

  private func show(_ reply: GatewayService.TurnReply) {
    threads = reply.response.threads
    inbox = reply.response.inbox
    let shown = Reply(
      requestId: reply.requestId, turnId: reply.response.turnId,
      transcript: reply.response.transcript, text: reply.response.reply, audio: reply.audio,
      audioMime: reply.audioMime, audioToFollow: reply.audioToFollow)
    talk = .reply(shown)
    shownReply = ShownReply(turnId: shown.turnId)
    WKInterfaceDevice.current().play(.notification)
    if shown.audioToFollow {
      Task { @MainActor in
        // The voice did not make it from the iPhone: the watch says the reply itself.
        try? await Task.sleep(for: .seconds(service.audioWait + 2))
        guard case .reply(var late) = self.talk, late.requestId == shown.requestId, late.audioToFollow
        else { return }
        late.audioToFollow = false
        self.talk = .reply(late)
        self.say(late)
      }
    } else {
      say(shown)
    }
  }

  /// Plays the reply once when it arrives, and again on Replay.
  private func say(_ reply: Reply) {
    if let audio = reply.audio {
      player.play(audio, mime: reply.audioMime ?? "audio/mpeg", orSay: reply.text)
    } else {
      player.speak(reply.text)
    }
  }

  /// The spoken reply came after its text, through the iPhone: kept for Replay if the reply is
  /// still showing, and played once if the watch has not begun saying it itself meanwhile.
  private func audioArrived(_ id: String, _ data: Data, mime: String) {
    guard case .reply(var reply) = talk, reply.requestId == id, reply.audio == nil else { return }
    let awaited = reply.audioToFollow
    reply.audio = data
    reply.audioMime = mime
    reply.audioToFollow = false
    talk = .reply(reply)
    if awaited { say(reply) }
  }

  /// An answer the iPhone queued while this app was not running: shown if it answers the last
  /// message sent and nothing else is going on.
  private func lateAnswer(_ event: LinkAssembler.Event) {
    switch event {
    case .body(let id, let status, let body, let audioToFollow):
      guard PendingTurn.matches(id) else { return }
      switch talk {
      case .idle, .failed: break
      default: return
      }
      PendingTurn.clear()
      do {
        let response = try GatewayAnswer(status: status, body: body).decode(TurnResponse.self)
        show(
          GatewayService.TurnReply(
            requestId: id, response: response, audio: nil, audioMime: nil,
            audioToFollow: audioToFollow))
      } catch let problem as Problem {
        fail(problem, retry: .none)
      } catch {}
    case .audio(let id, let data, let mime):
      audioArrived(id, data, mime: mime)
    }
  }

  private func retry(after problem: Problem, _ input: GatewayService.TurnInput, id: String) -> Retry {
    switch problem.retry {
    case .sameRequest: return .resend(input, id: id)
    case .newRequest: return .sendAgain(input)
    case .record: return .record
    case .none: return .none
    }
  }

  private func fail(_ problem: Problem, retry: Retry) {
    stopMeter()
    if problem == .notPaired { unpaired() }
    talk = .failed(Failure(problem: problem, retry: retry))
    WKInterfaceDevice.current().play(.failure)
  }

  private func stopMeter() {
    meter?.cancel()
    meter = nil
    level = 0
  }
}

/// The last message sent, so an answer that arrives after a relaunch can be matched to it.
enum PendingTurn {
  private static let key = "pendingTurn"
  /// An answer older than this is not news any more.
  private static let keepFor: TimeInterval = 30 * 60

  static func save(_ id: String) {
    UserDefaults.standard.set(["id": id, "at": Date().timeIntervalSince1970], forKey: key)
  }

  static func matches(_ id: String) -> Bool {
    guard let saved = UserDefaults.standard.dictionary(forKey: key),
      saved["id"] as? String == id, let at = saved["at"] as? TimeInterval
    else { return false }
    return Date().timeIntervalSince1970 - at < keepFor
  }

  static func clear() {
    UserDefaults.standard.removeObject(forKey: key)
  }
}

/// Asks watchOS for time to finish a request when the wrist goes down while it runs.
enum BackgroundTime {
  static func keep<T>(_ reason: String, _ work: () async throws -> T) async rethrows -> T {
    let done = DispatchSemaphore(value: 0)
    ProcessInfo.processInfo.performExpiringActivity(withReason: reason) { expired in
      // The activity lasts while the first call of this block runs. When time is up the block is
      // called again with `expired`: it releases the first call, so the time goes back at once.
      if expired {
        done.signal()
      } else {
        done.wait()
      }
    }
    defer { done.signal() }
    return try await work()
  }
}
