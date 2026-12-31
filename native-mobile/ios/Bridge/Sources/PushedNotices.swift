import SwiftUI
import UserNotifications

/// Pushed notices (S1, rust/bridge-mobile/src/push.rs). Asked for once the person is signed in; the system asks them
/// only the first time and keeps the answer. The token goes to the server with this sign-in, which drops it when that
/// sign-in ends. A tapped notice opens the conversation its ids name, as a link would; its words are never read here.
@MainActor
final class PushedNotices: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    /// The app's session, given once it is there.
    weak var session: Session?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        let token = deviceToken.map { String(format: "%02x", $0) }.joined()
        Task { await session?.pushToken(token) }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: any Error) {
        // A simulator, or a build signed without the push service: no notices come, and nothing else changes.
    }

    /// Once signed in: the person is asked the first time; from then on the answer they gave stands.
    func askOnce() async {
        let granted = (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .badge, .sound])) ?? false
        if granted { UIApplication.shared.registerForRemoteNotifications() }
    }

    /// The app is in front: the number on the icon goes, here and, through the server, on the person's other phones.
    func seen() async {
        try? await UNUserNotificationCenter.current().setBadgeCount(0)
        await session?.noticesSeen()
    }

    /// A message that came while the app is behind others yet connected, shown as the system's own notice (S2), as the
    /// Capacitor app did with its local notifications; in quiet hours without a sound. A tap leads where its ids do.
    func show(from: String, words: String, data: [String: String]) {
        let content = UNMutableNotificationContent()
        content.title = from
        content.body = words.isEmpty ? String(localized: "notice_no_words") : words
        content.userInfo = data
        content.sound = QuietHours.now() ? nil : .default
        let request = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request) { _ in }
    }

    /// In front, a notice is only listed: the conversation itself shows what came, with its own sound.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        [.list]
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let data = Self.ids(response.notification.request.content.userInfo)
        await MainActor.run { self.session?.openNotice(data) }
    }

    /// The flat text fields of a notice; the core reads only the ids it knows from them.
    nonisolated static func ids(_ info: [AnyHashable: Any]) -> [String: String] {
        var out: [String: String] = [:]
        for (key, value) in info {
            if let key = key as? String, let value = value as? String { out[key] = value }
        }
        return out
    }
}
