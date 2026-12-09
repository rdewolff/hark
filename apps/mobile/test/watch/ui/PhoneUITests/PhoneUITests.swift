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
    let address = app.textFields["Gateway address"]
    XCTAssertTrue(address.waitForExistence(timeout: 60), "the pairing screen")
    address.tap()
    address.typeText(baseUrl)
    let code = app.textFields["Pairing code"]
    code.tap()
    code.typeText(env["HARK_CODE"] ?? "ABCD2345")
    element("Pair").tap()
    XCTAssertTrue(element("Start a voice call").waitForExistence(timeout: 30), "the home screen")
    save("phone-paired")
  }

  func testUnpair() {
    app.terminate()
    app.launch()
    let unpair = element("Unpair")
    XCTAssertTrue(unpair.waitForExistence(timeout: 60))
    unpair.tap()
    XCTAssertTrue(app.textFields["Gateway address"].waitForExistence(timeout: 15))
    save("phone-unpaired")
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
