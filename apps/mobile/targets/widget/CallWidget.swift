import AppIntents
import SwiftUI
import WidgetKit

// One static widget: the Hark mark and a Call button. It shows nothing that changes, so the
// extension reads no network, no token and no thread data, and needs no App Group.
//
// iOS 17 and later: the whole widget is a button that runs `StartCallIntent`, which opens the app
// and starts the call. iOS 16 has no widget buttons: there a tap opens the app through
// `hark://call`, which only shows it, and the user presses Call.

@main
struct HarkWidgets: WidgetBundle {
  var body: some Widget {
    CallWidget()
  }
}

struct CallWidget: Widget {
  var body: some WidgetConfiguration {
    StaticConfiguration(kind: "dev.hark.voice.call", provider: OneEntry()) { _ in
      CallWidgetView()
    }
    .configurationDisplayName("Hark")
    .description("Start a voice call with one tap.")
    .supportedFamilies([.systemSmall, .accessoryCircular])
    // The view lays out its own margins, so the button reaches the widget's edges.
    .contentMarginsDisabled()
  }
}

struct CallEntry: TimelineEntry {
  let date: Date
}

/// A single entry that never refreshes.
struct OneEntry: TimelineProvider {
  func placeholder(in context: Context) -> CallEntry { CallEntry(date: .now) }

  func getSnapshot(in context: Context, completion: @escaping (CallEntry) -> Void) {
    completion(CallEntry(date: .now))
  }

  func getTimeline(in context: Context, completion: @escaping (Timeline<CallEntry>) -> Void) {
    completion(Timeline(entries: [CallEntry(date: .now)], policy: .never))
  }
}

private enum Palette {
  static let screen = Color(red: 10 / 255, green: 10 / 255, blue: 10 / 255)
  static let foreground = Color(red: 245 / 255, green: 245 / 255, blue: 245 / 255)
  static let primary = Color(red: 52 / 255, green: 107 / 255, blue: 241 / 255)
  static let ringStart = Color(red: 125 / 255, green: 211 / 255, blue: 252 / 255)
}

struct CallWidgetView: View {
  @Environment(\.widgetFamily) private var family
  @Environment(\.widgetRenderingMode) private var renderingMode

  var body: some View {
    tappable(content)
      .widgetURL(URL(string: "hark://call"))
      .widgetBackground(Palette.screen)
  }

  @ViewBuilder private var content: some View {
    if family == .accessoryCircular {
      ZStack {
        AccessoryWidgetBackground()
        Ring(lineWidth: 0.09)
          .padding(5)
        Image(systemName: "phone.fill")
          .font(.system(size: 17, weight: .semibold))
      }
      .accessibilityElement()
      .accessibilityLabel("Call Hark")
    } else {
      VStack(alignment: .leading, spacing: 0) {
        HStack(spacing: 8) {
          Mark()
            .frame(width: 30, height: 30)
          Text("Hark")
            .font(.system(size: 17, weight: .semibold))
            .foregroundColor(Palette.foreground)
        }
        Spacer(minLength: 8)
        HStack(spacing: 7) {
          Image(systemName: "phone.fill")
            .font(.system(size: 15, weight: .semibold))
          Text("Call")
            .font(.system(size: 17, weight: .medium))
        }
        .foregroundColor(.white)
        .frame(maxWidth: .infinity, minHeight: 44)
        .background(callBackground)
      }
      .padding(16)
      .accessibilityElement()
      .accessibilityLabel("Start a voice call")
    }
  }

  /// The app's blue pill. Tinted and clear Home Screens draw every colour as one tint, so there
  /// the pill becomes a translucent shape of that tint and the label stays readable on it.
  @ViewBuilder private var callBackground: some View {
    if renderingMode == .fullColor {
      Capsule().fill(Palette.primary)
    } else {
      Capsule().fill(Color.white.opacity(0.22)).widgetAccentable()
    }
  }

  @ViewBuilder private func tappable<Content: View>(_ label: Content) -> some View {
    let filled = label.frame(maxWidth: .infinity, maxHeight: .infinity).contentShape(Rectangle())
    if #available(iOS 17.0, *) {
      Button(intent: StartCallIntent()) { filled }
        .buttonStyle(.plain)
    } else {
      filled
    }
  }
}

/// The mark from docs/assets/logo.svg: a gradient ring around a light dot.
private struct Mark: View {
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
private struct Ring: View {
  let lineWidth: CGFloat

  var body: some View {
    GeometryReader { box in
      Circle()
        .strokeBorder(
          LinearGradient(
            colors: [Palette.ringStart, Palette.primary],
            startPoint: .topLeading,
            endPoint: .bottomTrailing
          ),
          lineWidth: min(box.size.width, box.size.height) * lineWidth
        )
        .widgetAccentable()
    }
  }
}

extension View {
  /// iOS 17 moved a widget's background into the container; before that it is an ordinary view.
  @ViewBuilder fileprivate func widgetBackground(_ color: Color) -> some View {
    if #available(iOS 17.0, *) {
      containerBackground(color, for: .widget)
    } else {
      background(color)
    }
  }
}
