import CarPlay

/// What the car's screen shows, as JavaScript decides it (src/carplay.ts).
struct CarPlayState: Equatable {
  struct Call: Equatable {
    /// connecting, listening, speaking or working.
    var state: String
    /// The words for each state.
    var titles: [String: String]
    var muted: Bool
    var ending: Bool
  }

  /// The one line of the screen with no call.
  var status: String
  /// The title of its one button, which starts a call; none when there is nothing to start.
  var action: String?
  var call: Call?

  /// Until JavaScript has loaded, which takes a moment when CarPlay starts the app.
  static let starting = CarPlayState(status: "Starting…", action: nil, call: nil)
}

/// The car's screen: an information template as the root, with a line of status and Call, and the
/// voice control template over it during a call. Apple allows voice apps to record only while the
/// voice control template is up, so it stays up for the whole call.
@available(iOS 26.4, *)
@MainActor
final class CarPlayScreen: NSObject, CPInterfaceControllerDelegate {
  static let voiceStates = ["connecting", "listening", "speaking", "working"]

  /// What a voice template is built from. States are fixed once presented, and so are their
  /// buttons, so a new working title, Mute turning into Unmute, or hanging up takes a new template;
  /// a change of state alone does not.
  private struct Build: Equatable {
    var titles: [String: String]
    var muted: Bool
    var ending: Bool
  }

  private let controller: CPInterfaceController
  private let onCommand: (String) -> Void
  private let root = CPInformationTemplate(title: "Hark", layout: .leading, items: [], actions: [])
  private let images: [String: UIImage]
  private var state: CarPlayState
  private var voice: CPVoiceControlTemplate?
  private var voiceBuild: Build?
  private var voiceState: String?
  /// A present or dismiss is under way; `update` runs again when it ends.
  private var transitioning = false
  /// Presents CarPlay refused in a row during this call. A refused present is asked again after a
  /// pause, and only a few times: a refusal that lasts must not become a loop of presents.
  private var refusals = 0
  private static let maxRefusals = 3

  init(controller: CPInterfaceController, state: CarPlayState, onCommand: @escaping (String) -> Void) {
    self.controller = controller
    self.onCommand = onCommand
    self.state = state
    let scale = controller.carTraitCollection.displayScale
    images = Dictionary(uniqueKeysWithValues: Self.voiceStates.map {
      ($0, CarPlayArt.image(for: $0, scale: scale > 0 ? scale : 2))
    })
    super.init()
    // The app's look: dark, like its icon and the voice images.
    controller.prefersDarkUserInterfaceStyle = true
    controller.delegate = self
    // Nothing is presented over a root that is not there yet.
    transitioning = true
    controller.setRootTemplate(root, animated: false) { [weak self] _, _ in
      DispatchQueue.main.async {
        MainActor.assumeIsolated {
          self?.transitioning = false
          self?.update()
        }
      }
    }
    showRoot(state)
  }

  func show(_ next: CarPlayState) {
    if next.status != state.status || next.action != state.action { showRoot(next) }
    state = next
    update()
  }

  private func showRoot(_ state: CarPlayState) {
    root.items = [CPInformationItem(title: state.status, detail: nil)]
    root.actions = state.action.map { title in
      [CPTextButton(title: title, textStyle: .confirm) { [weak self] _ in self?.onCommand("call") }]
    } ?? []
  }

  private func update() {
    guard !transitioning else { return }
    guard let call = state.call else {
      refusals = 0
      if voice != nil { dismissVoice() }
      return
    }
    let build = Build(titles: call.titles, muted: call.muted, ending: call.ending)
    guard let voice, voiceBuild == build else {
      replaceVoice(for: call, build: build)
      return
    }
    if voiceState != call.state {
      voiceState = call.state
      voice.activateVoiceControlState(withIdentifier: call.state)
    }
  }

  /// A template starts in its first state, so the current one goes first and needs no activation.
  static func voiceTemplate(
    for call: CarPlayState.Call,
    images: [String: UIImage],
    onCommand: @escaping (String) -> Void
  ) -> CPVoiceControlTemplate {
    let order = [call.state] + voiceStates.filter { $0 != call.state }
    return CPVoiceControlTemplate(voiceControlStates: order.map { id in
      let state = CPVoiceControlState(
        identifier: id,
        titleVariants: call.titles[id].map { [$0] },
        image: images[id],
        repeats: true
      )
      state.actionButtons = buttons(for: call, onCommand: onCommand)
      return state
    })
  }

  private func replaceVoice(for call: CarPlayState.Call, build: Build) {
    let template = Self.voiceTemplate(for: call, images: images) { [weak self] command in
      self?.onCommand(command)
    }
    let replacing = voice != nil
    voice = template
    voiceBuild = build
    voiceState = call.state
    transitioning = true
    if replacing {
      controller.dismissTemplate(animated: false) { [weak self] _, _ in
        DispatchQueue.main.async {
          MainActor.assumeIsolated { self?.present(template, animated: false) }
        }
      }
    } else {
      present(template, animated: true)
    }
  }

  private func present(_ template: CPVoiceControlTemplate, animated: Bool) {
    controller.presentTemplate(template, animated: animated) { [weak self] shown, _ in
      DispatchQueue.main.async {
        MainActor.assumeIsolated {
          guard let self else { return }
          if shown {
            self.refusals = 0
            self.transitioning = false
            self.update()
            return
          }
          if self.voice === template { self.voice = nil }
          self.refusals += 1
          guard self.refusals <= Self.maxRefusals else {
            // Given up for now: the next change of state asks once more.
            self.transitioning = false
            return
          }
          DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
            MainActor.assumeIsolated {
              self.transitioning = false
              self.update()
            }
          }
        }
      }
    }
  }

  private func dismissVoice() {
    voice = nil
    voiceBuild = nil
    voiceState = nil
    transitioning = true
    controller.dismissTemplate(animated: true) { [weak self] _, _ in
      DispatchQueue.main.async {
        MainActor.assumeIsolated {
          self?.transitioning = false
          self?.update()
        }
      }
    }
  }

  private static func buttons(
    for call: CarPlayState.Call,
    onCommand: @escaping (String) -> Void
  ) -> [CPButton] {
    let mute = CPButton(image: symbol(call.muted ? "mic.fill" : "mic.slash.fill")) { _ in
      onCommand(call.muted ? "unmute" : "mute")
    }
    mute.title = call.muted ? "Unmute" : "Mute"
    let end = CPButton(image: symbol("phone.down.fill")) { _ in onCommand("end") }
    end.title = "End"
    for button in [mute, end] { button.isEnabled = !call.ending }
    return [mute, end]
  }

  private static func symbol(_ name: String) -> UIImage {
    let configuration = UIImage.SymbolConfiguration(pointSize: 22, weight: .semibold)
    return UIImage(systemName: name, withConfiguration: configuration) ?? UIImage()
  }

  // MARK: CPInterfaceControllerDelegate

  /// CarPlay can take a presented template down by itself; a call keeps it up.
  func templateDidDisappear(_ aTemplate: CPTemplate, animated: Bool) {
    guard aTemplate === voice, !transitioning else { return }
    voice = nil
    update()
  }
}
