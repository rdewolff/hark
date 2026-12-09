import SwiftUI

@main
struct HarkWatchApp: App {
  @State private var model = AppModel()
  @Environment(\.scenePhase) private var scenePhase

  var body: some Scene {
    WindowGroup {
      RootView()
        .environment(model)
        .task { model.start() }
        .onChange(of: scenePhase) { _, phase in
          // Thread states may have moved on while the app was away.
          if phase == .active { model.becameActive() }
        }
    }
  }
}

struct RootView: View {
  @Environment(AppModel.self) private var model

  var body: some View {
    NavigationStack {
      Group {
        if model.paired == false {
          NotPairedView()
        } else {
          TalkView()
        }
      }
      .containerBackground(Palette.screen, for: .navigation)
    }
  }
}

/// The app's colors: T3 Code's dark tokens, as the phone app uses them.
enum Palette {
  static let screen = Color(red: 10 / 255, green: 10 / 255, blue: 10 / 255)
  static let card = Color(red: 26 / 255, green: 27 / 255, blue: 27 / 255)
  static let foreground = Color(red: 245 / 255, green: 245 / 255, blue: 245 / 255)
  static let muted = Color(red: 131 / 255, green: 131 / 255, blue: 131 / 255)
  static let primary = Color(red: 52 / 255, green: 107 / 255, blue: 241 / 255)
  static let ringStart = Color(red: 125 / 255, green: 211 / 255, blue: 252 / 255)
  static let warning = Color(red: 255 / 255, green: 185 / 255, blue: 0 / 255)
  static let danger = Color(red: 255 / 255, green: 100 / 255, blue: 103 / 255)

  /// The status colors of T3 Code's sidebar, dark variants (theme.ts `statusColor`).
  static func status(_ status: CardStatus) -> Color {
    switch status {
    case .running: return Color(red: 125 / 255, green: 211 / 255, blue: 252 / 255)
    case .needsApproval: return Color(red: 252 / 255, green: 211 / 255, blue: 77 / 255)
    case .needsInput: return Color(red: 165 / 255, green: 180 / 255, blue: 252 / 255)
    case .completed: return Color(red: 110 / 255, green: 231 / 255, blue: 183 / 255)
    case .failed: return Color(red: 252 / 255, green: 165 / 255, blue: 165 / 255)
    case .interrupted: return muted
    }
  }
}
