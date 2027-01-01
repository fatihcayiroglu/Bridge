import CoreGraphics
import SwiftUI

/// The size the core draws the picture in; the screen scales it up. Thirty times a second on the main actor.
private let drawnWidth = 400
private let drawnHeight = 225

extension Frame {
    /// The core's RGBA rows as an image.
    var image: CGImage? {
        guard let provider = CGDataProvider(data: rgba as CFData) else { return nil }
        return CGImage(
            width: Int(width), height: Int(height), bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: Int(width) * 4,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue),
            provider: provider, decode: nil, shouldInterpolate: true, intent: .defaultIntent
        )
    }
}

extension PlayNotice {
    var text: String {
        switch self {
        case .notOpen: return String(localized: "world_closed")
        case .forbidden: return String(localized: "world_err_forbidden")
        case .full: return String(localized: "world_err_full")
        case .removed: return String(localized: "world_err_removed")
        case .replaced: return String(localized: "world_err_replaced")
        case .lost: return String(localized: "world_err_lost")
        case .failed: return String(localized: "world_err_failed")
        case .gameFull: return String(localized: "world_err_game_full")
        case .gameFailed: return String(localized: "world_err_game")
        case .nobodyPlays: return String(localized: "world_nobody_plays")
        case .watchEnded: return String(localized: "world_watch_ended")
        case .tooFar: return String(localized: "world_too_far")
        case .reported: return String(localized: "world_reported")
        case .reportFailed: return String(localized: "world_err_report")
        }
    }
}

extension GameInfo {
    var players: String {
        minPlayers == maxPlayers
            ? String(format: String(localized: "games_players_exactly"), String(minPlayers))
            : String(format: String(localized: "games_players"), String(minPlayers), String(maxPlayers))
    }
}

/// The 3D world of a voice channel and its ten games (D47-01-09). The shared core (rust/bridge-mobile/src/play.rs)
/// walks, plays, reads the server and draws the picture; this shows it and turns presses into what is held.
struct WorldView: View {
    let serverId: String
    let channelId: String
    let name: String
    @EnvironmentObject private var session: Session
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if let problem = session.problem { Text(problem.text).foregroundStyle(.red) }
                if let notice = session.play?.notice { Text(notice.text).foregroundStyle(.red) }
                content
            }
            .padding()
        }
        .navigationTitle("🔊 " + name)
        .task(id: channelId) {
            session.playLanguage(Locale.preferredLanguages.first ?? "en")
            await session.enterWorld(serverId: serverId, channelId: channelId)
        }
        .onChange(of: session.play?.notice) { _, notice in
            if let notice { AccessibilityNotification.Announcement(notice.text).post() }
        }
        .onDisappear {
            session.hold(x: 0, z: 0)
            session.leaveWorld()
        }
    }

    @ViewBuilder private var content: some View {
        let view = session.play
        switch view?.stage {
        case .none, .some(.out):
            Button(String(localized: "world_enter")) {
                Task { await session.enterWorld(serverId: serverId, channelId: channelId) }
            }
            .buttonStyle(.borderedProminent)
        case .some(.entering):
            HStack(spacing: 12) {
                ProgressView()
                Text(String(localized: "world_entering"))
            }
        case .some(.world):
            WorldPicture()
            Text(String(format: String(localized: "world_people"), String(view?.people ?? 0)))
            if let heading = view?.heading {
                Text(String(format: String(localized: "world_play"), heading.title))
            }
            Pad()
            if let view {
                Gestures(sitting: view.gesture == .sit)
                LookEditor(look: view.look)
                Others(people: view.others, canRemove: view.canRemove)
            }
            GameList()
            ResultsPanel(serverId: serverId)
            Button(String(localized: "world_leave")) {
                session.leaveWorld()
                dismiss()
            }
            .buttonStyle(.bordered)
        case .some(.game):
            if let match = view?.playing {
                WorldPicture()
                MatchPanel(match: match, serverId: serverId)
            }
        }
    }
}

/// What the avatar does for the others to see, as on the desktop; sitting down is stood up from.
private struct Gestures: View {
    @EnvironmentObject private var session: Session
    let sitting: Bool

    var body: some View {
        HStack {
            Button(String(localized: "world_wave")) { session.gesture(.wave) }
            Button(String(localized: "world_cheer")) { session.gesture(.cheer) }
            Button(String(localized: "world_dance")) { session.gesture(.dance) }
            if sitting {
                Button(String(localized: "world_stand")) { session.gesture(.none) }
            } else {
                Button(String(localized: "world_sit")) { session.gesture(.sit) }
            }
        }
        .buttonStyle(.bordered)
    }
}

/// The results of the community and this person's own, and the tournaments one may join or leave.
private struct ResultsPanel: View {
    @EnvironmentObject private var session: Session
    let serverId: String
    @State private var shown = false
    @State private var results: ResultsView?
    @State private var cups: [TournamentRow]?
    @State private var leaving: TournamentRow?

    var body: some View {
        Button(String(localized: "games_results")) {
            shown.toggle()
            if shown {
                Task {
                    results = await session.gameResults(serverId)
                    cups = await session.tournaments(serverId)
                }
            }
        }
        .buttonStyle(.bordered)
        if shown {
            if let results {
                Text(String(localized: "games_ranking")).font(.headline).accessibilityAddTraits(.isHeader)
                if results.standings.isEmpty { Text(String(localized: "games_nobody_played")) }
                ForEach(Array(results.standings.enumerated()), id: \.offset) { i, row in
                    Text(String(format: String(localized: "games_rank"), String(i + 1), row.name, String(row.won), String(row.played)))
                        .foregroundStyle(row.you ? Color.accentColor : Color.primary)
                }
                if !results.mine.isEmpty {
                    Text(String(localized: "games_own")).font(.headline).accessibilityAddTraits(.isHeader)
                    ForEach(results.mine, id: \.title) { g in
                        Text(String(format: String(localized: "games_record"), g.title, String(g.won), String(g.played)))
                    }
                }
            }
            if let shown = cups {
                Text(String(localized: "cups_title")).font(.headline).accessibilityAddTraits(.isHeader)
                if shown.isEmpty { Text(String(localized: "cup_none")) }
                ForEach(shown, id: \.id) { cup in
                    HStack {
                        Text("\(cup.name) · \(cup.game) · \(state(cup))")
                        Spacer()
                        if cup.youInIt, cup.round != .ended {
                            Button(String(localized: "leave")) { leaving = cup }
                        } else if cup.round == .open, cup.taken < cup.places {
                            Button(String(localized: "join")) {
                                Task { if let rows = await session.joinTournament(serverId, cup.id) { cups = rows } }
                            }
                        }
                    }
                }
            }
        }
        EmptyView()
            .confirmationDialog(String(localized: "cup_leave_ask"), isPresented: Binding(get: { leaving != nil }, set: { if !$0 { leaving = nil } }),
                                titleVisibility: .visible, presenting: leaving) { cup in
                Button(String(localized: "leave"), role: .destructive) {
                    Task { if let rows = await session.leaveTournament(serverId, cup.id) { cups = rows } }
                }
                Button(String(localized: "cancel"), role: .cancel) {}
            } message: { cup in
                Text(cup.name)
            }
    }

    private func state(_ cup: TournamentRow) -> String {
        if let winner = cup.winner { return String(format: String(localized: "cup_winner"), winner) }
        if cup.round == .open { return String(format: String(localized: "cup_open"), String(cup.taken), String(cup.places)) }
        return String(localized: "cup_running")
    }
}

/// The avatar's look, one part at a time to its next choice, as on the desktop.
private struct LookEditor: View {
    @EnvironmentObject private var session: Session
    let look: [LookChoice]
    @State private var editing = false

    var body: some View {
        Button(String(localized: editing ? "world_look_done" : "world_look")) { editing.toggle() }
            .buttonStyle(.bordered)
        if editing {
            ForEach(look, id: \.part) { choice in
                Button(String(format: String(localized: key(choice.part)), String(choice.chosen), String(choice.of))) {
                    session.changeLook(choice.part)
                }
            }
        }
    }

    private func key(_ part: LookPart) -> String.LocalizationValue {
        switch part {
        case .skin: return "world_part_skin"
        case .hair: return "world_part_hair"
        case .hairColor: return "world_part_hair_color"
        case .top: return "world_part_top"
        case .bottom: return "world_part_bottom"
        case .hat: return "world_part_hat"
        }
    }
}

/// The others here: each can be reported to the moderators, and taken out for a while by whoever may.
private struct Others: View {
    @EnvironmentObject private var session: Session
    let people: [WorldPerson]
    let canRemove: Bool
    @State private var chosen: WorldPerson?

    var body: some View {
        ForEach(people, id: \.userId) { one in
            Button(one.name) { chosen = one }
        }
        .confirmationDialog(chosen?.name ?? "", isPresented: Binding(get: { chosen != nil }, set: { if !$0 { chosen = nil } }),
                            titleVisibility: .visible, presenting: chosen) { one in
            Button(String(localized: "world_report_harassment")) { session.reportInWorld(one.userId, .harassment) }
            Button(String(localized: "world_report_name")) { session.reportInWorld(one.userId, .name) }
            Button(String(localized: "world_report_disruption")) { session.reportInWorld(one.userId, .disruption) }
            Button(String(localized: "world_report_other")) { session.reportInWorld(one.userId, .other) }
            if canRemove {
                Button(String(format: String(localized: "world_remove"), one.name), role: .destructive) {
                    session.removeFromWorld(one.userId)
                }
            }
            Button(String(localized: "cancel"), role: .cancel) {}
        }
    }
}

/// The picture the core draws, the names over the people, and the game's own lines under it.
private struct WorldPicture: View {
    @EnvironmentObject private var session: Session
    @Environment(\.accessibilityReduceMotion) private var calm

    var body: some View {
        TimelineView(.animation(minimumInterval: 1.0 / 30.0, paused: false)) { _ in
            let frame = session.picture(width: drawnWidth, height: drawnHeight, calm: calm)
            VStack(alignment: .leading, spacing: 8) {
                GeometryReader { geo in
                    if let frame, let image = frame.image {
                        ZStack(alignment: .topLeading) {
                            // A picture of moving shapes says nothing to VoiceOver; the lines and names below do.
                            Image(decorative: image, scale: 1)
                                .resizable()
                                .frame(width: geo.size.width, height: geo.size.height)
                            ForEach(Array(frame.labels.enumerated()), id: \.offset) { _, label in
                                Text(label.text)
                                    .font(.caption2)
                                    .padding(.horizontal, 4)
                                    .background(.thinMaterial, in: RoundedRectangle(cornerRadius: 4))
                                    .position(x: CGFloat(label.x) * geo.size.width, y: CGFloat(label.y) * geo.size.height - 10)
                            }
                        }
                    }
                }
                .aspectRatio(16 / 9, contentMode: .fit)
                if let lines = frame?.lines, !lines.isEmpty {
                    Text(lines.joined(separator: "\n")).font(.body)
                }
            }
        }
    }
}

/// Four buttons that stay held while pressed: walking, and in the aimed games turning and power.
private struct Pad: View {
    var body: some View {
        VStack(spacing: 4) {
            Way(symbol: "arrow.up", text: "world_up", x: 0, z: -1)
            HStack(spacing: 56) {
                Way(symbol: "arrow.left", text: "world_left", x: -1, z: 0)
                Way(symbol: "arrow.right", text: "world_right", x: 1, z: 0)
            }
            Way(symbol: "arrow.down", text: "world_down", x: 0, z: 1)
        }
        .frame(maxWidth: .infinity)
    }
}

/// One way to go, held while pressed. VoiceOver's double tap takes a short step that way.
private struct Way: View {
    let symbol: String
    let text: String.LocalizationValue
    let x: Double
    let z: Double
    @EnvironmentObject private var session: Session
    @State private var held = false

    var body: some View {
        Image(systemName: symbol)
            .font(.title2)
            .frame(width: 56, height: 56)
            .background(held ? Color.accentColor.opacity(0.4) : Color.secondary.opacity(0.2), in: RoundedRectangle(cornerRadius: 12))
            .gesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { _ in
                        if !held {
                            held = true
                            session.hold(x: x, z: z)
                        }
                    }
                    .onEnded { _ in
                        held = false
                        session.hold(x: 0, z: 0)
                    }
            )
            .accessibilityElement()
            .accessibilityLabel(String(localized: text))
            .accessibilityAddTraits(.isButton)
            .accessibilityAction {
                session.hold(x: x, z: z)
                Task { @MainActor in
                    try? await Task.sleep(for: .milliseconds(300))
                    session.hold(x: 0, z: 0)
                }
            }
    }
}

private struct GameList: View {
    @EnvironmentObject private var session: Session

    var body: some View {
        Text(String(localized: "games_title")).font(.headline).accessibilityAddTraits(.isHeader)
        ForEach(session.games(), id: \.id) { game in
            VStack(alignment: .leading, spacing: 4) {
                Text(game.title)
                Text(game.players).font(.caption).foregroundStyle(.secondary)
                HStack {
                    Button(String(format: String(localized: "world_play"), game.title)) {
                        session.goToGame(game.id, watch: false)
                    }
                    .buttonStyle(.borderedProminent)
                    if game.watchable {
                        Button(String(localized: "world_watch")) { session.goToGame(game.id, watch: true) }
                            .buttonStyle(.bordered)
                    }
                }
            }
        }
    }
}

/// The game courses the community drew (D10-20-02): the host starts the round on one of them.
private struct CoursesPanel: View {
    let serverId: String
    let game: GameInfo
    /// Mini Golf lists each course with its holes and par; the other games by name, beside their own.
    private var named: Bool { game.id != "mini-golf" }
    @State private var loading = false
    @EnvironmentObject private var session: Session
    @State private var open = false
    @State private var courses: [CourseRow]?
    @State private var failed = false

    var body: some View {
        Button(failed ? String(localized: "game_courses_failed") : String(localized: "game_course_choose")) {
            guard !loading else { return }
            if open && !failed { open = false; return }
            open = true
            loading = true
            courses = nil
            Task {
                failed = false
                defer { loading = false }
                let read = await session.gameCourses(serverId, game: game.id)
                courses = read
                failed = read == nil
            }
        }
        .buttonStyle(.bordered)
        .disabled(loading)
        if open, let courses {
            VStack(alignment: .leading, spacing: 4) {
                Button(named ? game.title : String(localized: "game_course_plain")) { open = false; session.startRoundOn(nil) }
                ForEach(courses, id: \.id) { course in
                    Button(named ? course.name : String(format: String(localized: "game_course_row"), course.name, String(course.holes), String(course.pars))) {
                        open = false
                        session.startRoundOn(course.id)
                    }
                }
            }
        }
    }
}

private struct MatchPanel: View {
    let match: MatchView
    let serverId: String
    @EnvironmentObject private var session: Session

    var body: some View {
        let game = match.game
        Text(game.title).font(.headline).accessibilityAddTraits(.isHeader)
        if match.phase == .finished { Text(String(localized: "game_over")) }
        Text(String(format: String(localized: "game_seats"), String(match.players.count), String(game.maxPlayers), String(game.minPlayers)))
        if let host = match.players.first(where: { $0.host }) {
            Text(String(format: String(localized: "game_host"), host.name))
        }
        let winners = match.players.filter(\.won).map(\.name).joined(separator: ", ")
        if !winners.isEmpty { Text(String(format: String(localized: "game_winner"), winners)) }
        if match.watching {
            Text(String(localized: "world_watching"))
            if let follows = match.follows { Text(String(format: String(localized: "world_follows"), follows)) }
        }
        if match.watchers > 0 { Text(String(format: String(localized: "world_watchers"), String(match.watchers))) }
        if let course = match.course { Text(String(format: String(localized: "game_course"), course)) }
        if match.canChooseCourse { CoursesPanel(serverId: serverId, game: game).id([serverId, game.id]) }
        VStack(alignment: .leading, spacing: 8) {
            if match.canStart {
                Button(match.phase == .finished ? String(localized: "game_again") : String(localized: "game_start")) { session.startRound() }
                    .buttonStyle(.borderedProminent)
            }
            if match.canJoin {
                Button(String(localized: "game_join")) { session.joinMatch() }.buttonStyle(.borderedProminent)
            }
            if match.canFollow {
                Button(String(localized: "world_follow_next")) { session.followNext() }.buttonStyle(.bordered)
            }
            Button(match.watching ? String(localized: "world_watch_stop") : String(localized: "game_leave")) { session.leaveGame() }
                .buttonStyle(.bordered)
        }
        if !match.watching && match.phase == .playing { Controls(match: match) }
    }
}

/// The buttons of the game being played: a stick and two buttons, aim and power, or one button.
private struct Controls: View {
    let match: MatchView
    @EnvironmentObject private var session: Session

    var body: some View {
        switch match.game.control {
        case .stick:
            Pad()
            HStack {
                Button(String(localized: "game_main")) { session.press(.main) }.buttonStyle(.borderedProminent)
                Button(String(localized: "game_action")) { session.press(.action) }.buttonStyle(.bordered)
            }
            if match.atKeypad {
                Text(String(format: String(localized: "game_code"), match.digits))
                ForEach([0..<5, 5..<10], id: \.lowerBound) { digits in
                    HStack(spacing: 4) {
                        ForEach(Array(digits), id: \.self) { d in
                            Button(String(d)) { session.press(.digit(digit: UInt8(d))) }
                                .buttonStyle(.bordered)
                                .frame(minWidth: 44)
                        }
                    }
                }
            }
        case .aim:
            Pad()
            HStack {
                Button(String(localized: "game_shoot")) { session.press(.main) }
                    .buttonStyle(.borderedProminent)
                    .disabled(!match.canShoot)
                if match.canPlace {
                    Button(String(localized: "game_place")) { session.press(.place) }.buttonStyle(.bordered)
                }
            }
        case .drop:
            Button(String(localized: "game_drop")) { session.press(.main) }
                .buttonStyle(.borderedProminent)
                .disabled(!match.canDrop)
        }
    }
}
