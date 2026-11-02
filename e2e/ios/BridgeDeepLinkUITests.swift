import XCTest
import Darwin

// Simulator-only acceptance driver. The application is already running with
// its original stdout capture; launching it here would invalidate that proof.
final class BridgeDeepLinkUITests: XCTestCase {
    func testAcceptBridgeOpenConfirmation() {
        continueAfterFailure = false
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let alert = springboard.alerts["Open in “Bridge”?"]
        print("BRIDGE_UI_CONFIRMATION_WAITING")
        fflush(stdout)
        XCTAssertTrue(alert.waitForExistence(timeout: 180), "Expected Bridge's system open confirmation")
        XCTAssertTrue(alert.buttons["Cancel"].exists)
        XCTAssertTrue(alert.buttons["Open"].exists)
        let before = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        before.name = "Bridge open confirmation before tap"
        before.lifetime = .keepAlways
        add(before)
        alert.buttons["Open"].tap()
        let dismissed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: alert)
        XCTAssertEqual(XCTWaiter.wait(for: [dismissed], timeout: 30), .completed)
        XCTAssertTrue(XCUIApplication(bundleIdentifier: "com.bridge.app").wait(for: .runningForeground, timeout: 30))
        let after = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        after.name = "Bridge foreground after confirmation"
        after.lifetime = .keepAlways
        add(after)
        // I07 additionally requires the real application console dispatch.
        print("BRIDGE_UI_CONFIRMATION_ACCEPTED")
        fflush(stdout)
    }
}
