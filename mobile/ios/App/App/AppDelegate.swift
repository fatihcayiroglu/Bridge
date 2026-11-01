import UIKit
import Capacitor

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

  var window: UIWindow?

  func application(_ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
    return true
  }

  func application(_ app: UIApplication, open url: URL,
    options: [UIOpenURLOptionsKey: Any] = [:]) -> Bool {
    // Stage markers only. Never log URL, auth code, query, fragment or payload.
    NSLog("[BridgeURL] native openURL received")
    // Bridge deep link: bridge://
    if url.scheme == "bridge" {
      NotificationCenter.default.post(name: .capacitorOpenURL, object: url)
      NSLog("[BridgeURL] legacy notification forwarded")
      return true
    }
    let accepted = ApplicationDelegateProxy.shared.application(app, open: url, options: options)
    NSLog("[BridgeURL] proxy accepted=%@", accepted ? "true" : "false")
    return accepted
  }

  func application(_ application: UIApplication,
    didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
    NotificationCenter.default.post(name: .capacitorDidRegisterForRemoteNotifications, object: deviceToken)
  }

  func application(_ application: UIApplication,
    didFailToRegisterForRemoteNotificationsWithError error: Error) {
    NotificationCenter.default.post(name: .capacitorDidFailToRegisterForRemoteNotifications, object: error)
  }
}
