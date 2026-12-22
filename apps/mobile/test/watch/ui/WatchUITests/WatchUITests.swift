import XCTest

/// Drives the installed watch app (dev.hark.voice.watch) on the paired watch simulator against the
/// stub gateway, which each test sets up through its control routes. Settings come from the test
/// runner's environment: HARK_BASE_URL (the stub, https), HARK_SAMPLE and HARK_SAMPLE_LONG (sample
/// recordings on this Mac, read by the app's simulator-only stand-in for the microphone).
///
/// Some tests need the host to act first (see run.sh): the iPhone app stopped, the microphone
/// refused, the iPhone unpaired.
final class WatchUITests: XCTestCase {
  private let env = ProcessInfo.processInfo.environment
  private let app = XCUIApplication(bundleIdentifier: "dev.hark.voice.watch")
  private let reply = "Two threads are working"

  override func setUp() {
    continueAfterFailure = false
  }

  // MARK: Messages directly to the gateway

  func test01TypedMessageDirect() throws {
    try stub(reset: [:])
    launch()
    typeMessage("What's running?")
    try expectReply("typed-direct")
    let turn = try lastTurn()
    XCTAssertTrue((turn["userAgent"] as? String ?? "").hasPrefix("HarkWatch/"), "sent by the watch")
    XCTAssertEqual(turn["contentType"] as? String, "application/json")
    try stopAndReplay()
    try expectTheNextMessageToAnswerTheReply()
  }

  func test02RecordedMessageDirect() throws {
    try stub(reset: ["turnDelayMs": 2_500])
    launch(sample: "HARK_SAMPLE")
    record(seconds: 2, shot: "recording")
    XCTAssertTrue(app.staticTexts["Working in T3 Code"].waitForExistence(timeout: 10))
    save("working")
    try expectReply("recorded-direct")
    let turn = try lastTurn()
    XCTAssertTrue((turn["userAgent"] as? String ?? "").hasPrefix("HarkWatch/"))
    XCTAssertEqual(turn["contentType"] as? String, "audio/mp4")
  }

  // MARK: Messages through the iPhone

  func test03TypedMessageThroughPhone() throws {
    try stub(reset: ["refuseWatch": true])
    launch()
    typeMessage("What's running?")
    try expectReply("typed-relay")
    let turn = try lastTurn()
    XCTAssertTrue((turn["userAgent"] as? String ?? "").hasPrefix("HarkRelay/"), "sent by the iPhone")
    XCTAssertEqual(turn["contentType"] as? String, "application/json")
    try expectTheNextMessageToAnswerTheReply()
  }

  /// 24 seconds of speech: three parts to the iPhone, and a ten-second spoken reply back in parts.
  func test04LongRecordingThroughPhone() throws {
    try stub(reset: ["refuseWatch": true])
    launch(sample: "HARK_SAMPLE_LONG")
    record(seconds: 3, shot: nil)
    try expectReply("recorded-relay")
    let turn = try lastTurn()
    XCTAssertTrue((turn["userAgent"] as? String ?? "").hasPrefix("HarkRelay/"))
    XCTAssertEqual(turn["contentType"] as? String, "audio/mp4")
    XCTAssertEqual(turn["bytes"] as? Int, try sampleSize("HARK_SAMPLE_LONG"))
    // The voice follows the text, then plays once.
    XCTAssertTrue(app.buttons["Stop the spoken reply"].waitForExistence(timeout: 20), "the voice arrived")
    try stopAndReplay()
  }

  /// The gateway confirms an action it asked about only in a turn that names the turn that asked:
  /// the next message names the reply on the screen.
  private func expectTheNextMessageToAnswerTheReply() throws {
    let shown = try XCTUnwrap(lastTurn()["turnId"] as? String, "the reply's turn")
    XCTAssertNil(try lastTurn()["answers"] as? String, "the first message answers nothing")
    typeMessage("Yes, go ahead")
    var turns: [[String: Any]] = []
    for _ in 0..<60 {
      turns = try stubLog().filter { $0["path"] as? String == "/v1/turns" }
      if turns.count > 1 { break }
      usleep(500_000)
    }
    XCTAssertEqual(turns.count, 2, "the second message reached the gateway")
    XCTAssertEqual(turns.last?["answers"] as? String, shown)
    // Its reply arrives before the next test relaunches the app: one that came later would be
    // shown there, as the answer to the last message sent.
    XCTAssertTrue(element(containing: "You said: Yes, go ahead").waitForExistence(timeout: 60), "the second reply")
  }

  /// The voice is playing: Stop stops it, Replay says it again.
  private func stopAndReplay() throws {
    let replay = app.buttons["Say the reply again"]
    let stop = app.buttons["Stop the spoken reply"]
    XCTAssertTrue(stop.waitForExistence(timeout: 10), "playing")
    stop.tap()
    XCTAssertTrue(replay.waitForExistence(timeout: 5), "stopped")
    replay.tap()
    XCTAssertTrue(stop.waitForExistence(timeout: 5), "playing again")
    save("reply-playing")
  }

  // MARK: Threads and the inbox

  func test05ThreadsAndMarkAsRead() throws {
    try stub(reset: [:])
    launch()
    let threads = app.buttons["Threads"]
    XCTAssertTrue(threads.waitForExistence(timeout: 20))
    threads.tap()
    XCTAssertTrue(app.staticTexts["While you were away"].waitForExistence(timeout: 10))
    XCTAssertTrue(element(containing: "Migrate the billing tables").exists)
    save("inbox")
    let markAsRead = app.buttons["Mark as read"]
    reveal(markAsRead)
    XCTAssertTrue(markAsRead.isHittable)
    markAsRead.tap()
    XCTAssertTrue(waitUntilGone(app.staticTexts["While you were away"], timeout: 10))
    XCTAssertTrue(try stubLog().contains { $0["method"] as? String == "DELETE" && $0["path"] as? String == "/v1/inbox" })
    // The cards: status, title, project and age.
    reveal(element(containing: "Add a dark mode toggle to settings, Awaiting Input, in website"))
    XCTAssertTrue(element(containing: "Fix the login redirect").exists)
    XCTAssertTrue(element(containing: "Add a dark mode toggle to settings, Awaiting Input, in website").exists)
    save("threads")
  }

  // MARK: What can go wrong

  func test06NothingHeard() throws {
    try stub(reset: ["turn": "no_speech", "turnDelayMs": 200])
    launch(sample: "HARK_SAMPLE")
    record(seconds: 1, shot: nil)
    XCTAssertTrue(element(containing: "Hark didn't catch any words").waitForExistence(timeout: 20))
    XCTAssertTrue(app.buttons["Talk again"].exists)
    save("no-speech")
  }

  func test07SignInExpired() throws {
    try stub(reset: ["turn": "t3_auth_expired", "turnDelayMs": 200])
    launch()
    typeMessage("Start a thread")
    XCTAssertTrue(element(containing: "T3 Code sign-in expired").waitForExistence(timeout: 20))
    XCTAssertFalse(app.buttons["Try again"].exists, "a turn that may have done something is not offered again")
    save("sign-in-expired")
  }

  func test08NoOpenAIKey() throws {
    try stub(reset: ["voiceConfigured": false])
    launch()
    XCTAssertTrue(element(containing: "no OpenAI API key").waitForExistence(timeout: 20))
    save("no-openai-key")
  }

  func test09GatewayUnreachable() throws {
    try stub(reset: ["down": true])
    launch()
    XCTAssertTrue(element(containing: "Can't reach the Hark gateway").waitForExistence(timeout: 40))
    save("gateway-unreachable")
    try stub(reset: [:])
  }

  /// Run after the host stopped the iPhone app: WatchConnectivity starts it in the background.
  func test10PhoneAppNotRunning() throws {
    try stub(reset: ["refuseWatch": true])
    launch()
    typeMessage("What's running?")
    try expectReply("phone-app-was-not-running")
    XCTAssertTrue((try lastTurn()["userAgent"] as? String ?? "").hasPrefix("HarkRelay/"))
  }

  /// Run after the host refused the microphone to the watch app.
  func test11MicrophoneRefused() throws {
    try stub(reset: [:])
    launch()
    let talk = app.buttons["Talk to Hark"]
    XCTAssertTrue(talk.waitForExistence(timeout: 20))
    talk.tap()
    XCTAssertTrue(element(containing: "isn't allowed to use the microphone").waitForExistence(timeout: 20))
    save("microphone-refused")
  }

  /// Run after the host unpaired Hark on the iPhone.
  func test12Unpaired() throws {
    launch()
    XCTAssertTrue(app.staticTexts["Pair Hark on your iPhone and allow voice in Settings → Privacy."].waitForExistence(timeout: 30))
    save("unpaired")
  }

  /// Run after the host paired the iPhone again: the watch takes the new pairing.
  func test14PairedAgain() throws {
    try stub(reset: [:])
    launch()
    XCTAssertTrue(app.buttons["Talk to Hark"].waitForExistence(timeout: 30))
    XCTAssertTrue(element(containing: "while you were away").waitForExistence(timeout: 20))
    save("paired-again")
  }

  /// Run with the iPhone simulator shut down, and the watch kept from the gateway itself.
  func test13PhoneUnreachable() throws {
    try stub(reset: ["refuseWatch": true])
    launch()
    XCTAssertTrue(element(containing: "Can't reach your iPhone").waitForExistence(timeout: 40))
    save("phone-unreachable")
  }

  /// Run with the iPhone simulator shut down and the gateway open to the watch: after a relaunch,
  /// with no iPhone to ask, the token the watch kept in its Keychain still reaches the gateway.
  func test18KeptTokenWithThePhoneOff() throws {
    try stub(reset: [:])
    launch()
    XCTAssertTrue(app.buttons["Talk to Hark"].waitForExistence(timeout: 30))
    var direct = false
    for _ in 0..<40 {
      direct = try stubLog().contains {
        $0["path"] as? String == "/v1/state" && ($0["userAgent"] as? String ?? "").hasPrefix("HarkWatch/")
      }
      if direct { break }
      usleep(500_000)
    }
    XCTAssertTrue(direct, "the state read directly")
  }

  // MARK: The live call (experimental)

  /// The stub plays its script: the session starts, the user asks, a tool runs, the voice answers
  /// and is cut off by a flush. The watch's sound is the simulator-only silent stand-in.
  func test15LiveCall() throws {
    try stub(reset: [:])
    launch()
    let threads = app.buttons["Threads"]
    XCTAssertTrue(threads.waitForExistence(timeout: 20))
    threads.tap()
    XCTAssertTrue(app.staticTexts["While you were away"].waitForExistence(timeout: 10))
    let live = app.buttons["Live call"]
    reveal(live)
    XCTAssertTrue(live.exists, "offered: the watch reaches the gateway")
    live.tap()
    let start = app.buttons["Start a call"]
    XCTAssertTrue(start.waitForExistence(timeout: 10))
    save("call-start")
    start.tap()
    XCTAssertTrue(element(containing: "Two threads are working").waitForExistence(timeout: 15), "the caption")
    save("call-live")
    XCTAssertTrue(app.staticTexts["Listening"].waitForExistence(timeout: 10), "standby after the script")
    let mute = app.buttons["Mute"]
    XCTAssertTrue(mute.exists)
    mute.tap()
    XCTAssertTrue(app.buttons["Unmute"].waitForExistence(timeout: 5))
    let call = try XCTUnwrap(try control("GET", "__stub/calls") as? [[String: Any]]).last ?? [:]
    XCTAssertEqual(call["muted"] as? Bool, true)
    let seqs = (call["seqs"] as? [Int] ?? []).sorted()
    XCTAssertFalse(seqs.isEmpty, "the microphone was sent")
    XCTAssertEqual(seqs, Array(0..<seqs.count))
    save("call-muted")
    app.buttons["End the call"].tap()
    XCTAssertTrue(app.buttons["Start a call"].waitForExistence(timeout: 20), "the call ended")
    let ended = try XCTUnwrap(try control("GET", "__stub/calls") as? [[String: Any]]).last ?? [:]
    XCTAssertEqual(ended["closed"] as? Bool, true)
  }

  /// Ended while the gateway is still creating the call: it is ended there as soon as it exists,
  /// and neither the stream nor the microphone opens.
  func test17HangUpWhileConnecting() throws {
    try stub(reset: ["callDelayMs": 3_000])
    launch()
    let threads = app.buttons["Threads"]
    XCTAssertTrue(threads.waitForExistence(timeout: 20))
    threads.tap()
    XCTAssertTrue(app.staticTexts["While you were away"].waitForExistence(timeout: 10))
    let live = app.buttons["Live call"]
    reveal(live)
    live.tap()
    let start = app.buttons["Start a call"]
    XCTAssertTrue(start.waitForExistence(timeout: 10))
    start.tap()
    XCTAssertTrue(element(containing: "Connecting").waitForExistence(timeout: 5))
    save("call-connecting")
    app.buttons["End the call"].tap()
    XCTAssertTrue(start.waitForExistence(timeout: 20), "back to the start")
    var call: [String: Any] = [:]
    for _ in 0..<20 {
      call = try XCTUnwrap(try control("GET", "__stub/calls") as? [[String: Any]]).last ?? [:]
      if call["closed"] as? Bool == true { break }
      sleep(1)
    }
    XCTAssertEqual(call["closed"] as? Bool, true, "ended at the gateway")
    XCTAssertEqual(call["attaches"] as? Int, 0, "no stream")
    XCTAssertEqual(call["bytes"] as? Int, 0, "no microphone")
  }

  /// Through the iPhone there is no call to offer.
  func test16NoLiveCallThroughThePhone() throws {
    try stub(reset: ["refuseWatch": true])
    launch()
    let threads = app.buttons["Threads"]
    XCTAssertTrue(threads.waitForExistence(timeout: 20))
    threads.tap()
    XCTAssertTrue(app.staticTexts["While you were away"].waitForExistence(timeout: 20))
    reveal(element(containing: "Update the onboarding docs, Failed"))
    XCTAssertTrue(element(containing: "Update the onboarding docs, Failed").exists, "at the end of the list")
    XCTAssertFalse(app.buttons["Live call"].exists)
  }

  /// Every screen once, for screenshots at each watch size and text size. Run on a watch with no
  /// iPhone, given a pairing at launch (TEST_RUNNER_HARK_TOKEN, a token the stub accepts).
  func test20EveryScreen() throws {
    try stub(reset: [:])
    launch(sample: "HARK_SAMPLE")
    XCTAssertTrue(element(containing: "while you were away").waitForExistence(timeout: 20))
    save("size-idle")
    let talk = app.buttons["Talk to Hark"]
    talk.tap()
    XCTAssertTrue(app.buttons["Send the message"].waitForExistence(timeout: 10))
    sleep(2)
    save("size-recording")
    app.buttons["Send the message"].tap()
    try expectReply("size-reply")
    app.buttons["Threads"].tap()
    XCTAssertTrue(app.staticTexts["While you were away"].waitForExistence(timeout: 10))
    save("size-threads")
    app.navigationBars.buttons.firstMatch.tap()
    try stub(reset: ["turn": "t3_auth_expired", "turnDelayMs": 100])
    typeMessage("Start a thread")
    XCTAssertTrue(element(containing: "sign-in expired").waitForExistence(timeout: 20))
    save("size-problem")
  }

  // MARK: Helpers

  private func launch(sample: String? = nil) {
    app.terminate()
    // The live call's sound: silence up, nothing played aloud.
    var arguments = ["-HarkCallAudio", "silence"]
    arguments += sample.flatMap { env[$0] }.map { ["-HarkSampleRecording", $0] } ?? []
    if let token = env["HARK_TOKEN"], let base = env["HARK_BASE_URL"] {
      arguments += ["-HarkTestBaseUrl", base, "-HarkTestToken", token]
    }
    // A text size, for the size checks (UICTContentSizeCategoryAccessibilityXXXL is the largest).
    if let size = env["HARK_CONTENT_SIZE"] {
      arguments += ["-UIPreferredContentSizeCategoryName", size]
    }
    app.launchArguments = arguments
    app.launch()
  }

  private func typeMessage(_ text: String) {
    let type = app.buttons["Type or dictate a message"]
    XCTAssertTrue(type.waitForExistence(timeout: 20))
    type.tap()
    let field = app.textViews.firstMatch
    XCTAssertTrue(field.waitForExistence(timeout: 10))
    field.typeText(text)
    app.buttons["OK"].tap()
  }

  private func record(seconds: UInt32, shot: String?) {
    let talk = app.buttons["Talk to Hark"]
    XCTAssertTrue(talk.waitForExistence(timeout: 20))
    talk.tap()
    let send = app.buttons["Send the message"]
    XCTAssertTrue(send.waitForExistence(timeout: 10))
    sleep(seconds)
    if let shot { save(shot) }
    send.tap()
  }

  private func expectReply(_ shot: String) throws {
    XCTAssertTrue(element(containing: reply).waitForExistence(timeout: 60), "the reply")
    save(shot)
  }

  private func element(containing text: String) -> XCUIElement {
    app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
  }

  /// Lists load their rows as they scroll into view; the Digital Crown scrolls them.
  private func reveal(_ element: XCUIElement) {
    for _ in 0..<8 where !(element.exists && element.isHittable) {
      XCUIDevice.shared.rotateDigitalCrown(delta: 0.6)
    }
  }

  private func waitUntilGone(_ element: XCUIElement, timeout: TimeInterval) -> Bool {
    let gone = expectation(for: NSPredicate(format: "exists == false"), evaluatedWith: element)
    return XCTWaiter.wait(for: [gone], timeout: timeout) == .completed
  }

  private func sampleSize(_ key: String) throws -> Int {
    let path = try XCTUnwrap(env[key])
    return try XCTUnwrap(FileManager.default.attributesOfItem(atPath: path)[.size] as? Int)
  }

  private func save(_ name: String) {
    let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
    shot.name = name
    shot.lifetime = .keepAlways
    add(shot)
  }

  // MARK: The stub's control routes

  private func stub(reset scenario: [String: Any]) throws {
    _ = try control("POST", "__stub/reset")
    _ = try control("POST", "__stub/scenario", body: scenario)
  }

  private func stubLog() throws -> [[String: Any]] {
    try control("GET", "__stub/log") as? [[String: Any]] ?? []
  }

  private func lastTurn() throws -> [String: Any] {
    try XCTUnwrap(stubLog().last { $0["path"] as? String == "/v1/turns" }, "a turn reached the gateway")
  }

  private func control(_ method: String, _ path: String, body: [String: Any]? = nil) throws -> Any? {
    let base = try XCTUnwrap(env["HARK_BASE_URL"].flatMap(URL.init(string:)), "set TEST_RUNNER_HARK_BASE_URL")
    var request = URLRequest(url: base.appending(path: path), timeoutInterval: 10)
    request.httpMethod = method
    if let body { request.httpBody = try JSONSerialization.data(withJSONObject: body) }
    let done = DispatchSemaphore(value: 0)
    var result: Data?
    URLSession.shared.dataTask(with: request) { data, _, _ in
      result = data
      done.signal()
    }.resume()
    done.wait()
    return try result.map { try JSONSerialization.jsonObject(with: $0) }
  }
}
