import AVFoundation
import Foundation
import SwiftUI

/// What a problem is on the screen; never the server's own words. Same list as Android's `Problem`.
enum Problem: Equatable {
    case badAddress, addressPlain, offline, wrongPassword, wrongCode, codeExpired, unverified
    case wait(seconds: UInt64)
    case signedOut, vaultClosed, notAllowed, gone, tooLong, sealed, secondFactor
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
        case .SecondFactor: self = .secondFactor
        case .Refused(let code): self = .refused(code: String(code.prefix(64)))
        case .Unexpected: self = .unexpected
        }
    }

    /// A problem of letting a device in, where the server's refusals have words of their own.
    var pairText: String {
        switch self {
        case .gone: return String(localized: "pair_unknown")
        case .offline: return String(localized: "pair_lost")
        case .refused(code: "PAIRING_TAKEN"): return String(localized: "pair_taken")
        case .refused(code: "PAIRING_SIGN_IN_AGAIN"): return String(localized: "pair_sign_in_again")
        default: return text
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
        case .sealed: return String(localized: "sealed_not_sent")
        case .secondFactor: return String(localized: "second_factor")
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
    /// This device asks to be let in by another one: the code, and where it stands.
    case pair(address: String, offer: PairOffer?, read: Bool, ended: Paired?, problem: Problem?)
}

/// Letting another device in from this one.
struct LetIn: Equatable {
    enum Done: Equatable { case allowed, refused }
    var ask: PairAsk?
    var secondFactor = false
    var busy = false
    var problem: Problem?
    var done: Done?
}

/// Where this account is signed in and which sessions are the person's own devices (the desktop's Sessions page).
struct Devices: Equatable {
    enum Done: Equatable { case ended, endedOthers, endedUnmarked, marked, unmarked }
    /// `nil` until the list was read once.
    var view: SessionsView?
    var busy = false
    var problem: Problem?
    /// The session whose mark asks for the password again.
    var marking: String?
    var secondFactor = false
    var done: Done?
}

extension SessionRow {
    /// Which program and system, as for a device that asks to be let in.
    var label: String {
        let name: String
        switch app {
        case "desktop": name = String(localized: "session_desktop")
        case "mobile": name = String(localized: "session_mobile")
        case "unknown": name = String(localized: "session_unknown")
        default: name = app
        }
        return system.isEmpty ? name : "\(name) · \(system)"
    }
}

extension PairAsk {
    /// Which program asks, as the desktop calls it: Bridge's own apps in words, a browser by its name.
    var client: String {
        let name: String
        switch app {
        case "desktop": name = String(localized: "session_desktop")
        case "mobile": name = String(localized: "session_mobile")
        case "unknown": name = String(localized: "session_unknown")
        default: name = app
        }
        return system.isEmpty ? name : "\(name) · \(system)"
    }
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
    /// Friends, requests and blocked people (NATIVE-PARITY A6, A10), as the core last read them.
    @Published private(set) var people = PeopleView(loaded: false, friends: [], asking: [], blocked: [])
    /// The world of a voice channel and its match, as the core last said; `nil` before it was asked once.
    @Published private(set) var play: PlayView?
    /// The voice call this phone is in, as the core last said.
    @Published private(set) var call: CallView?
    /// How the last call ended, when it was not left.
    @Published private(set) var callEnded: CallEnd?
    /// The stage this phone is at; its sound is `call`.
    @Published private(set) var stage: StageView?
    /// What the stage said once about this person's role, until the screen has said it.
    @Published var stageSaid: StageSaid?
    /// Who played a sound of the soundboard in the call last, until the screen has said it.
    @Published var soundHeard: SoundHeard?
    /// The page being written, as the core last said (rust/bridge-mobile/src/page_edit.rs); nil when none is open.
    @Published private(set) var pageEdit: PageEditView?
    /// A call between two people, as the core last said.
    @Published private(set) var ring: RingView?
    /// Why the last call between two people ended, when it was not hung up here.
    @Published var ringEnded: RingEnd?
    /// Status of the call-bound ReplayKit screen share.
    @Published private(set) var screenShareStatus: ScreenShareStatus = .idle
    private var screenReceiver: ScreenBroadcastReceiver?
    private var callAudio: CallAudio?
    private var callHears = false
    /// The microphone was asked for since the stage was entered.
    private var askedOnStage = false
    @Published var problem: Problem?
    /// A link that opened the app, until the screen has followed it.
    @Published private(set) var opened: Opened?
    /// A sound is due (the core decides when, rust/bridge-mobile/src/cues.rs); `from` names who wrote.
    var onSound: (@MainActor (Cue, String) -> Void)?
    /// A direct or group message came while the app is behind others yet connected (a call keeps it so): who wrote, its
    /// words (empty when encrypted or without words) and the ids a tap leads by, as a pushed notice's.
    var onNotice: (@MainActor (String, String, [String: String]) -> Void)?

    private let vault: Vault
    private let defaults: UserDefaults
    /// The app's own folder for encrypted conversations, kept out of backups; `nil` keeps them off on this phone.
    private let sealedDir: String?
    private let relay = Relay()
    private var bridge: Bridge?

    init(vault: Vault, defaults: UserDefaults = .standard, sealedDir: String? = nil) {
        self.vault = vault
        self.defaults = defaults
        self.sealedDir = sealedDir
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
        case .people: people = bridge.people()
        case .play: play = bridge.play()
        case .call:
            call = bridge.call()
            if call == nil { stopScreenShare() }
            if let end = bridge.callEnded() { callEnded = end }
            lookAtStage(bridge)
            if let heard = bridge.soundHeard() { soundHeard = heard }
            settleCallAudio()
        // The pictures themselves are taken by the call screen's reader as often as it shows them.
        case .callPicture: break
        case .ring:
            ring = bridge.ring()
            if let end = bridge.ringEnded() { ringEnded = end }
            settleCallAudio()
        case .talk(let place): talks[place.key] = bridge.talk(place: place)
        case .pageEdit: pageEdit = bridge.pageEditing()
        case .signedOut: signedOut(.signedOut)
        case .sound(let cue, let from): onSound?(cue, from)
        case .notice(let from, let words, let data): onNotice?(from, words, data)
        }
    }

    private func signedOut(_ problem: Problem?) {
        stopScreenShare()
        servers = []
        channels = [:]
        directs = []
        talks = [:]
        people = PeopleView(loaded: false, friends: [], asking: [], blocked: [])
        call = nil
        stage = nil
        stageSaid = nil
        soundHeard = nil
        ring = nil
        pageEdit = nil
        settleCallAudio()
        devices = Devices()
        play = nil
        link = .resting
        screen = .signIn(address: bridge?.address() ?? keptAddress ?? "", problem: problem, busy: false)
    }

    private func open(_ address: String) throws -> Bridge {
        if let bridge, bridge.address() == address { return bridge }
        let new = try Bridge(address: address, vault: vault, watcher: relay)
        bridge = new
        if let sealedDir { new.keepSealedIn(dir: sealedDir) }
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

    private var pairing: Task<Void, Never>?
    @Published private(set) var letIn = LetIn()
    @Published private(set) var devices = Devices()

    /// The server's own page for making an account or setting a forgotten password anew, opened in the browser as on
    /// the desktop; nil, with the problem on the sign-in screen, where the address is not one to sign in to.
    func accountPageOf(typed: String, page: AccountPage) -> URL? {
        do {
            return URL(string: try accountPage(typed: typed, page: page))
        } catch {
            screen = .signIn(address: typed, problem: Problem.address(typed, error), busy: false)
            return nil
        }
    }

    /// Shows a code for this device on the server typed in the sign-in form, and waits for another device to allow it.
    func pairWithAnother(typed: String) {
        let address: String
        do {
            address = try serverAddress(typed: typed)
        } catch {
            screen = .signIn(address: typed, problem: Problem.address(typed, error), busy: false)
            return
        }
        pairing?.cancel()
        screen = .pair(address: typed, offer: nil, read: false, ended: nil, problem: nil)
        pairing = Task { [weak self] in
            guard let self else { return }
            do {
                let bridge = try self.open(address)
                let offer = try await bridge.pairBegin()
                self.screen = .pair(address: typed, offer: offer, read: false, ended: nil, problem: nil)
                while !Task.isCancelled {
                    try await Task.sleep(nanoseconds: 2_000_000_000)
                    let now = try await bridge.pairWait()
                    switch now {
                    case .waiting(_, let read):
                        self.screen = .pair(address: typed, offer: offer, read: read, ended: nil, problem: nil)
                    case .in(let me):
                        self.keptAddress = address
                        await self.entered(me)
                        return
                    default:
                        self.screen = .pair(address: typed, offer: offer, read: false, ended: now, problem: nil)
                        return
                    }
                }
            } catch is CancellationError {
                return
            } catch {
                self.screen = .pair(address: typed, offer: nil, read: false, ended: nil, problem: Problem(error))
            }
        }
    }

    /// Gives the code up and goes back to the sign-in form.
    func stopPairing() {
        pairing?.cancel()
        pairing = nil
        if let bridge { Task { try? await bridge.pairCancel() } }
        backToSignIn()
    }

    func letInAgain() { letIn = LetIn() }

    /// Looks up the code of another device (typed, or the link its squares hold).
    func pairLook(_ code: String) async {
        guard let bridge else { return }
        letIn = LetIn(busy: true)
        do {
            letIn = LetIn(ask: try await bridge.pairLook(code: code))
        } catch {
            letIn = LetIn(problem: Problem(error))
        }
    }

    /// Lets the device that was looked at in; the password again, or with two-factor sign-in a code of the app.
    func pairAllow(password: String, second: String?) async {
        guard let bridge, let ask = letIn.ask else { return }
        let before = letIn
        letIn.busy = true
        letIn.problem = nil
        do {
            try await bridge.pairAllow(code: ask.code, password: password, second: second)
            letIn = LetIn(ask: ask, done: .allowed)
        } catch {
            let problem = Problem(error)
            letIn = before
            letIn.problem = problem
            letIn.secondFactor = before.secondFactor || problem == .secondFactor
        }
    }

    /// The code this phone shows, to be let into encrypted conversations by another device of the person.
    func sealedCode() async -> String? { await bridge?.sealedCode() }

    /// Lets another device of the person in by its code; `nil` when it was let in.
    func sealedAdmit(_ code: String) async -> SealedTrouble? {
        guard let bridge else { return .store }
        return await bridge.sealedAdmit(code: code)
    }

    /// Begins encryption in a conversation, after the person confirmed it; `nil` when it was begun.
    func sealedBegin(_ place: Place) async -> SealedTrouble? {
        guard let bridge else { return .store }
        let trouble = await bridge.sealedBegin(place: place)
        talks[place.key] = bridge.talk(place: place)
        return trouble
    }

    func sealedRestart(_ place: Place) async -> SealedTrouble? {
        guard let bridge else { return .store }
        return await bridge.sealedRestart(place: place)
    }

    func sealedRejoin(_ place: Place) async { await bridge?.sealedRejoin(place: place) }

    func safetyCode(_ place: Place) async -> String? { await bridge?.safetyCode(place: place) }

    func sealedTrust(_ place: Place) async -> SealedTrust? { await bridge?.sealedTrust(place: place) }

    /// The codes were compared and are the same (`verified`), or the person goes on without comparing.
    func sealedDecide(_ place: Place, code: String, verified: Bool) async -> SealedTrouble? {
        guard let bridge else { return .store }
        return await bridge.sealedDecide(place: place, code: code, verified: verified)
    }

    /// Reads where this account is signed in.
    @discardableResult
    func loadDevices() async -> Bool { await devicesStep(nil) { try await $0.sessions() } }

    /// Ends another session; this phone's own ends by signing out.
    func endDevice(_ id: String) async { await devicesStep(.ended) { try await $0.endSession(id: id) } }

    /// Ends every other session, or only those not marked as the person's devices.
    func endOtherDevices(unmarkedOnly: Bool) async {
        await devicesStep(unmarkedOnly ? .endedUnmarked : .endedOthers) { try await $0.endOtherSessions(unmarkedOnly: unmarkedOnly) }
    }

    /// Opens the step that marks a session as the person's device: it asks for the password again.
    func beginMark(_ id: String) {
        devices.marking = id
        devices.problem = nil
        devices.done = nil
    }

    func cancelMark() {
        devices.marking = nil
        devices.problem = nil
        devices.secondFactor = false
    }

    /// Marks the session being marked, under a name or none; with two-factor sign-in a code of the app instead.
    func markDevice(name: String, password: String, second: String?) async {
        guard let id = devices.marking else { return }
        if await devicesStep(.marked, { try await $0.trustSession(id: id, name: name, password: password, second: second) }) {
            devices.marking = nil
            devices.secondFactor = false
        } else {
            devices.secondFactor = devices.secondFactor || devices.problem == .secondFactor
        }
    }

    /// Takes the mark off; nothing is asked again for that.
    func unmarkDevice(_ id: String) async { await devicesStep(.unmarked) { try await $0.untrustSession(id: id) } }

    @discardableResult
    private func devicesStep(_ done: Devices.Done?, _ step: (Bridge) async throws -> SessionsView) async -> Bool {
        guard let bridge else { return false }
        devices.busy = true
        devices.problem = nil
        devices.done = nil
        do {
            let view = try await step(bridge)
            devices.view = view
            devices.busy = false
            devices.done = done
            return true
        } catch {
            let problem = Problem(error)
            devices.busy = false
            devices.problem = problem
            if problem == .signedOut { signedOut(problem) }
            return false
        }
    }

    func pairRefuse() async {
        guard let bridge, let ask = letIn.ask else { return }
        do {
            try await bridge.pairRefuse(code: ask.code)
            letIn = LetIn(ask: ask, done: .refused)
        } catch {
            letIn.problem = Problem(error)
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

    /// The results of the games in a server; nil where the server did not give them, and says why.
    func gameResults(_ serverId: String) async -> ResultsView? {
        guard let bridge else { return nil }
        var results: ResultsView?
        await attempt { results = try await bridge.gameResults(serverId: serverId) }
        return results
    }

    func tournaments(_ serverId: String) async -> [TournamentRow]? { await cupStep { try await $0.tournaments(serverId: serverId) } }

    /// The game courses the community drew; nil when they could not be read.
    func gameCourses(_ serverId: String, game: String = "mini-golf") async -> [CourseRow]? {
        guard let bridge else { return nil }
        var rows: [CourseRow]?
        await attempt { rows = try await bridge.coursesForGame(serverId: serverId, game: game) }
        return rows
    }

    func joinTournament(_ serverId: String, _ id: String) async -> [TournamentRow]? {
        await cupStep { try await $0.joinTournament(serverId: serverId, id: id) }
    }

    func leaveTournament(_ serverId: String, _ id: String) async -> [TournamentRow]? {
        await cupStep { try await $0.leaveTournament(serverId: serverId, id: id) }
    }

    private func cupStep(_ step: (Bridge) async throws -> [TournamentRow]) async -> [TournamentRow]? {
        guard let bridge else { return nil }
        var rows: [TournamentRow]?
        await attempt { rows = try await step(bridge) }
        return rows
    }

    /// This person's profile as the server has it; nil where it did not say, and says why.
    func profile() async -> Profile? { await profileStep { try await $0.profile() } }

    /// The server decides; the profile as it is after it, or nil and why not.
    func saveProfile(name: String, bio: String, pronouns: String) async -> Profile? {
        await profileStep { try await $0.saveProfile(name: name, bio: bio, pronouns: pronouns) }
    }

    func setDmFrom(_ who: DmFrom) async -> Profile? { await profileStep { try await $0.setDmFrom(who: who) } }

    func setHidden(_ hidden: Bool) async -> Profile? { await profileStep { try await $0.setHidden(hidden: hidden) } }

    /// The account's security as the server has it now: two-factor, recovery codes, e-mail, passkeys.
    func security() async -> SecurityView? { await step { try await $0.security() } }

    /// True once changed; this session stays, the others end.
    func changePassword(old: String, new: String) async -> Bool {
        await step { try await $0.changePassword(old: old, new: new) } != nil
    }

    func beginTwoFactor(password: String) async -> Authenticator? { await step { try await $0.beginTwoFactor(password: password) } }

    /// The recovery codes, shown once.
    func confirmTwoFactor(code: String) async -> [String]? { await step { try await $0.confirmTwoFactor(code: code) } }

    func endTwoFactor(password: String, code: String?) async -> SecurityView? {
        await step { try await $0.endTwoFactor(password: password, code: code) }
    }

    func newRecoveryCodes(password: String, code: String?) async -> [String]? {
        await step { try await $0.newRecoveryCodes(password: password, code: code) }
    }

    func setEmail(_ address: String, password: String, code: String?) async -> SecurityView? {
        await step { try await $0.setEmail(address: address, password: password, code: code) }
    }

    func resendEmail() async -> Bool { await step { try await $0.resendEmail() } != nil }

    func renamePasskey(_ id: String, name: String) async -> SecurityView? { await step { try await $0.renamePasskey(id: id, name: name) } }

    /// True: removed; false: it is the last way in, and the server kept it; nil: refused.
    func removePasskey(_ id: String, password: String, code: String?) async -> Bool? {
        await step { try await $0.removePasskey(id: id, password: password, code: code) }
    }

    /// The profile's picture; nil takes it away.
    func setProfilePicture(_ picture: Picture?) async -> Profile? {
        await profileStep { try await $0.setProfilePicture(picture: picture) }
    }

    private func profileStep(_ step: (Bridge) async throws -> Profile) async -> Profile? {
        guard let bridge else { return nil }
        var profile: Profile?
        await attempt { profile = try await step(bridge) }
        // The name shown at the top follows the one just saved.
        if profile != nil, case .inside = screen, let me = bridge.me() { screen = .inside(me: me) }
        return profile
    }

    /// A link that lets someone into the server; nil where the server did not make one, and says why.
    /// The catalog's bots for a community; nil where they could not be read.
    func bots(_ serverId: String, _ words: String) async -> [BotRow]? {
        await botStep { try await $0.botsFor(serverId: serverId, words: words) }
    }

    /// Adds a bot, agreeing to what it asks as it was shown.
    func addBot(_ serverId: String, _ bot: BotRow) async -> [BotRow]? {
        await botStep { try await $0.addBot(serverId: serverId, bot: bot) }
    }

    func removeBot(_ serverId: String, _ botId: String) async -> [BotRow]? {
        await botStep { try await $0.removeBot(serverId: serverId, botId: botId) }
    }

    private func botStep(_ step: (Bridge) async throws -> [BotRow]) async -> [BotRow]? {
        guard let bridge else { return nil }
        var rows: [BotRow]?
        let ok = await attempt { rows = try await step(bridge) }
        return ok ? rows : nil
    }

    /// The packages of the marketplace of `kind` in `category` (all where empty) that answer `words`, from `offset` on.
    func packages(_ kind: String, _ words: String, in category: String = "", from offset: UInt64 = 0) async -> PackageShelf? {
        await step { try await $0.packages(kind: kind, words: words, category: category, offset: offset) }
    }

    /// The categories of `kind`, as the server names them.
    func packageCategories(_ kind: String) async -> [String]? {
        await step { try await $0.packageCategories(kind: kind) }
    }

    /// One package, its file checked against the publisher's key on this phone.
    func packageOf(_ id: String) async -> PackageView? {
        await step { try await $0.packageOf(id: id) }
    }

    /// Installs the package as it was shown; `newKey` agrees to the publisher's new key after the person was told.
    func installPackage(_ shown: PackageView, newKey: Bool) async -> PackageView? {
        await step { try await $0.installPackage(shown: shown, newKey: newKey) }
    }

    func removePackage(_ shown: PackageView) async -> PackageView? {
        await step { try await $0.removePackage(shown: shown) }
    }

    /// Makes a community named `name` from the template as it was shown.
    func useTemplate(_ shown: PackageView, _ name: String) async -> Bool {
        await step { try await $0.useTemplate(shown: shown, name: name) } != nil
    }

    private func step<T: Sendable>(_ work: (Bridge) async throws -> T) async -> T? {
        guard let bridge else { return nil }
        var done: T?
        let ok = await attempt { done = try await work(bridge) }
        return ok ? done : nil
    }

    /// The answers to a message of a channel, begun on first use; nil where they could not be read.
    func answersTo(_ messageId: String) async -> ThreadView? {
        await threadStep { try await $0.answersTo(messageId: messageId) }
    }

    func thread(_ threadId: String) async -> ThreadView? {
        await threadStep { try await $0.threadOf(threadId: threadId) }
    }

    /// Answers in a thread; the thread as it is then, or nil where the server did not take it.
    func answerIn(_ threadId: String, _ words: String) async -> ThreadView? {
        await threadStep { try await $0.answerIn(threadId: threadId, words: words, nonce: nil) }
    }

    /// The posts of a forum channel; nil where they could not be read.
    func forum(_ channelId: String) async -> [PostRow]? {
        guard let bridge else { return nil }
        var posts: [PostRow]?
        let ok = await attempt { posts = try await bridge.forum(channelId: channelId) }
        return ok ? posts : nil
    }

    func setPostPinned(_ threadId: String, _ pinned: Bool) async -> Bool {
        guard let bridge else { return false }
        return await attempt { try await bridge.setPostPinned(threadId: threadId, pinned: pinned) }
    }

    func setPostLocked(_ threadId: String, _ locked: Bool) async -> Bool {
        guard let bridge else { return false }
        return await attempt { try await bridge.setPostLocked(threadId: threadId, locked: locked) }
    }

    func newPost(_ channelId: String, _ title: String, _ text: String) async -> ThreadView? {
        await threadStep { try await $0.newPost(channelId: channelId, title: title, text: text) }
    }

    private func threadStep(_ step: (Bridge) async throws -> ThreadView) async -> ThreadView? {
        guard let bridge else { return nil }
        var view: ThreadView?
        let ok = await attempt { view = try await step(bridge) }
        return ok ? view : nil
    }

    /// The pages and tasks of a channel; nil where they could not be read (the problem says why).
    func notes(_ channelId: String) async -> NotesView? {
        await notesStep { try await $0.notes(channelId: channelId) }
    }

    func addTask(_ channelId: String, _ title: String) async -> NotesView? {
        await notesStep { try await $0.addTask(channelId: channelId, title: title) }
    }

    /// Ticks a task off or not; a task changed meanwhile is shown as it is now.
    func tickTask(_ channelId: String, _ task: TaskRow, _ done: Bool) async -> NotesView? {
        await notesStep { try await $0.tickTask(channelId: channelId, task: task, done: done) }
    }

    func page(_ channelId: String, _ id: String) async -> PageView? {
        guard let bridge else { return nil }
        var page: PageView?
        let ok = await attempt { page = try await bridge.pageOf(channelId: channelId, id: id) }
        return ok ? page : nil
    }

    /// Opens a page to write in, together with whoever else types in it; false where it could not be opened.
    func openPage(_ channelId: String, _ id: String) async -> Bool {
        guard let bridge else { return false }
        return await attempt { pageEdit = try await bridge.openPage(channelId: channelId, pageId: id) }
    }

    /// The field now reads `text`; answers the page as the core has it then, with what others typed meanwhile.
    func editPage(_ text: String, caret: UInt32?) async -> PageEditView? {
        guard let bridge else { return nil }
        var view: PageEditView?
        let ok = await attempt { view = try await bridge.editPage(text: text, caret: caret) }
        if ok, let view { pageEdit = view }
        return ok ? view : nil
    }

    func retitlePage(_ title: String) async {
        guard let bridge else { return }
        _ = await attempt { pageEdit = try await bridge.retitlePage(title: title) }
    }

    /// Sends what waits and closes the page; answers how it was left (pending above zero: some was not sent).
    func closePage() async -> PageEditView? {
        guard let bridge else { return nil }
        let left = await bridge.closePage()
        pageEdit = nil
        return left
    }

    private func notesStep(_ step: (Bridge) async throws -> NotesView) async -> NotesView? {
        guard let bridge else { return nil }
        var view: NotesView?
        let ok = await attempt { view = try await step(bridge) }
        return ok ? view : nil
    }

    /// The polls of a channel; nil where they could not be read (the problem says why).
    func polls(_ channelId: String) async -> [PollRow]? {
        await pollStep { try await $0.polls(channelId: channelId) }
    }

    /// Chooses an answer, or turns it over where several may be chosen; the polls as they are then.
    func vote(_ channelId: String, _ pollId: String, _ choiceId: String) async -> [PollRow]? {
        await pollStep { try await $0.vote(channelId: channelId, pollId: pollId, choiceId: choiceId) }
    }

    /// Takes this account's vote back, where the poll allows it.
    func unvote(_ channelId: String, _ pollId: String) async -> [PollRow]? {
        await pollStep { try await $0.unvote(channelId: channelId, pollId: pollId) }
    }

    func createPoll(_ channelId: String, question: String, answers: String,
                    several: Bool, changeable: Bool, minutes: UInt32) async -> PollRow? {
        guard let bridge else { return nil }
        var made: PollRow?
        let ok = await attempt {
            made = try await bridge.createPoll(channelId: channelId, question: question, answers: answers,
                                                several: several, changeable: changeable, minutes: minutes)
        }
        return ok ? made : nil
    }

    private func pollStep(_ step: (Bridge) async throws -> [PollRow]) async -> [PollRow]? {
        guard let bridge else { return nil }
        var rows: [PollRow]?
        let ok = await attempt { rows = try await step(bridge) }
        return ok ? rows : nil
    }

    /// Mentions, replies and direct messages that wait for this account; nil where it could not be read.
    func inbox(_ filter: InboxFilter) async -> InboxView? {
        guard let bridge else { return nil }
        var view: InboxView?
        let ok = await attempt { view = try await bridge.inbox(filter: filter) }
        return ok ? view : nil
    }

    /// One thing is read, or with a nil id everything; the inbox as it is then.
    func inboxRead(_ id: String?, _ filter: InboxFilter) async -> InboxView? {
        guard let bridge else { return nil }
        var view: InboxView?
        let ok = await attempt {
            if let id {
                view = try await bridge.inboxRead(id: id, filter: filter)
            } else {
                view = try await bridge.inboxReadAll(filter: filter)
            }
        }
        return ok ? view : nil
    }

    /// A server's events still to come, the soonest first; nil where they could not be read (the problem says why).
    func events(_ serverId: String) async -> [EventRow]? {
        guard let bridge else { return nil }
        var rows: [EventRow]?
        let ok = await attempt { rows = try await bridge.events(serverId: serverId) }
        return ok ? rows : nil
    }

    /// Gives, changes or, with nil, takes back this account's answer; the events as they are then.
    func answerEvent(_ serverId: String, _ eventId: String, _ answer: Answer?) async -> [EventRow]? {
        guard let bridge else { return nil }
        var rows: [EventRow]?
        let ok = await attempt { rows = try await bridge.answerEvent(serverId: serverId, eventId: eventId, answer: answer) }
        return ok ? rows : nil
    }

    func makeInvite(_ serverId: String) async -> String? {
        guard let bridge else { return nil }
        var link: String?
        await attempt { link = try await bridge.makeInvite(serverId: serverId) }
        return link
    }

    /// The owner cannot leave, and is told so by the server.
    func leaveServer(_ serverId: String) async -> Bool {
        guard let bridge else { return false }
        let left = await attempt { try await bridge.leaveServer(serverId: serverId) }
        servers = bridge.servers()
        return left
    }

    /// Only its owner may.
    func renameServer(_ serverId: String, _ name: String) async -> Bool {
        guard let bridge else { return false }
        let renamed = await attempt { try await bridge.renameServer(serverId: serverId, name: name) }
        servers = bridge.servers()
        return renamed
    }

    /// How much a server tells this person; nil where the server did not say, and says why.
    func serverNotices(_ serverId: String) async -> Notices? {
        guard let bridge else { return nil }
        var notices: Notices?
        await attempt { notices = try await bridge.serverNotices(serverId: serverId) }
        return notices
    }

    @discardableResult
    func setServerNotices(_ serverId: String, _ notices: Notices) async -> Bool {
        guard let bridge else { return false }
        return await attempt { try await bridge.setServerNotices(serverId: serverId, notices: notices) }
    }

    /// A channel's own rule: `known` is false while it could not be read; `notices` nil follows the server.
    func channelNotices(_ serverId: String, _ channelId: String) async -> (known: Bool, notices: Notices?) {
        guard let bridge else { return (false, nil) }
        var notices: Notices?
        let read = await attempt { notices = try await bridge.channelNotices(serverId: serverId, channelId: channelId) }
        return (read, notices)
    }

    /// `nil` follows the server again.
    @discardableResult
    func setChannelNotices(_ channelId: String, _ notices: Notices?) async -> Bool {
        guard let bridge else { return false }
        return await attempt { try await bridge.setChannelNotices(channelId: channelId, notices: notices) }
    }

    /// A link the system handed over; what is not a place is dropped.
    func openLink(_ url: String) {
        if let link = openedLink(url: url) { opened = link }
    }

    /// A tapped notice: its ids lead where a link would, and nowhere else (rust/bridge-mobile/src/push.rs).
    func openNotice(_ data: [String: String]) {
        if let link = openedNotice(data: data) { opened = link }
    }

    var signedIn: Bool {
        if case .inside = screen { return true }
        return false
    }

    /// The token the system gave this installation goes to the server with this sign-in. Quietly: without it the app
    /// works as before, only without notices while it is closed.
    func pushToken(_ token: String) async {
        guard let bridge, signedIn else { return }
        try? await bridge.registerPush(service: .ios, token: token)
    }

    /// Everything is in front of the person: the server clears the number on the icons of their other phones too.
    func noticesSeen() async {
        guard let bridge, signedIn else { return }
        try? await bridge.clearBadge()
    }

    func followed() {
        opened = nil
    }

    /// The conversation a link leads to among this person's own; nil where there is none.
    /// The conversation open last on this phone, as a link; nil before any or after signing out.
    func lastPlace() -> Opened? { bridge?.lastPlace() }

    func placeOfLink(_ link: Opened) async -> LinkPlace? {
        guard let bridge else { return nil }
        var found: LinkPlace?
        await attempt { found = try await bridge.placeOfLink(link: link) }
        return found
    }

    /// Joins the server of an invite, typed as its code or pasted as its link; gives its row once the server let in.
    func joinByInvite(_ typed: String) async -> ServerRow? {
        guard let bridge else { return nil }
        var joined: String?
        await attempt { joined = try await bridge.joinByInvite(typed: typed) }
        servers = bridge.servers()
        guard let joined else { return nil }
        return servers.first { $0.id == joined }
    }

    /// The pinned messages of a channel, newest first; nil where the server did not give them, and says why.
    func pinned(serverId: String, channelId: String) async -> [MessageRow]? {
        guard let bridge else { return nil }
        var rows: [MessageRow]?
        await attempt { rows = try await bridge.pinned(channelId: channelId) }
        return rows
    }

    /// Pins a message of a channel or takes the pin away; the server decides whether this person may.
    @discardableResult
    func pin(serverId: String, channelId: String, id: String, pinned: Bool) async -> Bool {
        guard let bridge else { return false }
        return await attempt {
            try await bridge.pin(serverId: serverId, channelId: channelId, messageId: id, pinned: pinned)
        }
    }

    /// Messages of a server with these words, best first; nothing for fewer than two letters.
    func search(serverId: String, words: String) async -> [Found]? {
        guard let bridge else { return nil }
        var found: [Found]?
        await attempt { found = try await bridge.search(serverId: serverId, words: words) }
        return found
    }

    /// Saves a message for later: true when saved now, false when it was saved already, nil where it was not taken.
    func save(_ place: Place, _ id: String) async -> Bool? {
        guard let bridge else { return nil }
        var created: Bool?
        await attempt { created = try await bridge.save(place: place, messageId: id) }
        return created
    }

    /// The saved messages, newest first; nil where the server did not give them, and says why.
    func saved() async -> [SavedRow]? {
        guard let bridge else { return nil }
        var rows: [SavedRow]?
        await attempt { rows = try await bridge.saved() }
        return rows
    }

    /// Takes a saved message away from the list; the message stays where it was written.
    @discardableResult
    /// Brings a saved message back to mind in so many minutes, or with nil not at all; the list as it is then.
    func remindSaved(_ id: String, _ inMinutes: UInt32?) async -> [SavedRow]? {
        guard let bridge else { return nil }
        var rows: [SavedRow]?
        let ok = await attempt { rows = try await bridge.remindSaved(id: id, inMinutes: inMinutes) }
        return ok ? rows : nil
    }

    func unsave(_ id: String) async -> Bool {
        guard let bridge else { return false }
        return await attempt { try await bridge.unsave(id: id) }
    }

    func loadPeople() async { await peopleAction { try await $0.loadPeople() } }

    /// Each step is decided again by the server; the lists are read again after it.
    @discardableResult
    func askFriend(_ username: String) async -> Bool { await peopleAction { try await $0.askFriend(username: username) } }

    func answerFriend(_ requestId: String, accept: Bool) async {
        await peopleAction { try await $0.answerFriend(requestId: requestId, accept: accept) }
    }

    func removeFriend(_ userId: String) async { await peopleAction { try await $0.removeFriend(userId: userId) } }

    func block(_ userId: String) async { await peopleAction { try await $0.block(userId: userId) } }

    func unblock(_ userId: String) async { await peopleAction { try await $0.unblock(userId: userId) } }

    @discardableResult
    private func peopleAction(_ action: (Bridge) async throws -> Void) async -> Bool {
        guard let bridge else { return false }
        let ok = await attempt { try await action(bridge) }
        people = bridge.people()
        return ok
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

    /// Pictures to a channel, the words with the first; nothing goes when one of them is refused.
    func sendPictures(_ place: Place, _ pictures: [Picture], words: String) async -> Bool {
        await talkAction(place) { _ = try await $0.sendPictures(place: place, pictures: pictures, words: words) }
    }

    /// What a message carries, fetched with this sign-in from this server's uploads. `quiet` for a picture drawn in
    /// the conversation: one that cannot be fetched is left out without a problem shown, as the web does.
    func openAttachment(_ attached: Attached, quiet: Bool = false) async -> FileBytes? {
        guard let bridge else { return nil }
        if quiet { return try? await bridge.openAttachment(attached: attached) }
        var got: FileBytes?
        let ok = await attempt { got = try await bridge.openAttachment(attached: attached) }
        return ok ? got : nil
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

    /// The ten games, in the order of the shared catalogue.
    func games() -> [GameInfo] { bridge?.gameCatalog() ?? [] }

    /// The language of the games' own lines, as the system has it (`tr-TR`, `pt-BR`, ...).
    func playLanguage(_ tag: String) { bridge?.setPlayLanguage(tag: tag) }

    /// Into the world of a voice channel: its voice room first, muted and deaf, then the world.
    func enterWorld(serverId: String, channelId: String) async {
        guard let bridge else { return }
        await attempt { try await bridge.enterWorld(serverId: serverId, channelId: channelId) }
        play = bridge.play()
    }

    func leaveWorld() { playAction { $0.leaveWorld() } }

    /// Into the call of a voice channel, the microphone on where it may be used; another call is left first.
    func joinCall(serverId: String, channelId: String) async {
        guard let bridge else { return }
        callEnded = nil
        callHears = await AVAudioApplication.requestRecordPermission()
        // What this iPhone reads goes with the join.
        PhoneCodecs.tell(bridge)
        await attempt { try await bridge.joinCall(serverId: serverId, channelId: channelId) }
        call = bridge.call()
        lookAtStage(bridge)
        if let end = bridge.callEnded() { callEnded = end }
        if !callHears, call != nil { await setCallQuiet(muted: true, deafened: false) }
        settleCallAudio()
    }

    func leaveCall() async {
        stopScreenShare()
        guard let bridge else { return }
        await bridge.leaveCall()
        call = nil
        stage = nil
        play = bridge.play()
        settleCallAudio()
    }

    /// Deaf is muted too.
    func setCallQuiet(muted: Bool, deafened: Bool) async {
        guard let bridge else { return }
        await attempt { try await bridge.setCallQuiet(muted: muted, deafened: deafened) }
        call = bridge.call()
    }

    /// Turns the camera on in the call: the codec to begin writing in; `nil` with no call, or when it could not. What
    /// this iPhone reads and writes is told first.
    func startCamera(width: UInt32, height: UInt32) async -> VideoCodec? {
        guard let bridge else { return nil }
        var codec: VideoCodec?
        await attempt { codec = try await bridge.startCamera(width: width, height: height) }
        call = bridge.call()
        ring = bridge.ring()
        return codec
    }

    func stopCamera() async {
        guard let bridge else { return }
        await bridge.stopCamera()
        call = bridge.call()
        ring = bridge.ring()
    }

    /// Arms a call-bound ReplayKit broadcast socket before presenting the system broadcast picker.
    /// Leaving the call or signing out revokes and closes the receiver immediately.
    func armScreenShare() {
        stopScreenShare()
        guard let bridge, let share = bridge.prepareScreen() else {
            screenShareStatus = .failed
            return
        }
        guard let receiver = ScreenBroadcastReceiver(share: share, onStatus: { [weak self] status in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.screenShareStatus = status
                if status == .idle || status == .failed {
                    self.screenReceiver = nil
                    self.call = self.bridge?.call()
                }
            }
        }) else {
            share.revoke()
            screenShareStatus = .failed
            return
        }
        screenReceiver = receiver
        receiver.begin()
    }

    func stopScreenShare() {
        let receiver = screenReceiver
        screenReceiver = nil
        receiver?.stop()
        screenShareStatus = .idle
    }

    /// The camera's writer, which hands what VideoToolbox wrote to the core from its own queue.
    func cameraWriter() -> CameraWriter? { bridge.map { CameraWriter(bridge: $0) } }

    /// The reader of the others' pictures, from its own queue.
    func pictureReader() -> PictureReader? { bridge.map { PictureReader(bridge: $0) } }

    /// Who is talking changes all the time: a call screen asks again as often as it shows it.
    func refreshCall() {
        guard let bridge else { return }
        call = bridge.call()
        lookAtStage(bridge)
        settleCallAudio()
    }

    private func lookAtStage(_ bridge: Bridge) {
        let now = bridge.stage()
        if let said = now?.said { stageSaid = said }
        stage = now
    }

    /// Onto a stage as a listener, hearing it, with no microphone; a call or another stage is left first.
    func enterStage(serverId: String, channelId: String) async {
        guard let bridge else { return }
        callEnded = nil
        stageSaid = nil
        askedOnStage = false
        await attempt { try await bridge.enterStage(serverId: serverId, channelId: channelId) }
        call = bridge.call()
        lookAtStage(bridge)
        if let end = bridge.callEnded() { callEnded = end }
        settleCallAudio()
    }

    func leaveStage() async {
        guard let bridge else { return }
        await bridge.leaveStage()
        call = nil
        stage = nil
        settleCallAudio()
    }

    /// A hand, speaking or listening, and for who manages the stage: who speaks, its topic, whether it is live.
    func stageAct(_ act: StageAct) async {
        guard let bridge else { return }
        await attempt { try await bridge.stageAct(act: act) }
        lookAtStage(bridge)
    }

    /// The sounds of a server's soundboard and every server's own, found by their words.
    func sounds(serverId: String, search: String) async -> [SoundRow]? {
        guard let bridge else { return nil }
        var found: [SoundRow]?
        await attempt { found = try await bridge.sounds(serverId: serverId, search: search) }
        return found
    }

    /// Plays a sound into the call, for everybody in it.
    func playSound(_ soundId: String) async {
        guard let bridge else { return }
        await attempt { try await bridge.playSound(soundId: soundId) }
    }

    func soundPlayers() -> [SoundPlayer] { bridge?.soundPlayers() ?? [] }

    func hushSoundsOf(_ userId: String, hushed: Bool) { bridge?.hushSoundsOf(userId: userId, hushed: hushed) }

    /// Calls somebody, with pictures too when `video`; a call in a voice channel is left first.
    func ringPerson(userId: String, name: String, video: Bool = false) async {
        guard let bridge else { return }
        ringEnded = nil
        callHears = await AVAudioApplication.requestRecordPermission()
        if video { PhoneCodecs.tell(bridge) }
        await attempt { try await bridge.ringPerson(userId: userId, name: name, video: video) }
        ring = bridge.ring()
        call = bridge.call()
        if !callHears { bridge.setRingMuted(muted: true) }
        settleCallAudio()
    }

    func answerRing() async {
        guard let bridge else { return }
        callHears = await AVAudioApplication.requestRecordPermission()
        PhoneCodecs.tell(bridge)
        await bridge.answerRing()
        ring = bridge.ring()
        call = bridge.call()
        if !callHears { bridge.setRingMuted(muted: true) }
        settleCallAudio()
    }

    /// Declines the call that rings, gives up calling, or hangs up.
    func hangUp() async {
        guard let bridge else { return }
        await bridge.hangUp()
        ring = bridge.ring()
        settleCallAudio()
    }

    func setRingMuted(_ muted: Bool) {
        guard let bridge else { return }
        bridge.setRingMuted(muted: muted)
        ring = bridge.ring()
    }

    /// The microphone and the speaker run while the call does.
    private func settleCallAudio() {
        let talking = call != nil || ring.map { $0.phase == .connecting || $0.phase == .talking } == true
        // A stage's listener opens no microphone; made a speaker, the call opens one again.
        let hears = callHears && call?.listening != true
        if let audio = callAudio, !talking || audio.hears != hears {
            audio.stop()
            callAudio = nil
        }
        if talking, callAudio == nil, let bridge {
            let audio = CallAudio(bridge: bridge)
            do {
                try audio.start(hears: hears)
                callAudio = audio
            } catch {
                audio.stop()
            }
        }
        if talking, stage?.iSpeak == true, call?.listening == false, !callHears, !askedOnStage {
            // Made a speaker on a stage: the microphone is asked for now, once. Asked before, the system's answer stands.
            askedOnStage = true
            Task { @MainActor in
                callHears = await AVAudioApplication.requestRecordPermission()
                if callHears { settleCallAudio() }
            }
        }
    }
    /// For the others to see; nobody sees it at a game.
    func gesture(_ gesture: Gesture) { playAction { $0.gesture(gesture: gesture) } }
    func reportInWorld(_ userId: String, _ why: ReportWhy) { playAction { $0.reportInWorld(userId: userId, why: why) } }
    /// The next choice of one part of the look; the account keeps it.
    func changeLook(_ part: LookPart) { playAction { $0.changeLook(part: part) } }
    /// The server decides whether this person may.
    func removeFromWorld(_ userId: String) { playAction { $0.removeFromWorld(userId: userId) } }
    func goToGame(_ game: String, watch: Bool) { playAction { $0.goToGame(game: game, watch: watch) } }
    func joinMatch() { playAction { $0.joinMatch() } }
    func startRound() { playAction { $0.startRound() } }

    /// A community course or the built-in one (nil).
    func startRoundOn(_ courseId: String?) { playAction { $0.startRoundOn(courseId: courseId) } }
    func leaveGame() { playAction { $0.leaveGame() } }
    func press(_ press: GamePress) { playAction { $0.press(press: press) } }
    func followNext() { playAction { $0.followNext() } }

    /// What is held: a stick (right +x, down +z, up to 1 long), jump and action. Changes nothing a screen shows.
    func hold(x: Double, z: Double, jump: Bool = false, action: Bool = false) {
        bridge?.hold(x: x, z: z, jump: jump, action: action)
    }

    /// The picture of the world or the match now, drawn by the core for this many points.
    func picture(width: Int, height: Int, calm: Bool) -> Frame? {
        bridge?.picture(width: UInt32(max(1, width)), height: UInt32(max(1, height)), calm: calm)
    }

    private func playAction(_ action: (Bridge) -> Void) {
        guard let bridge else { return }
        action(bridge)
        play = bridge.play()
    }

    /// In front of a person or not: behind other apps the core keeps no live connection.
    func awake(_ awake: Bool) { bridge?.awake(awake: awake) }

    /// Here and on every other device of the account; where the server did not answer, this phone stays signed in
    /// and says so.
    @discardableResult
    func signOutEverywhere() async -> Bool {
        guard let bridge else { return false }
        devices.busy = true
        devices.problem = nil
        devices.done = nil
        do {
            try await bridge.signOutEverywhere()
            signedOut(nil)
            return true
        } catch {
            let problem = Problem(error)
            devices.busy = false
            devices.problem = problem
            if problem == .signedOut { signedOut(problem) }
            return false
        }
    }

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
