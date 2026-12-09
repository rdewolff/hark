import SwiftUI

/// "While you were away", the thread cards with the words the phone and web apps use, and the live
/// call where the gateway answers from the watch.
struct ThreadsView: View {
  @Environment(AppModel.self) private var model

  var body: some View {
    List {
      if let problem = model.refreshProblem {
        Section {
          RichText(text: problem.text(model.audience))
            .font(.footnote)
        }
      }
      if !model.inbox.isEmpty {
        Section {
          ForEach(model.inbox) { item in
            RichText(text: item.text)
              .font(.footnote)
          }
          Button {
            Task { await model.clearInbox() }
          } label: {
            Label("Mark as read", systemImage: "checkmark")
          }
          .disabled(model.clearing)
          .accessibilityHint("Clears what happened while you were away")
        } header: {
          Text("While you were away")
        }
      }
      Section {
        if model.threads.isEmpty {
          Text("Threads you start or message by voice show up here, and you hear when they finish.")
            .font(.footnote)
            .foregroundStyle(Palette.muted)
        } else {
          TimelineView(.periodic(from: .now, by: 30)) { context in
            ForEach(model.threads) { thread in
              ThreadRow(thread: thread, now: context.date)
            }
          }
        }
      } header: {
        Text("Threads")
      }
      // Last, and only where the gateway answers from the watch itself: a call cannot go through the iPhone.
      if model.direct && model.snapshot?.voiceConfigured != false {
        Section {
          NavigationLink {
            CallView()
          } label: {
            Label("Live call", systemImage: "phone.fill")
          }
          .accessibilityHint("Experimental: a live voice call with Hark")
        } footer: {
          Text("Experimental")
        }
      }
    }
    .navigationTitle("Threads")
    .containerBackground(Palette.screen, for: .navigation)
    .task { await model.refresh() }
  }
}

private struct ThreadRow: View {
  let thread: ThreadCard
  let now: Date

  var body: some View {
    let status = Labels.status(thread.status)
    let color = Palette.status(thread.status)
    let age = Labels.relativeTime(thread.updatedAt, now: now)
    VStack(alignment: .leading, spacing: 2) {
      HStack(spacing: 5) {
        Circle()
          .fill(color)
          .frame(width: 7, height: 7)
        Text(status)
          .font(.caption2)
          .foregroundStyle(color)
      }
      Text(thread.title)
        .lineLimit(2)
        .foregroundStyle(Palette.foreground)
      Text([thread.project, age].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · "))
        .font(.caption2)
        .foregroundStyle(Palette.muted)
        .lineLimit(1)
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(
      "\(thread.title), \(status)\(thread.project.map { ", in \($0)" } ?? ""), \(age)")
  }
}
