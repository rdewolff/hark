import AVFAudio
import Observation
import SwiftUI
import WatchKit

/// The live call (experimental): what the call screen shows and does.
@MainActor
@Observable
final class CallModel {
  enum Stage: Equatable {
    case idle
    case starting
    case live
    case ending
  }

  private(set) var stage: Stage = .idle
  private(set) var phase: CallPhase = .connecting
  /// The last caption line, and who spoke it.
  private(set) var caption = ""
  private(set) var captionRole: CaptionRole?
  private(set) var muted = false
  private(set) var tool: String?
  /// Half duplex: the microphone waits while the voice plays.
  private(set) var holding = false
  /// Why the last call could not start or ended, when that is worth saying.
  private(set) var message: String?

  private var call: LiveCall?
  private var poll: Timer?

  var phaseText: String {
    if phase == .working, let tool { return Labels.tool(tool) }
    return Labels.phase(phase)
  }

  func start(pairing: LinkPairing, audience: Audience) async {
    guard stage == .idle, let client = GatewayClient(pairing: pairing) else { return }
    message = nil
    caption = ""
    captionRole = nil
    phase = .connecting
    muted = false
    let granted: Bool
    switch AVAudioApplication.shared.recordPermission {
    case .granted: granted = true
    case .denied: granted = false
    default: granted = await AVAudioApplication.requestRecordPermission()
    }
    #if targetEnvironment(simulator)
      let audio: CallAudio = SilentCallAudio.wanted ? SilentCallAudio() : CallAudioEngine()
      let allowed = granted || SilentCallAudio.wanted
    #else
      let audio: CallAudio = CallAudioEngine()
      let allowed = granted
    #endif
    guard allowed else {
      message = Problem.microphoneDenied.text(audience)
      return
    }
    let call = LiveCall(client: client, audio: audio)
    call.onEvent = { [weak self] event in
      guard let self else { return }
      switch event {
      case .phase(let phase, _):
        self.phase = phase
      case .caption(let role, let text, _):
        self.caption = text
        self.captionRole = role
      }
    }
    call.onMuted = { [weak self] in self?.muted = $0 }
    call.onTool = { [weak self] in self?.tool = $0 }
    call.onEnded = { [weak self] end in
      guard let self else { return }
      // A reason not worth telling leaves whatever was said before (why the start failed).
      switch end {
      case .closed(let reason):
        if let text = reason.flatMap({ Wording.closeMessage($0, audience) }) { self.message = text }
      case .failed(let problem):
        self.message = problem.text(audience)
      }
      self.stopped()
      WKInterfaceDevice.current().play(.stop)
    }
    self.call = call
    stage = .starting
    do {
      try await call.start()
      guard self.call === call else { return }
      stage = .live
      WKInterfaceDevice.current().play(.start)
      poll = Timer.scheduledTimer(withTimeInterval: 0.2, repeats: true) { [weak self] _ in
        MainActor.assumeIsolated { self?.holding = self?.call?.holdingMicrophone ?? false }
      }
    } catch let problem as Problem {
      message = problem.text(audience)
      stopped()
    } catch {
      stopped()
    }
  }

  func toggleMute() async {
    await call?.setMuted(!muted)
  }

  func interrupt() {
    call?.interrupt()
    holding = false
  }

  func hangUp() async {
    guard let call, stage == .live || stage == .starting else { return }
    stage = .ending
    await call.hangUp()
  }

  private func stopped() {
    poll?.invalidate()
    poll = nil
    call = nil
    holding = false
    stage = .idle
  }
}

/// Start, the phase, the last caption line, Mute and End. Leaving the screen ends the call.
struct CallView: View {
  @Environment(AppModel.self) private var app
  @State private var call = CallModel()

  var body: some View {
    ScrollView {
      VStack(spacing: 8) {
        switch call.stage {
        case .idle:
          idle
        case .starting:
          ProgressView()
          Text(Labels.phase(.connecting))
            .foregroundStyle(Palette.muted)
        case .live, .ending:
          live
        }
      }
      .frame(maxWidth: .infinity)
    }
    .navigationTitle("Call")
    .containerBackground(Palette.screen, for: .navigation)
    .onDisappear {
      Task { await call.hangUp() }
    }
  }

  @ViewBuilder private var idle: some View {
    if let message = call.message {
      RichText(text: message)
        .font(.footnote)
        .multilineTextAlignment(.center)
    }
    Button {
      guard let pairing = app.pairing else { return }
      Task { await call.start(pairing: pairing, audience: app.audience) }
    } label: {
      Label("Start a call", systemImage: "phone.fill")
        .frame(maxWidth: .infinity)
    }
    .tint(Palette.primary)
    .accessibilityHint("A live voice call with Hark, through the gateway")
    Text("Experimental. The call needs the gateway to be reachable from this watch.")
      .font(.footnote)
      .foregroundStyle(Palette.muted)
      .multilineTextAlignment(.center)
  }

  @ViewBuilder private var live: some View {
    Text(call.phaseText)
      .font(.headline)
      .foregroundStyle(Palette.ringStart)
      .accessibilityAddTraits(.updatesFrequently)
    if !call.caption.isEmpty {
      Text(call.caption)
        .font(.footnote)
        .foregroundStyle(call.captionRole == .user ? Palette.muted : Palette.foreground)
        .lineLimit(3)
        .multilineTextAlignment(.center)
        .accessibilityLabel(call.captionRole == .user ? "You: \(call.caption)" : "Hark: \(call.caption)")
    }
    if call.holding {
      Button("Interrupt", systemImage: "hand.raised.fill") { call.interrupt() }
        .accessibilityHint("Stops the voice so you can speak")
    }
    HStack {
      Button {
        Task { await call.toggleMute() }
      } label: {
        Image(systemName: call.muted ? "mic.slash.fill" : "mic.fill")
      }
      .accessibilityLabel(call.muted ? "Unmute" : "Mute")
      Button(role: .destructive) {
        Task { await call.hangUp() }
      } label: {
        Image(systemName: "phone.down.fill")
      }
      .tint(Palette.danger)
      .disabled(call.stage == .ending)
      .accessibilityLabel("End the call")
    }
  }
}
