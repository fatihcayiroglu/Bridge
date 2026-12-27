import Foundation
import SwiftUI

/// What a problem is on the screen; never the server's own words. Same list as Android's `Problem`.
enum Problem: Equatable {
    case badAddress, addressPlain, offline, wrongPassword, wrongCode, codeExpired, unverified
    case wait(seconds: UInt64)
    case signedOut, vaultClosed, notAllowed, gone, tooLong, sealed
    case refused(code: String)
    case unexpected, missing

    init(_ error: Error) {
        guard let trouble = error as? Trouble else {
            self = .unexpected
            return
        }
        switch trouble {
        case .BadAddress: self = .badAddress
        case .Offline: self = .offline
        case .WrongPassword: self = .wrongPassword
        case .WrongCode: self = .wrongCode
        case .CodeExpired: self = .codeExpired
        case .Unverified: self = .unverified
        case .Wait(let seconds): self = .wait(seconds: seconds)
        case .SignedOut: self = .signedOut
        case .VaultClosed: self = .vaultClosed
        case .NotAllowed: self = .notAllowed
        case .Gone: self = .gone
        case .TooLong: self = .tooLong
        case .Sealed: self = .sealed
        case .Refused(let code): self = .refused(code: String(code.prefix(64)))
        case .Unexpected: self = .unexpected
        }
    }

    /// An `http://` address to a server that is not this computer is refused with its own words.
    static func address(_ typed: String, _ error: Error) -> Problem {
        let plain = typed.trimmingCharacters(in: .whitespaces).lowercased().hasPrefix("http://")
        if case .BadAddress = error as? Trouble, plain { return .addressPlain }
        return Problem(error)
    }

    var text: String {
        switch self {
        case .badAddress: return String(localized: "address_bad")
        case .addressPlain: return String(localized: "address_plain")
        case .offline: return String(localized: "server_unreachable")
        case .wrongPassword: return String(localized: "wrong_credentials")
        case .wrongCode: return String(localized: "wrong_code")
        case .codeExpired: return String(localized: "code_expired")
        case .unverified: return String(localized: "unverified")
        case .wait(let seconds): return String(format: String(localized: "too_many"), String(seconds))
        case .signedOut: return String(localized: "session_ended")
        case .vaultClosed: return String(localized: "vault_closed")
        case .notAllowed: return String(localized: "not_allowed")
        case .gone: return String(localized: "gone")
        case .tooLong: return String(localized: "too_long")
        case .sealed: return String(localized: "keys_elsewhere")
        case .refused(let code): return String(format: String(localized: "refused"), code)
        case .unexpected: return String(localized: "unexpected")
        case .missing: return String(localized: "sign_in_missing")
        }
    }
}

enum Screen: Equatable {
    case starting
    case signIn(address: String, problem: Problem?, busy: Bool)
    case code(problem: Problem?, busy: Bool)
    case inside(me: Person)
}

extension Place {
    var key: String {
        switch self {
        case .channel(_, let channel): return "c:\(channel)"
        case .direct(let dm, _): return "d:\(dm)"
        case .group(let group): return "g:\(group)"
        }
    }
}

/// The core says what changed on its own threads; only a note is taken there.
private final class Relay: Watcher, @unchecked Sendable {
    weak var session: Session?
    func changed(what: Changed) {
        Task { @MainActor [weak session] in session?.look(what) }
    }
}

/// The phone's whole state, on the main actor. Same steps as Android's `Session`.
@MainActor
final class Session: ObservableObject {
    @Published private(set) var screen: Screen = .starting
    @Published private(set) var link: Link = .resting
    @Published private(set) var servers: [ServerRow] = []
    @Published private(set) var channels: [String: [ChannelSection]] = [:]
    @Published private(set) var directs: [DirectRow] = []
    @Published private(set) var talks: [String: TalkView] = [:]
    @Published var problem: Problem?

    private let vault: Vault
    private let defaults: UserDefaults
    private let relay = Relay()
    private var bridge: Bridge?

    init(vault: Vault, defaults: UserDefaults = .standard) {
        self.vault = vault
        self.defaults = defaults
        relay.session = self
    }

    private var keptAddress: String? {
        get { defaults.string(forKey: "bridge.server") }
        set { defaults.set(newValue, forKey: "bridge.server") }
    }

    fileprivate func look(_ what: Changed) {
        guard let bridge else { return }
        switch what {
        case .link(let link): self.link = link
        case .servers: servers = bridge.servers()
        case .channels(let id): channels[id] = bridge.channels(serverId: id)
        case .directs: directs = bridge.directs()
        case .talk(let place): talks[place.key] = bridge.talk(place: place)
        case .signedOut: signedOut(.signedOut)
        }
    }

    private func signedOut(_ problem: Problem?) {
        servers = []
        channels = [:]
        directs = []
        talks = [:]
        link = .resting
        screen = .signIn(address: bridge?.address() ?? keptAddress ?? "", problem: problem, busy: false)
    }

    private func open(_ address: String) throws -> Bridge {
        if let bridge, bridge.address() == address { return bridge }
        let new = try Bridge(address: address, vault: vault, watcher: relay)
        bridge = new
        return new
    }

    func start() async {
        guard let address = keptAddress else {
            screen = .signIn(address: "", problem: nil, busy: false)
            return
        }
        do {
            if let me = try await open(address).resume() {
                await entered(me)
            } else {
                screen = .signIn(address: address, problem: nil, busy: false)
            }
        } catch {
            screen = .signIn(address: address, problem: Problem(error), busy: false)
        }
    }

    func signIn(typed: String, name: String, password: String) async {
        if name.trimmingCharacters(in: .whitespaces).isEmpty || password.isEmpty {
            screen = .signIn(address: typed, problem: .missing, busy: false)
            return
        }
        let address: String
        do {
            address = try serverAddress(typed: typed)
        } catch {
            screen = .signIn(address: typed, problem: Problem.address(typed, error), busy: false)
            return
        }
        screen = .signIn(address: typed, problem: nil, busy: true)
        do {
            switch try await open(address).signIn(name: name, password: password) {
            case .in(let me):
                keptAddress = address
                await entered(me)
            case .codeWanted:
                keptAddress = address
                screen = .code(problem: nil, busy: false)
            }
        } catch {
            screen = .signIn(address: typed, problem: Problem(error), busy: false)
        }
    }

    func secondStep(_ code: String) async {
        guard let bridge else { return }
        screen = .code(problem: nil, busy: true)
        do {
            await entered(try await bridge.secondStep(code: code.trimmingCharacters(in: .whitespaces)))
        } catch {
            let problem = Problem(error)
            screen = problem == .codeExpired
                ? .signIn(address: bridge.address(), problem: problem, busy: false)
                : .code(problem: problem, busy: false)
        }
    }

    func backToSignIn() {
        screen = .signIn(address: bridge?.address() ?? keptAddress ?? "", problem: nil, busy: false)
    }

    private func entered(_ me: Person) async {
        screen = .inside(me: me)
        link = bridge?.link() ?? .resting
        await loadHome()
    }

    func loadHome() async {
        guard let bridge else { return }
        await attempt { try await bridge.loadServers() }
        await attempt { try await bridge.loadDirects() }
        servers = bridge.servers()
        directs = bridge.directs()
    }

    func loadChannels(_ id: String) async {
        guard let bridge else { return }
        await attempt { try await bridge.loadChannels(serverId: id) }
        channels[id] = bridge.channels(serverId: id)
    }

    func openTalk(_ place: Place) async {
        guard let bridge else { return }
        await attempt { try await bridge.open(place: place) }
        talks[place.key] = bridge.talk(place: place)
    }

    func leaveTalk() async { await bridge?.leave() }

    func loadOlder(_ place: Place) async {
        guard let bridge else { return }
        await attempt { try await bridge.loadOlder(place: place) }
        talks[place.key] = bridge.talk(place: place)
    }

    @discardableResult
    func send(_ place: Place, _ words: String, answers: String?) async -> Bool {
        await talkAction(place) { try await $0.send(place: place, words: words, answers: answers) }
    }

    func sendAgain(_ place: Place, _ id: String) async {
        await talkAction(place) { try await $0.sendAgain(place: place, id: id) }
    }

    func discard(_ place: Place, _ id: String) {
        guard let bridge else { return }
        bridge.discard(place: place, id: id)
        talks[place.key] = bridge.talk(place: place)
    }

    @discardableResult
    func edit(_ place: Place, _ id: String, _ words: String) async -> Bool {
        await talkAction(place) { try await $0.edit(place: place, id: id, words: words) }
    }

    func delete(_ place: Place, _ id: String) async {
        await talkAction(place) { try await $0.delete(place: place, id: id) }
    }

    func react(_ place: Place, _ id: String, _ emoji: String) async {
        await talkAction(place) { try await $0.react(place: place, id: id, emoji: emoji) }
    }

    @discardableResult
    private func talkAction(_ place: Place, _ action: (Bridge) async throws -> Void) async -> Bool {
        guard let bridge else { return false }
        let ok = await attempt { try await action(bridge) }
        talks[place.key] = bridge.talk(place: place)
        return ok
    }

    @discardableResult
    private func attempt(_ action: () async throws -> Void) async -> Bool {
        do {
            try await action()
            problem = nil
            return true
        } catch {
            let shown = Problem(error)
            if shown == .signedOut { signedOut(shown) } else { problem = shown }
            return false
        }
    }

    /// In front of a person or not: behind other apps the core keeps no live connection.
    func awake(_ awake: Bool) { bridge?.awake(awake: awake) }

    func signOut() async {
        guard let bridge else { return }
        // Here it is over in any case: the core forgot the sign-in before it asked the server.
        try? await bridge.signOut()
        signedOut(nil)
    }

    /// Lets go of the core; what it held is freed with it.
    func close() {
        bridge = nil
        link = .resting
    }
}
