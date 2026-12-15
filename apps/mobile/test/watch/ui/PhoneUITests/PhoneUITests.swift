import UIKit
import XCTest

/// Drives the installed Hark app (dev.hark.voice) on the iPhone simulator: pairs it with the stub
/// gateway through the ordinary pairing screen, and unpairs it. Settings come from the test
/// runner's environment (`TEST_RUNNER_HARK_BASE_URL=… xcodebuild test …`).
final class PhoneUITests: XCTestCase {
  private let env = ProcessInfo.processInfo.environment
  private let app = XCUIApplication(bundleIdentifier: "dev.hark.voice")

  override func setUp() {
    continueAfterFailure = false
  }

  func testPair() throws {
    let baseUrl = try XCTUnwrap(env["HARK_BASE_URL"], "set TEST_RUNNER_HARK_BASE_URL")
    app.terminate()
    app.launch()
    pair(baseUrl)
    app.buttons["Settings"].tap()
    let allowVoice = app.buttons["Allow voice"]
    app.scrollViews.firstMatch.swipeUp()
    XCTAssertTrue(allowVoice.waitForExistence(timeout: 2) || app.buttons["Turn off voice"].exists)
    XCTAssertTrue(app.links["Privacy policy"].exists)
    if allowVoice.exists {
      allowVoice.tap()
      app.alerts.buttons["Allow"].tap()
    }
    XCTAssertTrue(app.buttons["Turn off voice"].waitForExistence(timeout: 10))
    app.buttons["Done"].tap()
    save("phone-paired")
  }

  func testCallAndThreadsRotate() throws {
    let baseUrl = try XCTUnwrap(env["HARK_BASE_URL"], "set TEST_RUNNER_HARK_BASE_URL")
    let app = self.app
    XCUIDevice.shared.orientation = .portrait
    defer { XCUIDevice.shared.orientation = .portrait }
    app.terminate()
    app.launch()
    pair(baseUrl)

    let call = element("Start a voice call")
    let threads = element("Threads")
    XCTAssertTrue(threads.waitForExistence(timeout: 10))
    XCTAssertLessThan(call.frame.midY, threads.frame.midY)

    for orientation in [UIDeviceOrientation.landscapeLeft, .landscapeRight] {
      XCUIDevice.shared.orientation = orientation
      let sideBySide = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
        app.frame.width > app.frame.height && call.isHittable && threads.isHittable &&
          threads.frame.maxX < call.frame.minX
      }, object: nil)
      XCTAssertEqual(XCTWaiter.wait(for: [sideBySide], timeout: 15), .completed)
      save(orientation == .landscapeLeft ? "phone-landscape-left" : "phone-landscape-right")
    }

    XCUIDevice.shared.orientation = .portrait
    let stacked = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
      app.frame.height > app.frame.width && call.frame.midY < threads.frame.midY
    }, object: nil)
    XCTAssertEqual(XCTWaiter.wait(for: [stacked], timeout: 15), .completed)
    save("phone-portrait")
  }

  private func pair(_ baseUrl: String) {
    let address = app.textFields["Gateway address"]
    XCTAssertTrue(address.waitForExistence(timeout: 60), "the pairing screen")
    address.tap()
    for character in baseUrl { address.typeText(String(character)) }
    XCTAssertEqual(address.value as? String, baseUrl)
    let code = app.textFields["Pairing code"]
    code.tap()
    let pairingCode = env["HARK_CODE"] ?? "ABCD2345"
    for character in pairingCode { code.typeText(String(character)) }
    XCTAssertEqual(code.value as? String, pairingCode)
    element("Pair").tap()
    XCTAssertTrue(element("Start a voice call").waitForExistence(timeout: 30), "the home screen")
  }

  func testUnpair() {
    app.terminate()
    app.launch()
    let settings = app.buttons["Settings"]
    XCTAssertTrue(settings.waitForExistence(timeout: 60))
    settings.tap()
    let unpair = element("Unpair this device")
    XCTAssertTrue(unpair.waitForExistence(timeout: 60))
    unpair.tap()
    app.alerts.buttons["Unpair"].tap()
    XCTAssertTrue(app.textFields["Gateway address"].waitForExistence(timeout: 15))
    save("phone-unpaired")
  }

  func testLocalSettingsPersist() throws {
    let baseUrl = try XCTUnwrap(env["HARK_BASE_URL"], "set TEST_RUNNER_HARK_BASE_URL")
    app.terminate()
    app.launch()
    pair(baseUrl)
    app.buttons["Settings"].tap()

    let captions = app.switches["Show live captions"]
    let awake = app.switches["Keep screen awake"]
    XCTAssertTrue(captions.waitForExistence(timeout: 10))
    XCTAssertEqual(captions.value as? String, "1")
    XCTAssertEqual(awake.value as? String, "1")
    let airPods = app.switches["Mute with AirPods"]
    if #available(iOS 17.0, *) {
      XCTAssertEqual(airPods.value as? String, "0")
      airPods.tap()
      let enabled = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", "1"), object: airPods)
      XCTAssertEqual(XCTWaiter.wait(for: [enabled], timeout: 5), .completed)
    } else {
      XCTAssertFalse(airPods.exists)
    }
    captions.tap()
    waitForSwitchOff(captions)
    awake.tap()
    waitForSwitchOff(awake)

    app.terminate()
    app.launch()
    XCTAssertTrue(app.buttons["Settings"].waitForExistence(timeout: 20))
    app.buttons["Settings"].tap()
    XCTAssertTrue(captions.waitForExistence(timeout: 10))
    XCTAssertEqual(captions.value as? String, "0")
    XCTAssertEqual(awake.value as? String, "0")
    if #available(iOS 17.0, *) {
      XCTAssertEqual(airPods.value as? String, "1")
    }
    let prompt = app.buttons["Base prompt"]
    XCTAssertTrue(prompt.waitForExistence(timeout: 10))
    save("phone-settings")
    prompt.tap()
    let editor = app.textViews.firstMatch
    XCTAssertTrue(editor.waitForExistence(timeout: 10))
    editor.tap()
    editor.typeText("Keep it short.")
    save("phone-prompt")
    app.buttons["Save"].tap()
    XCTAssertTrue(prompt.waitForExistence(timeout: 10))
    prompt.tap()
    XCTAssertTrue(editor.waitForExistence(timeout: 10))
    XCTAssertEqual(editor.value as? String, "Keep it short.")
    app.buttons["Reset to default"].tap()
    app.buttons["Save"].tap()
    XCTAssertTrue(prompt.waitForExistence(timeout: 10))
  }

  private func waitForSwitchOff(_ control: XCUIElement) {
    let off = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", "0"), object: control)
    XCTAssertEqual(XCTWaiter.wait(for: [off], timeout: 5), .completed)
  }

  /// React Native's pressables are buttons or plain elements depending on their role.
  private func element(_ label: String) -> XCUIElement {
    app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", label)).firstMatch
  }

  private func save(_ name: String) {
    let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
    shot.name = name
    shot.lifetime = .keepAlways
    add(shot)
  }
}
