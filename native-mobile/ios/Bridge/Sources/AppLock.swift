import LocalAuthentication
import SwiftUI

/// The lock of the app (S7): off unless the person turns it on. While it is on, Bridge is covered whenever it goes
/// behind other apps, until the system itself has seen the person: Face ID or Touch ID, or else the passcode of the
/// phone, so that nobody is ever locked out by a sensor. Bridge sees nothing of it but yes or no.
@MainActor
final class AppLock: ObservableObject {
    @Published private(set) var on: Bool
    @Published private(set) var locked: Bool
    private let defaults: UserDefaults
    private static let key = "bridge.lock"

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        let on = defaults.bool(forKey: Self.key)
        self.on = on
        locked = on
    }

    /// Only where the phone has Face ID, Touch ID or a passcode to fall back on.
    var offered: Bool { LAContext().canEvaluatePolicy(.deviceOwnerAuthentication, error: nil) }

    /// Turned on only after the system has seen the person once, so that it is known to work on this phone.
    func choose(_ on: Bool) async {
        if on, !(await ask()) { return }
        defaults.set(on, forKey: Self.key)
        self.on = on
        if !on { locked = false }
    }

    /// Behind other apps: covered again until the person is seen.
    func leave() {
        if on { locked = true }
    }

    func unlock() async {
        guard on else {
            locked = false
            return
        }
        if await ask() { locked = false }
    }

    private func ask() async -> Bool {
        let context = LAContext()
        do {
            return try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: String(localized: "app_unlock"))
        } catch {
            return false
        }
    }
}

/// What is shown while the lock is on: nothing of the conversations, and the way to be seen again.
struct LockedView: View {
    @EnvironmentObject private var lock: AppLock

    var body: some View {
        VStack(spacing: 16) {
            Image(systemName: "lock.fill").font(.largeTitle).accessibilityHidden(true)
            Text(String(localized: "app_locked")).font(.title2)
            Button(String(localized: "app_unlock")) { Task { await lock.unlock() } }
                .buttonStyle(.borderedProminent)
        }
        .task { await lock.unlock() }
    }
}
