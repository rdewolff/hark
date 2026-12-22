import Foundation
import Testing

@testable import WatchCore

/// packages/core, where the phone's words live.
private func coreSource(_ file: String) throws -> String {
  let root = URL(fileURLWithPath: #filePath)
    .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent()
  return try String(contentsOf: root.appending(path: "packages/core/src/\(file)"), encoding: .utf8)
}

@Suite struct WordingTests {
  /// The watch says what the phone says. If a text changes in packages/core, change it here too.
  @Test func phoneWordsAreCopiedWordForWord() throws {
    let messages = try coreSource("messages.ts")
    let react = try coreSource("react.ts")
    let labels = try coreSource("labels.ts")
    for (code, texts) in Wording.errorText {
      #expect(messages.contains(texts.cli), "cli text of \(code)")
      #expect(messages.contains(texts.appRemote), "app-remote text of \(code)")
    }
    for text in Wording.sameText.values { #expect(messages.contains(text)) }
    for (reason, text) in Wording.closeMessages { #expect(react.contains(text), "close reason \(reason)") }
    let snapshot = { (signedIn: Bool, voice: Bool, host: GatewayHost) in
      try JSONDecoder().decode(
        GatewaySnapshot.self,
        from: Data(
          """
          {"host":"\(host.rawValue)","environment":{"signedIn":\(signedIn)},"voiceConfigured":\(voice),"threads":[],"inbox":[]}
          """.utf8))
    }
    for host in [GatewayHost.cli, .app] {
      #expect(messages.contains(try #require(Wording.setupNotice(snapshot(false, true, host)))))
      #expect(messages.contains(try #require(Wording.setupNotice(snapshot(true, false, host)))))
      #expect(try Wording.setupNotice(snapshot(true, true, host)) == nil)
    }
    let statuses: [CardStatus] = [.running, .needsInput, .needsApproval, .completed, .failed, .interrupted]
    for status in statuses { #expect(labels.contains("\"\(Labels.status(status))\"")) }
    let phases: [CallPhase] = [.connecting, .standby, .listening, .speaking, .working, .closed]
    for phase in phases { #expect(labels.contains("\"\(Labels.phase(phase))\"")) }
    for (tool, label) in Labels.toolLabels { #expect(labels.contains("\(tool): \"\(label)\"")) }
  }

  @Test func wordsAnErrorForWhoRunsTheGateway() {
    let expired = GatewayError(code: "t3_auth_expired", message: "x", status: 503)
    #expect(Wording.describe(expired, .cli) == "The gateway's T3 Code sign-in expired. Run `hark login` on the host.")
    #expect(
      Wording.describe(expired, .appRemote)
        == "Hark's connection to T3 Code ended. Open Hark on the computer to reconnect.")
    #expect(Audience(host: .app) == .appRemote)
    #expect(Audience(host: nil) == .cli)
    // No answer at all, versus the gateway failing to reach something itself.
    #expect(Wording.describe(GatewayError(code: "network", message: "offline", status: 0), .cli).contains("`hark serve`"))
    #expect(Wording.describe(GatewayError(code: "network", message: "Could not reach OpenAI.", status: 502), .cli) == "Could not reach OpenAI.")
    #expect(
      Wording.describe(GatewayError(code: "live_rejected", message: "Could not reach OpenAI: offline", status: 502), .appRemote)
        == "Can't reach OpenAI. Check the internet connection.")
    #expect(
      Wording.describe(GatewayError(code: "live_rejected", message: "Bad model.", status: 502), .cli)
        == "OpenAI refused the voice session. Bad model.")
    #expect(Wording.describe(GatewayError(code: "rate_limited", message: "Slow down.", status: 429), .cli) == "Slow down.")
  }

  @Test func wordsWhatOnlyTheWatchMeets() {
    #expect(Problem.notPaired.text(.cli) == "Pair Hark on your iPhone and allow voice in Settings → Privacy.")
    #expect(Problem.gateway(GatewayError(code: "no_speech", message: "", status: 422)).text(.cli).contains("didn't catch"))
    #expect(Problem.gateway(GatewayError(code: "unauthorized", message: "", status: 401)).text(.cli).contains("`hark pair`"))
    #expect(Problem.gateway(GatewayError(code: "unauthorized", message: "", status: 401)).text(.appRemote).contains("Hark on the computer"))
    #expect(Problem.microphoneDenied.text(.cli).contains("Privacy & Security"))
  }

  @Test func retriesOnlyWhatIsSafeToRepeat() {
    // It may be on the iPhone: the same id, which the iPhone never runs twice.
    #expect(Problem.phoneUnreachable.retry == .sameRequest)
    // Answered: under the same id the iPhone would repeat the answer, so a new request.
    #expect(Problem.gateway(GatewayError(code: "network", message: "", status: 0, neverSent: true)).retry == .newRequest)
    #expect(Problem.gateway(GatewayError(code: "openai_quota", message: "", status: 429)).retry == .newRequest)
    #expect(Problem.gateway(GatewayError(code: "no_speech", message: "", status: 422)).retry == .record)
    #expect(Problem.recordingFailed.retry == .record)
    // The connection dropped after the message left: it may have started work already.
    #expect(Problem.gateway(GatewayError(code: "network", message: "", status: 0)).retry == .none)
    #expect(Problem.gateway(GatewayError(code: "turn_failed", message: "", status: 502)).retry == .none)
    #expect(Problem.noAnswer.retry == .none)
    #expect(Problem.requestLost.retry == .none)
    #expect(Problem.gateway(GatewayError(code: "t3_auth_expired", message: "", status: 503)).retry == .none)
  }

  /// What the next message answers: the reply the user saw, for 5 minutes.
  @Test func answersTheReplyShownInTheLastFiveMinutes() {
    let shown = ShownReply(turnId: "turn_1", at: Date(timeIntervalSince1970: 0))
    #expect(shown.answers(at: Date(timeIntervalSince1970: 60)) == "turn_1")
    #expect(shown.answers(at: Date(timeIntervalSince1970: ShownReply.keepFor - 1)) == "turn_1")
    #expect(shown.answers(at: Date(timeIntervalSince1970: ShownReply.keepFor)) == nil)
  }

  /// The fallback voice's language, among the user's: "OK." alone used to read as Polish.
  @Test func picksTheReplysLanguageAmongTheUsers() {
    let preferred = ["fr-CH", "en-US"]
    #expect(ReplyLanguage.pick("OK.", preferred: preferred) == "en-US")
    #expect(ReplyLanguage.pick("Deux fils de discussion sont en cours, et la migration est terminée.", preferred: preferred) == "fr-CH")
    #expect(ReplyLanguage.pick("Two threads are working, and the migration finished.", preferred: preferred) == "en-US")
    #expect(ReplyLanguage.pick("Zwei Threads laufen gerade.", preferred: ["en-US"]) == "en-US")
    #expect(ReplyLanguage.pick("Two threads.", preferred: []) == nil)
    #expect(ReplyLanguage.pick("Deux fils sont en cours.", preferred: ["fr-FR", "fr-CH", "en-US"]) == "fr-FR")
    #expect(ReplyLanguage.naturalLanguage("zh-Hant-TW") == .traditionalChinese)
    #expect(ReplyLanguage.naturalLanguage("zh-TW") == .traditionalChinese)
    #expect(ReplyLanguage.naturalLanguage("zh-Hans-CN") == .simplifiedChinese)
    #expect(ReplyLanguage.naturalLanguage("pt-BR") == .portuguese)
  }

  @Test func saysHowLongAgo() {
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let iso = { (seconds: Double) in
      let formatter = ISO8601DateFormatter()
      formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
      return formatter.string(from: now.addingTimeInterval(-seconds))
    }
    #expect(Labels.relativeTime(iso(10), now: now) == "just now")
    #expect(Labels.relativeTime(iso(5 * 60), now: now) == "5m ago")
    #expect(Labels.relativeTime(iso(3 * 3600), now: now) == "3h ago")
    #expect(Labels.relativeTime(iso(2 * 86400), now: now) == "2d ago")
    #expect(Labels.relativeTime("2026-12-09T10:00:00Z", now: now).hasSuffix("ago"))
    #expect(Labels.tool("pull_request_merge") == "Working on a pull request")
    #expect(Labels.tool("something_new") == "Working in T3 Code")
  }
}

@Suite struct WireTests {
  @Test func readsTheStateAndATurn() throws {
    let state = try JSONDecoder().decode(
      GatewaySnapshot.self,
      from: Data(
        """
        {"version":"0.2.0","host":"app","environment":{"origin":null,"signedIn":true,"expiresAt":null,"access":"auto"},
         "voiceConfigured":true,"call":null,"minutesToday":3,
         "threads":[{"threadId":"t1","title":"Fix login","project":"website","link":null,"status":"needs_input","updatedAt":"2026-12-09T10:00:00.000Z"},
                    {"threadId":"t2","title":"New","project":null,"link":null,"status":"paused_by_robot","updatedAt":"2026-12-09T10:00:00.000Z"}],
         "inbox":[{"at":"2026-12-09T09:00:00.000Z","text":"Thread \\"Docs\\" completed."}]}
        """.utf8))
    #expect(state.host == .app)
    #expect(state.threads.map(\.status) == [.needsInput, .running])
    #expect(state.inbox.first?.text == "Thread \"Docs\" completed.")
    let turn = try JSONDecoder().decode(
      TurnResponse.self,
      from: Data(
        """
        {"turnId":"u1","transcript":"What's running?","reply":"Two threads.","audio":null,"threads":[],"inbox":[]}
        """.utf8))
    #expect(turn.audio == nil && turn.reply == "Two threads.")
  }

  @Test func turnsAFailedAnswerIntoItsProblem() {
    let body = Data(#"{"error":{"code":"no_speech","message":"Nothing intelligible."}}"#.utf8)
    #expect(throws: Problem.gateway(GatewayError(code: "no_speech", message: "Nothing intelligible.", status: 422))) {
      try GatewayAnswer(status: 422, body: body).check()
    }
    #expect(throws: Problem.gateway(GatewayError(code: "internal", message: "The gateway answered 502.", status: 502))) {
      try GatewayAnswer(status: 502, body: Data("<html>".utf8)).check()
    }
    #expect(throws: Never.self) { try GatewayAnswer(status: 204, body: Data()).check() }
  }

  @Test func readsHubEvents() {
    #expect(HubEvent(json: ["type": "call", "callId": "c", "state": "closed", "reason": "hung_up"]) == .call(callId: "c", state: "closed", reason: "hung_up"))
    #expect(HubEvent(json: ["type": "tool", "name": "t3_thread_list", "state": "running"]) == .tool(name: "t3_thread_list", state: "running"))
    #expect(HubEvent(json: ["type": "threads", "threads": []]) == .other)
  }
}

@MainActor
@Suite struct TransportTests {
  let pairing = LinkPairing(baseUrl: "https://mac.tail.ts.net:8443", token: "t")

  @Test func goesThroughThePhoneWithoutAPairing() async {
    var probes = 0
    let chooser = TransportChooser(probe: { _ in probes += 1; return Health(ok: true, host: .cli) })
    #expect(await chooser.route(for: nil) == .phone)
    #expect(probes == 0)
  }

  @Test func checksOnceThenRemembersAndRechecksInTheBackground() async {
    var now = Date(timeIntervalSince1970: 0)
    var reachable = true
    var probes = 0
    let chooser = TransportChooser(
      probe: { _ in probes += 1; return reachable ? Health(ok: true, host: .app) : nil }, now: { now })
    #expect(await chooser.route(for: pairing) == .direct)
    #expect(chooser.lastHealth?.host == .app)
    #expect(await chooser.route(for: pairing) == .direct)
    #expect(probes == 1)
    // Expired: the last answer is used at once, and checked again meanwhile.
    reachable = false
    now = now.addingTimeInterval(chooser.directFor + 1)
    #expect(await chooser.route(for: pairing) == .direct)
    await Task.yield()
    for _ in 0..<10 where chooser.known(for: pairing) != .phone { await Task.yield() }
    #expect(probes == 2)
    #expect(chooser.known(for: pairing) == .phone)
    #expect(await chooser.route(for: pairing) == .phone)
  }

  @Test func aFailedDirectRequestSwitchesToThePhone() async {
    let chooser = TransportChooser(probe: { _ in Health(ok: true, host: .cli) })
    #expect(await chooser.route(for: pairing) == .direct)
    chooser.directFailed(for: pairing)
    #expect(await chooser.route(for: pairing) == .phone)
  }
}
