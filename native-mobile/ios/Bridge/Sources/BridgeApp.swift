import SwiftUI

enum Look: String, CaseIterable, Identifiable {
    case system, light, dark, midnight, aurora, amoled, contrast
    var id: String { rawValue }

    var label: String {
        switch self {
        case .system: return String(localized: "theme_system")
        case .light: return String(localized: "theme_light")
        case .dark: return String(localized: "theme_dark")
        case .midnight: return String(localized: "theme_midnight")
        case .aurora: return String(localized: "theme_aurora")
        case .amoled: return String(localized: "theme_amoled")
        case .contrast: return String(localized: "theme_contrast")
        }
    }

    func palette(_ scheme: ColorScheme) -> Palette {
        switch self {
        case .system: return scheme == .dark ? .dark : .light
        case .light: return .light
        case .dark: return .dark
        case .midnight: return .midnight
        case .aurora: return .aurora
        case .amoled: return .amoled
        case .contrast: return .contrast
        }
    }

    var scheme: ColorScheme? {
        switch self {
        case .system: return nil
        case .light: return .light
        default: return .dark
        }
    }
}

private struct PaletteKey: EnvironmentKey {
    static let defaultValue = Palette.light
}

extension EnvironmentValues {
    var palette: Palette {
        get { self[PaletteKey.self] }
        set { self[PaletteKey.self] = newValue }
    }
}

/// Where this phone keeps its encrypted conversations: a folder of the app's own, left out of backups. The key that
/// opens them stays in this phone's Keychain, so a copy elsewhere could never be opened. `nil` when it cannot be made:
/// encrypted conversations then stay off here, and nothing is written elsewhere instead.
private func sealedFolder() -> String? {
    guard let base = try? FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true) else {
        return nil
    }
    var folder = base.appendingPathComponent("sealed", isDirectory: true)
    do {
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try folder.setResourceValues(values)
    } catch {
        return nil
    }
    return folder.path
}

@main
struct BridgeApp: App {
    @StateObject private var session = Session(vault: KeychainVault(), sealedDir: sealedFolder())
    @StateObject private var lock = AppLock()
    @UIApplicationDelegateAdaptor(PushedNotices.self) private var notices
    @AppStorage("bridge.look") private var look: Look = .system
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            Root(look: $look)
                .environmentObject(session)
                .environmentObject(lock)
                .onOpenURL { url in session.openLink(url.absoluteString) }
                .task {
                    let cues = Cues()
                    session.onSound = { cue, from in cues.play(cue, from: from) }
                    session.onNotice = { [notices] from, words, data in notices.show(from: from, words: words, data: data) }
                    notices.session = session
                    await session.start()
                }
                .onChange(of: session.signedIn, initial: true) { _, inside in
                    if inside { Task { await notices.askOnce(); await notices.seen() } }
                }
        }
        .onChange(of: phase) { _, now in
            session.awake(now == .active)
            if now == .background { lock.leave() }
            if now == .active, session.signedIn { Task { await notices.seen() } }
        }
    }
}

private struct Root: View {
    @Binding var look: Look
    @EnvironmentObject private var session: Session
    @EnvironmentObject private var lock: AppLock
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let palette = look.palette(scheme)
        Group {
            switch session.screen {
            case .starting:
                ProgressView().accessibilityLabel(Text("loading"))
            case .signIn(let address, let problem, let busy):
                SignInView(address: address, problem: problem, busy: busy)
            case .code(let problem, let busy):
                CodeView(problem: problem, busy: busy)
            case .inside(let me):
                if lock.locked {
                    LockedView()
                } else {
                    HomeView(me: me, look: $look)
                }
            case .pair(let address, let offer, let read, let ended, let problem):
                PairView(address: address, offer: offer, read: read, ended: ended, problem: problem)
            }
        }
        .environment(\.palette, palette)
        .tint(palette.chosenEdge)
        .preferredColorScheme(look.scheme)
    }
}
