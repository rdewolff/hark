import SwiftUI
import WatchKit

/// The main screen: one large button to talk, then the reply. The secondary actions sit in the
/// bottom corners, where watchOS puts toolbar buttons, so they never cover the button.
struct TalkView: View {
  @Environment(AppModel.self) private var model

  var body: some View {
    content
      .navigationTitle("Hark")
      .toolbar {
        switch model.talk {
        case .recording:
          ToolbarItemGroup(placement: .bottomBar) {
            Button("Cancel", systemImage: "xmark") { model.cancelRecording() }
              .accessibilityLabel("Cancel the recording")
            Spacer()
          }
        case .sending, .working, .failed:
          // A problem screen has its own way out; nothing should cover it.
          ToolbarItem(placement: .bottomBar) { EmptyView() }
        default:
          ToolbarItemGroup(placement: .bottomBar) {
            TextFieldLink(prompt: Text("Message to Hark")) {
              Image(systemName: "keyboard")
            } onSubmit: { text in
              model.send(text: text)
            }
            .accessibilityLabel("Type or dictate a message")
            Spacer()
            // Nothing here depends on refreshed data: a toolbar rebuilt while the text entry is
            // open closes it. The inbox count is the line under the ring.
            NavigationLink {
              ThreadsView()
            } label: {
              Image(systemName: "list.bullet")
            }
            .accessibilityLabel("Threads")
          }
        }
      }
  }

  @ViewBuilder private var content: some View {
    switch model.talk {
    case .idle:
      IdleView()
    case .recording(let since):
      RecordingView(since: since)
    case .sending:
      BusyView(text: "Sending")
    case .working:
      BusyView(text: Labels.phase(.working))
    case .reply(let reply):
      ReplyView(reply: reply)
    case .failed(let failure):
      FailureView(failure: failure)
    }
  }
}

/// The ring, then one line under it: what needs attention, what happened while you were away, or
/// how to start.
private struct IdleView: View {
  @Environment(AppModel.self) private var model
  @Environment(\.dynamicTypeSize) private var textSize

  var body: some View {
    ScrollView {
      VStack(spacing: 6) {
        // Smaller while a notice, or a large text size, needs the room.
        let roomy = model.refreshProblem == nil && model.setupNotice == nil && !textSize.isAccessibilitySize
        Button {
          model.talkTapped()
        } label: {
          TalkRing(mode: .idle, scale: roomy ? 1 : 0.7)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Talk to Hark")
        .accessibilityHint("Records a voice message. Tap again to send it.")
        if let problem = model.refreshProblem {
          NoticeLine(text: problem.text(model.audience))
        } else if let notice = model.setupNotice {
          NoticeLine(text: notice)
        } else if !model.inbox.isEmpty {
          NavigationLink {
            ThreadsView()
          } label: {
            Text(
              model.inbox.count == 1
                ? "1 update while you were away" : "\(model.inbox.count) updates while you were away")
              .font(.footnote)
              .foregroundStyle(Palette.ringStart)
              .multilineTextAlignment(.center)
          }
          .buttonStyle(.plain)
        } else {
          Text("Tap to talk")
            .font(.footnote)
            .foregroundStyle(Palette.muted)
            .accessibilityHidden(true)
        }
      }
      .frame(maxWidth: .infinity)
      .padding(.bottom, 44)
    }
  }
}

private struct RecordingView: View {
  @Environment(AppModel.self) private var model
  let since: Date

  var body: some View {
    ScrollView {
      VStack(spacing: 6) {
        Button {
          model.talkTapped()
        } label: {
          TalkRing(mode: .recording(since), level: model.level)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Send the message")
        .accessibilityValue(Text(since, style: .timer))
        Text("Tap to send")
          .font(.footnote)
          .foregroundStyle(Palette.muted)
          .accessibilityHidden(true)
      }
      .frame(maxWidth: .infinity)
      .padding(.bottom, 44)
    }
  }
}

private struct BusyView: View {
  let text: String

  var body: some View {
    ScrollView {
      VStack(spacing: 8) {
        TalkRing(mode: .busy)
        Text(text)
          .font(.footnote)
          .foregroundStyle(Palette.muted)
      }
      .frame(maxWidth: .infinity)
      .accessibilityElement(children: .ignore)
      .accessibilityLabel(text)
    }
  }
}

private struct ReplyView: View {
  @Environment(AppModel.self) private var model
  let reply: AppModel.Reply

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 8) {
        // The voice's control first, so it can be stopped without scrolling.
        voice
        if !reply.transcript.isEmpty {
          Text(reply.transcript)
            .font(.footnote)
            .foregroundStyle(Palette.muted)
            .accessibilityLabel("You said: \(reply.transcript)")
        }
        Text(reply.text)
          .foregroundStyle(Palette.foreground)
          .accessibilityLabel("Hark: \(reply.text)")
        Button {
          model.talkTapped()
        } label: {
          Label("Talk", systemImage: "mic.fill")
            .frame(maxWidth: .infinity)
        }
        .tint(Palette.primary)
        .accessibilityLabel("Talk to Hark again")
      }
      // Room to scroll the last button above the toolbar's corner buttons.
      .padding(.bottom, 44)
    }
  }

  @ViewBuilder private var voice: some View {
    if reply.audioToFollow {
      Label("Voice on its way", systemImage: "waveform")
        .font(.footnote)
        .foregroundStyle(Palette.muted)
    } else if model.playing {
      Button("Stop", systemImage: "stop.fill") { model.stopPlayback() }
        .controlSize(.small)
        .accessibilityLabel("Stop the spoken reply")
    } else {
      Button("Replay", systemImage: "play.fill") { model.replay() }
        .controlSize(.small)
        .accessibilityLabel("Say the reply again")
    }
  }
}

private struct FailureView: View {
  @Environment(AppModel.self) private var model
  let failure: AppModel.Failure

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 8) {
        Image(systemName: "exclamationmark.triangle.fill")
          .foregroundStyle(Palette.warning)
          .accessibilityHidden(true)
        RichText(text: failure.problem.text(model.audience))
          .accessibilityAddTraits(.isStaticText)
        switch failure.retry {
        case .resend, .sendAgain:
          Button("Try again") { model.retry() }
            .tint(Palette.primary)
        case .record:
          Button("Talk again", systemImage: "mic.fill") { model.retry() }
            .tint(Palette.primary)
        case .none:
          EmptyView()
        }
        if failure.problem == .noAnswer || failure.problem == .requestLost {
          NavigationLink("Threads") { ThreadsView() }
        }
        Button("OK") { model.dismiss() }
      }
      .padding(.bottom, 44)
    }
  }
}

struct NotPairedView: View {
  @Environment(AppModel.self) private var model

  var body: some View {
    ScrollView {
      VStack(spacing: 10) {
        Mark()
          .frame(width: 40, height: 40)
          .accessibilityHidden(true)
        Text(Problem.notPaired.text(.cli))
          .multilineTextAlignment(.center)
          .foregroundStyle(Palette.foreground)
        // Why the last check did not get an answer, if it did not.
        if let problem = model.refreshProblem {
          RichText(text: problem.text(model.audience))
            .font(.footnote)
            .multilineTextAlignment(.center)
        }
        Button("Check again") {
          Task { await model.refresh() }
        }
        .disabled(model.refreshing)
        .accessibilityHint("Asks Hark on your iPhone again")
      }
      .frame(maxWidth: .infinity)
    }
    .navigationTitle("Hark")
  }
}

/// A short line that something needs attention, above the Talk button.
private struct NoticeLine: View {
  let text: String

  var body: some View {
    HStack(alignment: .top, spacing: 6) {
      Image(systemName: "exclamationmark.triangle.fill")
        .foregroundStyle(Palette.warning)
        .font(.footnote)
        .accessibilityHidden(true)
      RichText(text: text)
        .font(.footnote)
        .multilineTextAlignment(.leading)
    }
    .frame(maxWidth: .infinity, alignment: .center)
  }
}

/// The talk button: the Hark mark's ring, with the microphone in it; while recording, a progress
/// ring towards the one-minute limit, the elapsed time, and a halo that follows the voice.
struct TalkRing: View {
  enum Mode: Equatable {
    case idle
    case recording(Date)
    case busy
  }

  let mode: Mode
  var level: Double = 0
  var scale: CGFloat = 1
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var pulse = false

  var body: some View {
    ZStack {
      if case .recording = mode {
        Circle()
          .fill(Palette.primary.opacity(0.28))
          .scaleEffect(1 + 0.22 * level)
          .animation(reduceMotion ? nil : .easeOut(duration: 0.08), value: level)
      }
      switch mode {
      case .recording(let since):
        TimelineView(.periodic(from: since, by: 0.25)) { context in
          let fraction = min(1, context.date.timeIntervalSince(since) / Recorder.limit)
          ZStack {
            Ring(lineWidth: 0.09, opacity: 0.3)
            Ring(lineWidth: 0.09, trim: fraction)
          }
        }
      case .busy:
        Ring(lineWidth: 0.09)
          .opacity(pulse ? 0.45 : 1)
          .animation(reduceMotion ? nil : .easeInOut(duration: 0.9).repeatForever(), value: pulse)
          .onAppear { pulse = true }
      case .idle:
        Ring(lineWidth: 0.09)
      }
      center
    }
    .padding(6)
    .frame(width: TalkRing.diameter * scale, height: TalkRing.diameter * scale)
  }

  /// As large as each watch allows with the title above and two lines of text below.
  static let diameter: CGFloat = {
    let screen = WKInterfaceDevice.current().screenBounds.size
    return min(screen.width * 0.55, screen.height * 0.4)
  }()

  @ViewBuilder private var center: some View {
    switch mode {
    case .idle:
      Image(systemName: "mic.fill")
        .font(.system(size: 30, weight: .semibold))
        .foregroundStyle(Palette.foreground)
    case .recording(let since):
      Text(since, style: .timer)
        .font(.system(.title3, design: .rounded).monospacedDigit())
        .foregroundStyle(Palette.foreground)
    case .busy:
      ProgressView()
        .tint(Palette.foreground)
    }
  }
}

/// The mark from docs/assets/logo.svg, as targets/widget/CallWidget.swift draws it: a gradient
/// ring around a light dot.
struct Mark: View {
  var body: some View {
    ZStack {
      Ring(lineWidth: 4.8 / 41.8)
      Circle()
        .fill(Palette.foreground)
        .scaleEffect(10.8 / 41.8)
    }
  }
}

/// `lineWidth` is a fraction of the ring's diameter.
struct Ring: View {
  let lineWidth: CGFloat
  var trim: Double = 1
  var opacity: Double = 1

  var body: some View {
    GeometryReader { box in
      let width = min(box.size.width, box.size.height) * lineWidth
      // The arc starts at twelve o'clock; the gradient keeps the mark's direction.
      Circle()
        .inset(by: width / 2)
        .trim(from: 0, to: trim)
        .rotation(.degrees(-90))
        .stroke(
          LinearGradient(
            colors: [Palette.ringStart, Palette.primary],
            startPoint: .topLeading,
            endPoint: .bottomTrailing
          ),
          style: StrokeStyle(lineWidth: width, lineCap: trim < 1 ? .round : .butt)
        )
        .opacity(opacity)
    }
  }
}

/// Text in backticks is a command to run on the host, in a fixed-width font.
struct RichText: View {
  let text: String

  var body: some View {
    var out = AttributedString()
    for (index, part) in text.split(separator: "`", omittingEmptySubsequences: false).enumerated() {
      var piece = AttributedString(String(part))
      if index % 2 == 1 { piece.font = .system(.footnote, design: .monospaced) }
      out += piece
    }
    return Text(out).foregroundStyle(Palette.foreground)
  }
}
