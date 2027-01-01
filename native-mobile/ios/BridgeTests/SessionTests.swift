import XCTest
import UIKit
@testable import Bridge

private final class MemoryVault: Vault, @unchecked Sendable {
    private let lock = NSLock()
    private var kept: [String: String] = [:]
    var all: [String: String] { lock.withLock { kept } }
    func read(name: String) throws -> String? { lock.withLock { kept[name] } }
    func write(name: String, secret: String) throws { lock.withLock { kept[name] = secret } }
    func erase(name: String) throws { _ = lock.withLock { kept.removeValue(forKey: name) } }
}

@MainActor
final class SessionTests: XCTestCase {
    /// Whether this simulator reaches the server at all, and how fast: told with a failed sign-in, so a slow or
    /// cut connection is not taken for a fault of the app. A plain socket, as the core's own requests are.
    private func reach(_ url: String) -> String {
        guard let parts = URLComponents(string: url), let host = parts.host, let port = parts.port else { return "no address" }
        let began = Date()
        let since = { "\(Int(Date().timeIntervalSince(began) * 1000)) ms" }
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return "no socket" }
        defer { close(fd) }
        var wait = timeval(tv_sec: 10, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &wait, socklen_t(MemoryLayout<timeval>.size))
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &wait, socklen_t(MemoryLayout<timeval>.size))
        var to = sockaddr_in()
        to.sin_family = sa_family_t(AF_INET)
        to.sin_port = in_port_t(UInt16(port).bigEndian)
        guard inet_pton(AF_INET, host, &to.sin_addr) == 1 else { return "not an IPv4 address: \(host)" }
        let joined = withUnsafePointer(to: &to) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
        }
        guard joined == 0 else { return "connect failed after \(since()): errno \(errno)" }
        let ask = Array("GET /api/health HTTP/1.0\r\nHost: \(host)\r\n\r\n".utf8)
        guard send(fd, ask, ask.count, 0) == ask.count else { return "send failed after \(since()): errno \(errno)" }
        var answer = [UInt8](repeating: 0, count: 64)
        let read = recv(fd, &answer, answer.count, 0)
        guard read > 0 else { return "no answer after \(since()): errno \(errno)" }
        let first = String(decoding: answer[..<read], as: UTF8.self).split(separator: "\r\n").first ?? ""
        return "\(first) in \(since())"
    }

    private func defaults() -> UserDefaults {
        let name = "bridge.tests.\(UUID().uuidString)"
        let d = UserDefaults(suiteName: name)!
        d.removePersistentDomain(forName: name)
        return d
    }

    func testTheTenGamesAndTheWorldComeFromTheSharedCore() throws {
        final class Quiet: Watcher, @unchecked Sendable { func changed(what: Changed) {} }
        let bridge = try Bridge(address: "https://bridge.example", vault: MemoryVault(), watcher: Quiet())
        let games = bridge.gameCatalog()
        XCTAssertEqual(games.count, 10)
        XCTAssertEqual(games.first?.id, "mini-golf")
        XCTAssertEqual(games.first?.control, .aim)
        XCTAssertEqual(games.first { $0.id == "tower-chaos" }?.control, .drop)
        XCTAssertFalse(games.contains { $0.id == "hide-and-seek" && $0.watchable })
        XCTAssertEqual(bridge.play().stage, .out)
        XCTAssertNil(bridge.picture(width: 640, height: 360, calm: false), "nothing is drawn outside the world")
        bridge.goToGame(game: "tower-chaos", watch: false)
        XCTAssertEqual(bridge.play().stage, .out, "nobody walks outside the world")
        for notice in [PlayNotice.notOpen, .forbidden, .full, .removed, .replaced, .lost, .failed, .gameFull, .gameFailed, .nobodyPlays, .watchEnded, .tooFar] {
            XCTAssertFalse(notice.text.isEmpty)
            XCTAssertFalse(notice.text.hasPrefix("world_"), "a key, not words: \(notice.text)")
        }
    }

    func testAddresses() throws {
        XCTAssertEqual(try serverAddress(typed: "bridge.example"), "https://bridge.example")
        XCTAssertThrowsError(try serverAddress(typed: "http://bridge.example"))
        XCTAssertEqual(try serverAddress(typed: "http://localhost:3000"), "http://localhost:3000")
    }

    func testProblemsNeverCarryTheServersWords() {
        XCTAssertEqual(Problem(Trouble.Wait(seconds: 30)), .wait(seconds: 30))
        XCTAssertEqual(Problem(Trouble.Refused(code: String(repeating: "X", count: 500))), .refused(code: String(repeating: "X", count: 64)))
        XCTAssertEqual(Problem(NSError(domain: "stack and secrets", code: 1)), .unexpected)
        XCTAssertEqual(Problem.address("http://bridge.example", Trouble.BadAddress), .addressPlain)
        XCTAssertEqual(Problem(Trouble.SecondFactor), .secondFactor)
        XCTAssertEqual(Problem.refused(code: "PAIRING_TAKEN").pairText, String(localized: "pair_taken"))
    }

    func testACodeForAnotherDeviceNeedsAServerFirst() async {
        let session = Session(vault: MemoryVault(), defaults: defaults())
        session.pairWithAnother(typed: "http://bridge.example")
        XCTAssertEqual(session.screen, .signIn(address: "http://bridge.example", problem: .addressPlain, busy: false))
        // Signed in nowhere: nothing to let in with.
        await session.pairLook("BCDF-GHJK")
        XCTAssertEqual(session.letIn, LetIn())
    }

    func testRefusalsOfLettingInHaveWordsOfTheirOwn() async {
        let own: [Problem] = [.gone, .offline, .refused(code: "PAIRING_TAKEN"), .refused(code: "PAIRING_SIGN_IN_AGAIN")]
        let texts = own.map(\.pairText)
        XCTAssertEqual(Set(texts).count, own.count, "each refusal says something different")
        for (p, t) in zip(own, texts) {
            XCTAssertFalse(t.isEmpty)
            XCTAssertFalse(t.hasPrefix("pair_"), "a key, not words: \(t)")
            XCTAssertNotEqual(t, p.text, "\(p) has the words of letting in, not the general ones")
        }
        // Anything else the server refuses with is said as everywhere else in the app.
        XCTAssertEqual(Problem.refused(code: "SOMETHING_ELSE").pairText, Problem.refused(code: "SOMETHING_ELSE").text)
        XCTAssertEqual(Problem.wrongPassword.pairText, Problem.wrongPassword.text)
        // Without a device that was looked at, neither allowing nor refusing does anything.
        let session = Session(vault: MemoryVault(), defaults: defaults())
        await session.pairAllow(password: "pw", second: nil)
        await session.pairRefuse()
        XCTAssertEqual(session.letIn, LetIn())
        session.stopPairing()
        XCTAssertEqual(session.screen, .signIn(address: "", problem: nil, busy: false))
    }

    func testTheSoundsComeFromTheCoreAndHaveWords() {
        for cue in [Cue.message, .connectLost, .connectBack] {
            let pcm = cueSound(cue: cue)
            XCTAssertFalse(pcm.isEmpty)
            XCTAssertLessThanOrEqual(pcm.count, 24_000, "at most half a second")
            XCTAssertLessThan(pcm.map { abs(Int($0)) }.max() ?? 0, 32_767)
            XCTAssertFalse(Cues.words(cue, from: "Ada").hasPrefix("cue_"))
        }
        XCTAssertTrue(Cues.words(.message, from: "Ada").contains("Ada"))
        XCTAssertEqual(Cues.words(.message, from: " "), String(format: String(localized: "cue_message"), String(localized: "cue_somebody")))
    }

    func testAClientIsCalledAsOnTheDesktop() {
        XCTAssertEqual(PairAsk(code: "X", app: "Chrome", system: "Android", otherNetwork: false).client, "Chrome · Android")
        XCTAssertEqual(PairAsk(code: "X", app: "unknown", system: "", otherNetwork: false).client, String(localized: "session_unknown"))
    }

    func testEveryProblemHasWords() {
        let all: [Problem] = [.badAddress, .addressPlain, .offline, .wrongPassword, .wrongCode, .codeExpired, .unverified,
                              .wait(seconds: 5), .signedOut, .vaultClosed, .notAllowed, .gone, .tooLong, .sealed, .secondFactor,
                              .refused(code: "X"), .unexpected, .missing]
        for p in all {
            XCTAssertFalse(p.text.isEmpty)
            XCTAssertFalse(p.text.contains("_"), "a key, not words: \(p.text)")
        }
    }

    func testConversationsHaveNamesOfTheirOwn() {
        XCTAssertEqual(Place.channel(serverId: "s", channelId: "1").key, "c:1")
        XCTAssertEqual(Place.direct(dmId: "2", userId: "u").key, "d:2")
        XCTAssertEqual(Place.group(groupId: "3").key, "g:3")
    }

    func testAnInviteIsReadFromItsCodeOrItsPastedLink() async {
        XCTAssertEqual(inviteCode(typed: " https://bridge.example/invite/a1b2_-?x=1 "), "a1b2_-")
        XCTAssertEqual(inviteCode(typed: "a1b2_-"), "a1b2_-")
        XCTAssertNil(inviteCode(typed: "a b"))
        let session = Session(vault: MemoryVault(), defaults: defaults())
        let joined = await session.joinByInvite("a1b2")
        XCTAssertNil(joined, "signed in nowhere: no server is joined")
    }

    func testTheLockIsOffUntilItIsTurnedOnAndCoversNothingThen() async {
        let kept = defaults()
        let lock = AppLock(defaults: kept)
        XCTAssertFalse(lock.on)
        XCTAssertFalse(lock.locked)
        lock.leave()
        XCTAssertFalse(lock.locked, "off: going behind other apps covers nothing")
        await lock.choose(false)
        XCTAssertFalse(kept.bool(forKey: "bridge.lock"))
        kept.set(true, forKey: "bridge.lock")
        XCTAssertTrue(AppLock(defaults: kept).locked, "on: a new start is covered")
    }

    func testALinkThatOpensTheAppNamesAPlaceAndNeverASignIn() async {
        let session = Session(vault: MemoryVault(), defaults: defaults())
        session.openLink("bridge://auth/callback?token=abc")
        XCTAssertNil(session.opened, "a sign-in is never read from a link")
        session.openLink("com.bridge.app://invite/a1b2")
        XCTAssertEqual(session.opened, .invite(code: "a1b2"))
        session.followed()
        XCTAssertNil(session.opened)
        let led = await session.placeOfLink(.direct(userId: "u1"))
        XCTAssertNil(led, "signed in nowhere: it leads nowhere")
    }

    func testPinsAndASearchNeedASignInFirst() async {
        let session = Session(vault: MemoryVault(), defaults: defaults())
        let pinned = await session.pinned(serverId: "s", channelId: "c")
        XCTAssertNil(pinned)
        let pinning = await session.pin(serverId: "s", channelId: "c", id: "m", pinned: true)
        XCTAssertFalse(pinning)
        let found = await session.search(serverId: "s", words: "words")
        XCTAssertNil(found)
        let saved = await session.save(.channel(serverId: "s", channelId: "c"), "m")
        XCTAssertNil(saved)
        let list = await session.saved()
        XCTAssertNil(list)
        let unsaved = await session.unsave("x")
        XCTAssertFalse(unsaved)
        let notices = await session.serverNotices("s")
        XCTAssertNil(notices)
        let silenced = await session.setServerNotices("s", .silent)
        XCTAssertFalse(silenced)
        let profile = await session.profile()
        XCTAssertNil(profile)
        let invite = await session.makeInvite("s")
        XCTAssertNil(invite)
        let results = await session.gameResults("s")
        XCTAssertNil(results)
        let cups = await session.tournaments("s")
        XCTAssertNil(cups)
        let left = await session.leaveServer("s")
        XCTAssertFalse(left)
        let picture = Picture(name: "a.jpg", kind: "image/jpeg", bytes: Data([1]))
        let pictures = await session.sendPictures(.channel(serverId: "s", channelId: "c"), [picture], words: "")
        XCTAssertFalse(pictures)
        let hidden = await session.setHidden(true)
        XCTAssertNil(hidden)
    }

    func testSigningOutEverywhereNeedsASignInFirst() async {
        let session = Session(vault: MemoryVault(), defaults: defaults())
        let ended = await session.signOutEverywhere()
        XCTAssertFalse(ended, "signed in nowhere: nothing ends")
    }

    func testAnAccountIsMadeAndAPasswordSetAnewOnTheServersOwnPage() {
        let session = Session(vault: MemoryVault(), defaults: defaults())
        XCTAssertEqual(session.accountPageOf(typed: "Bridge.Example", page: .register)?.absoluteString,
                       "https://bridge.example/?auth=register")
        XCTAssertEqual(session.accountPageOf(typed: "http://localhost:3000", page: .forgot)?.absoluteString,
                       "http://localhost:3000/?auth=forgot")
        XCTAssertNil(session.accountPageOf(typed: "http://bridge.example", page: .register))
        XCTAssertEqual(session.screen, .signIn(address: "http://bridge.example", problem: .addressPlain, busy: false))
    }

    func testATappedNoticeOpensWhereItsIdsLeadAndNowhereElse() {
        let session = Session(vault: MemoryVault(), defaults: defaults())
        session.openNotice(["type": "gdm", "groupId": "g1"])
        XCTAssertEqual(session.opened, .group(groupId: "g1"))
        session.followed()
        session.openNotice(["type": "mention", "serverId": "s1", "channelId": "c1"])
        XCTAssertEqual(session.opened, .channel(serverId: "s1", channelId: "c1"))
        session.followed()
        session.openNotice(["type": "saved:reminder", "url": "/app?saved=1"])
        XCTAssertNil(session.opened, "a reminder of a saved message has no place")
        session.openNotice(["type": "dm", "fromUserId": "../x"])
        XCTAssertNil(session.opened, "what is not an id is not followed")
        let info: [AnyHashable: Any] = ["type": "dm", "fromUserId": "u1", "aps": ["badge": 1], 7: "seven"]
        XCTAssertEqual(PushedNotices.ids(info), ["type": "dm", "fromUserId": "u1"])
    }

    func testWithoutAKeptServerTheFirstScreenAsksForOne() async {
        let session = Session(vault: MemoryVault(), defaults: defaults())
        await session.start()
        XCTAssertEqual(session.screen, .signIn(address: "", problem: nil, busy: false))
        await session.signIn(typed: "http://bridge.example", name: "me", password: "pw")
        XCTAssertEqual(session.screen, .signIn(address: "http://bridge.example", problem: .addressPlain, busy: false))
        await session.signIn(typed: "bridge.example", name: " ", password: "pw")
        XCTAssertEqual(session.screen, .signIn(address: "bridge.example", problem: .missing, busy: false))
    }

    func testTheKeychainKeepsOnlyOnThisDevice() throws {
        let vault = KeychainVault(service: "com.bridge.app.next.tests.\(UUID().uuidString)")
        XCTAssertNil(try vault.read(name: "a"))
        try vault.write(name: "a", secret: "one")
        try vault.write(name: "a", secret: "two")
        XCTAssertEqual(try vault.read(name: "a"), "two")
        try vault.erase(name: "a")
        XCTAssertNil(try vault.read(name: "a"))
        try vault.erase(name: "a")
    }

    func testTheSessionsOfTheAccountAreReadOnlyWhenSignedIn() async {
        let session = Session(vault: MemoryVault(), defaults: defaults())
        let read = await session.loadDevices()
        XCTAssertFalse(read)
        await session.endOtherDevices(unmarkedOnly: true)
        XCTAssertEqual(session.devices, Devices())
        session.beginMark("other")
        XCTAssertEqual(session.devices.marking, "other")
        // Nothing is sent without a sign-in, and the step stays open for the password.
        await session.markDevice(name: "Laptop", password: "pw", second: nil)
        XCTAssertEqual(session.devices.marking, "other")
        session.cancelMark()
        XCTAssertEqual(session.devices, Devices())
        XCTAssertEqual(Problem.refused(code: "DEVICE_NAME").devicesText, String(localized: "device_name_bad"))
        XCTAssertEqual(Problem.offline.devicesText, Problem.offline.text)
    }

    func testEncryptedConversationsNeedASignInAndSaySoWithoutOne() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("sealed-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let place = Place.direct(dmId: "dm", userId: "u")
        for session in [Session(vault: MemoryVault(), defaults: defaults()), Session(vault: MemoryVault(), defaults: defaults(), sealedDir: folder.path)] {
            let code = await session.sealedCode()
            XCTAssertNil(code)
            let safety = await session.safetyCode(place)
            XCTAssertNil(safety)
            let admit = await session.sealedAdmit("123")
            XCTAssertEqual(admit, .store)
            let begin = await session.sealedBegin(place)
            XCTAssertEqual(begin, .store)
            let decide = await session.sealedDecide(place, code: "1", verified: true)
            XCTAssertEqual(decide, .store)
        }
        // Nothing is written before a sign-in: not a key, not a file.
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: folder.path), [])
        try FileManager.default.removeItem(at: folder)
    }

    func testEveryStepOfEncryptionThatWentWrongHasWords() {
        let all: [SealedTrouble] = [.store, .notReached, .nobodyReady, .codeChanged, .noSuchDevice, .nothingToShare, .notDone]
        for t in all {
            XCTAssertFalse(t.text.isEmpty)
            XCTAssertFalse(t.text.contains("_"), "a key, not words: \(t.text)")
        }
        XCTAssertFalse(String(localized: "message_deleted").contains("_"))
        XCTAssertFalse(String(localized: "sealed_unreadable").contains("_"))
    }

    func testEveryWordOfTheStageAndTheSoundboardIsWords() {
        let refusals: [StageRefusal] = [.unavailable, .roleRefused, .refused]
        let said: [StageSaid] = [.youSpeak, .youListen]
        for text in refusals.map(\.text) + said.map(\.text) {
            XCTAssertFalse(text.isEmpty)
            XCTAssertFalse(text.contains("_"), "a key, not words: \(text)")
        }
        for key in ["stage_channel", "stage_hand_up", "stage_promote", "soundboard", "sound_players", "sounds_none"] {
            XCTAssertFalse(String(localized: String.LocalizationValue(key)).contains("_"), key)
        }
        let played = String(format: String(localized: "sound_played_by"), "Ada", "Pop")
        XCTAssertTrue(played.contains("Ada") && played.contains("Pop"), played)
    }

    /// Waits, up to two minutes, until the server answers within two seconds. While the simulator starts, the runner's
    /// computer can be so busy that a sign-in waits longer than the core does and reads as offline (main, run of
    /// d9c5db6d), which is no answer of the server's to what is tested here.
    private func settled(_ url: String) async {
        for _ in 0..<40 {
            let began = Date()
            let seen = reach(url)
            if seen.contains(" 200 "), Date().timeIntervalSince(began) < 2 { return }
            try? await Task.sleep(for: .seconds(3))
        }
    }

    func testAgainstARealServer() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let url = env["BRIDGE_DEV_URL"], !url.isEmpty,
              let user = env["BRIDGE_DEV_USER"], !user.isEmpty,
              let password = env["BRIDGE_DEV_PASSWORD"], !password.isEmpty else {
            throw XCTSkip("no server given")
        }
        let vault = MemoryVault()
        let d = defaults()
        let first = Session(vault: vault, defaults: d)
        await first.start()
        await settled(url)
        await first.signIn(typed: url, name: user, password: "not the password")
        XCTAssertEqual(first.screen, .signIn(address: url, problem: .wrongPassword, busy: false))
        XCTAssertTrue(vault.all.isEmpty)
        await first.signIn(typed: url, name: user, password: password)
        guard case .inside(let me) = first.screen else {
            let seen = reach(url)
            return XCTFail("not signed in: \(first.screen); from this simulator now: \(seen)")
        }
        XCTAssertEqual(me.username, user)
        XCTAssertEqual(vault.all.count, 1, "the sign-in is in the vault")
        // Where this account is signed in: this phone first.
        let devices = await first.loadDevices()
        XCTAssertTrue(devices)
        XCTAssertEqual(first.devices.view?.known, true)
        XCTAssertEqual(first.devices.view?.sessions.first?.current, true)
        XCTAssertEqual(first.devices.view?.sessions.first?.app, "mobile")

        let server = try XCTUnwrap(first.servers.first, "the fixture made a server")
        await first.loadChannels(server.id)
        let channel = try XCTUnwrap(first.channels[server.id]?.flatMap(\.channels).first(where: \.writes))
        let place = Place.channel(serverId: server.id, channelId: channel.id)
        await first.openTalk(place)
        let words = "Swift'ten merhaba \(UUID().uuidString)"
        let sent = await first.send(place, words, answers: nil)
        XCTAssertTrue(sent)
        for _ in 0..<200 {
            if first.talks[place.key]?.messages.contains(where: { $0.words == words && $0.mine && $0.delivery == .sent }) == true { break }
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        XCTAssertEqual(first.talks[place.key]?.messages.filter { $0.words == words }.count, 1, "sent once, shown once")
        // A picture taken on this phone goes to the channel and comes back as one that can be opened.
        let png = UIGraphicsImageRenderer(size: CGSize(width: 2, height: 2)).pngData { context in
            UIColor.systemTeal.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 2, height: 2))
        }
        let caption = "Resim \(UUID().uuidString)"
        let pictured = await first.sendPictures(place, [Picture(name: "IMG_0001.png", kind: "image/png", bytes: png)], words: caption)
        XCTAssertTrue(pictured)
        var attached: Attached?
        for _ in 0..<200 {
            attached = first.talks[place.key]?.messages.first(where: { $0.words == caption })?.attached
            if attached?.picture == true { break }
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        let picture = try XCTUnwrap(attached, "the picture came back")
        XCTAssertTrue(picture.picture)
        XCTAssertTrue(picture.url.hasPrefix("/uploads/"), picture.url)
        let opened = await first.openAttachment(picture)
        XCTAssertEqual(opened?.picture, true)
        XCTAssertFalse(opened?.bytes.isEmpty ?? true)
        await first.leaveTalk()

        // The profile's picture, from this phone's photos, shown at the server's place and taken away again.
        let withPicture = await first.setProfilePicture(Picture(name: "IMG_0002.png", kind: "image/png", bytes: png))
        let shown = try XCTUnwrap(withPicture?.picture, "the server keeps the profile's picture")
        XCTAssertTrue(shown.hasPrefix("/uploads/avatars/"), shown)
        let withoutPicture = await first.setProfilePicture(nil)
        XCTAssertNotNil(withoutPicture)
        XCTAssertNil(withoutPicture?.picture)

        // The world of the voice channel, walked into on this simulator, and the tower's portal walked to: the match
        // waits there with this phone as its host.
        let voice = try XCTUnwrap(first.channels[server.id]?.flatMap(\.channels).first(where: { $0.kind == "voice" }),
                                  "the fixture made a voice channel")
        await first.enterWorld(serverId: server.id, channelId: voice.id)
        for _ in 0..<300 {
            if first.play?.stage == .world { break }
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        XCTAssertEqual(first.play?.stage, .world, "in the world: \(String(describing: first.play?.notice))")
        let frame = try XCTUnwrap(first.picture(width: 320, height: 180, calm: true), "the world is drawn")
        XCTAssertEqual(frame.rgba.count, 320 * 180 * 4)
        first.goToGame("tower-chaos", watch: false)
        for _ in 0..<900 {
            if first.play?.stage == .game, first.play?.playing != nil { break }
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        XCTAssertEqual(first.play?.stage, .game, "walked to the tower's portal")
        XCTAssertEqual(first.play?.playing?.phase, .lobby)
        XCTAssertEqual(first.play?.playing?.players.first(where: \.you)?.host, true)
        first.leaveGame()
        first.leaveWorld()
        XCTAssertEqual(first.play?.stage, .out)
        let cookie = vault.all.values.first
        first.close()

        let again = Session(vault: vault, defaults: d)
        await again.start()
        guard case .inside = again.screen else { return XCTFail("not signed in again: \(again.screen)") }
        XCTAssertNotEqual(vault.all.values.first, cookie, "a refresh gives a new cookie")
        await again.signOut()
        XCTAssertTrue(vault.all.isEmpty)
    }

    func testReplayKitBroadcastSizingAndFramingValidation() {
        let portrait = BroadcastSizing.fit(width: 1179, height: 2556)
        XCTAssertEqual(portrait.height, 1280)
        XCTAssertEqual(portrait.width % 2, 0)
        XCTAssertEqual(portrait.height % 2, 0)
        XCTAssertLessThanOrEqual(portrait.width, 1280)

        let tiny = BroadcastSizing.fit(width: 3, height: 5)
        XCTAssertEqual(tiny.width, 16)
        XCTAssertEqual(tiny.height, 16)

        let handshake = BroadcastHandshake(width: 720, height: 1280)
        XCTAssertEqual(BroadcastHandshake.decode(handshake.encode()), handshake)
        XCTAssertNil(BroadcastHandshake.decode([0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 2, 0]))
        XCTAssertNil(BroadcastHandshake.decode(BroadcastHandshake(width: 4000, height: 2000).encode()))

        let payload = Data([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x1f])
        let frame = BroadcastFrame(whole: true, lastsMs: 33, data: payload)
        let header = frame.encodeHeader()
        XCTAssertNotNil(header)
        let decoded = BroadcastFrame.decodeHeader(header!)
        XCTAssertEqual(decoded?.whole, true)
        XCTAssertEqual(decoded?.lastsMs, 33)
        XCTAssertEqual(decoded?.length, payload.count)

        let empty = BroadcastFrame(whole: false, lastsMs: 33, data: Data())
        XCTAssertNil(empty.encodeHeader())
    }

    func testReplayKitBroadcastSocketRoundTripAndStop() throws {
        // iOS Simulator's NSTemporaryDirectory() exceeds the 104-byte sockaddr_un.sun_path limit.
        let path = "/tmp/br-\(UUID().uuidString.prefix(8)).sock"
        let server = try XCTUnwrap(BroadcastSocketServer.bind(path: path))
        defer { server.close() }

        let received = expectation(description: "handshake and frame received")
        let clientStopped = expectation(description: "client observed stop control")
        let sample = Data([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84])

        DispatchQueue.global(qos: .userInitiated).async {
            guard let fd = server.acceptConnection(),
                  let hsBytes = BroadcastSocketIO.readExact(fd, count: BroadcastHandshake.byteCount),
                  let hs = BroadcastHandshake.decode(hsBytes),
                  hs.width == 720, hs.height == 1280,
                  let hdrBytes = BroadcastSocketIO.readExact(fd, count: BroadcastFrame.headerByteCount),
                  let hdr = BroadcastFrame.decodeHeader(hdrBytes),
                  hdr.whole == true, hdr.length == sample.count,
                  let body = BroadcastSocketIO.readExact(fd, count: hdr.length),
                  Data(body) == sample else {
                return
            }
            server.sendControl(.requestKeyframe)
            received.fulfill()
            server.close()
        }

        let client = try XCTUnwrap(BroadcastSocketClient.connect(path: path))
        defer { client.close() }
        XCTAssertTrue(client.sendHandshake(width: 720, height: 1280))
        XCTAssertTrue(client.sendFrame(BroadcastFrame(whole: true, lastsMs: 33, data: sample)))

        DispatchQueue.global(qos: .userInitiated).async {
            let first = client.readControl()
            let second = client.readControl()
            if first == .requestKeyframe && (second == .stopBroadcast || second == nil) {
                clientStopped.fulfill()
            }
        }

        wait(for: [received, clientStopped], timeout: 5)
    }
}
