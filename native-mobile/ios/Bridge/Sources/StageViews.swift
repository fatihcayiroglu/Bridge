import SwiftUI

/// The longest topic the server keeps (`STAGE_TOPIC_MAX` of the core).
private let topicMost = 200

extension StageRefusal {
    var text: String {
        switch self {
        case .unavailable: return String(localized: "stage_unavailable")
        case .roleRefused: return String(localized: "stage_role_refused")
        case .refused: return String(localized: "stage_refused")
        }
    }
}

extension StageSaid {
    var text: String {
        switch self {
        case .youSpeak: return String(localized: "stage_you_speak")
        case .youListen: return String(localized: "stage_you_listen")
        }
    }
}

/// A stage channel (rust/bridge-mobile/src/stage.rs): a few speak, the others listen and may raise a hand; who manages it
/// chooses who speaks, its topic and whether it is live. The sound is the call's, and goes on when this screen is left.
struct StageScreen: View {
    let serverId: String
    let channelId: String
    let name: String
    @EnvironmentObject private var session: Session
    @State private var writing = false
    @State private var topic = ""

    private var here: StageView? { session.stage.flatMap { $0.channelId == channelId ? $0 : nil } }
    private var muted: Bool { session.call.map { $0.channelId == channelId && $0.muted } ?? false }

    var body: some View {
        List {
            if let problem = session.problem { Text(problem.text).foregroundStyle(.red) }
            if let end = session.callEnded { Text(end.text).foregroundStyle(.red) }
            if let said = session.stageSaid { Text(said.text) }
            if let stage = here {
                if !stage.entered {
                    if stage.busy {
                        HStack(spacing: 12) {
                            ProgressView()
                            Text(String(localized: "loading"))
                        }
                    } else {
                        if let refused = stage.refused { Text(refused.text).foregroundStyle(.red) }
                        Button(String(localized: "join")) { Task { await enter() } }
                    }
                } else {
                    entered(stage)
                }
            } else {
                Button(String(localized: "join")) { Task { await enter() } }
            }
        }
        .navigationTitle("🎙 " + name)
        .task(id: here != nil) {
            while here != nil, !Task.isCancelled {
                session.refreshCall()
                try? await Task.sleep(for: .milliseconds(400))
            }
        }
        .onChange(of: session.stageSaid) { _, said in
            if let said { AccessibilityNotification.Announcement(said.text).post() }
        }
        .task(id: session.stageSaid) {
            guard let said = session.stageSaid else { return }
            try? await Task.sleep(for: .seconds(8))
            if session.stageSaid == said { session.stageSaid = nil }
        }
        .onChange(of: session.callEnded) { _, end in
            if let end { AccessibilityNotification.Announcement(end.text).post() }
        }
        .alert(String(localized: "stage_topic_change"), isPresented: $writing) {
            TextField("", text: $topic)
                .onChange(of: topic) { _, now in if now.count > topicMost { topic = String(now.prefix(topicMost)) } }
            Button(String(localized: "save")) {
                let words = topic.trimmingCharacters(in: .whitespaces)
                Task { await session.stageAct(.topic(topic: words)) }
            }
            Button(String(localized: "cancel"), role: .cancel) {}
        }
    }

    private func enter() async {
        session.stageSaid = nil
        await session.enterStage(serverId: serverId, channelId: channelId)
    }

    @ViewBuilder
    private func entered(_ stage: StageView) -> some View {
        Section {
            if stage.live {
                Label(String(localized: "stage_live"), systemImage: "dot.radiowaves.left.and.right").foregroundStyle(.red)
            }
            if !stage.topic.isEmpty { Text(stage.topic).font(.headline) }
            if let refused = stage.refused { Text(refused.text).foregroundStyle(.red) }
            if stage.iSpeak {
                Button(muted ? String(localized: "call_unmute") : String(localized: "call_mute")) {
                    Task { await session.setCallQuiet(muted: !muted, deafened: false) }
                }
                .disabled(stage.busy)
                Button(String(localized: "stage_listen")) { act(.speak(on: false)) }.disabled(stage.busy)
            } else {
                Button(stage.myHand ? String(localized: "stage_hand_down") : String(localized: "stage_hand_up")) {
                    act(.hand(raised: !stage.myHand))
                }
                .disabled(stage.busy)
                if stage.manages { Button(String(localized: "stage_speak")) { act(.speak(on: true)) }.disabled(stage.busy) }
            }
            if stage.manages {
                Button(stage.live ? String(localized: "stage_live_end") : String(localized: "stage_live_start")) {
                    act(.live(live: !stage.live))
                }
                .disabled(stage.busy)
                Button(String(localized: "stage_topic_change")) {
                    topic = stage.topic
                    writing = true
                }
                .disabled(stage.busy)
            }
        }
        people(String(localized: "stage_speakers"), stage.speakers, stage: stage, speakers: true)
        people(String(localized: "stage_listeners"), stage.listeners, stage: stage, speakers: false)
        SoundboardSection(serverId: serverId)
        Section {
            Button(String(localized: "stage_leave"), role: .destructive) { Task { await session.leaveStage() } }
        }
    }

    private func act(_ what: StageAct) {
        Task { await session.stageAct(what) }
    }

    private func people(_ title: String, _ all: [StagePersonView], stage: StageView, speakers: Bool) -> some View {
        Section(title + " (\(all.count))") {
            ForEach(all, id: \.userId) { person in
                HStack(spacing: 8) {
                    Image(systemName: person.speaking ? "waveform.circle.fill" : "circle")
                        .foregroundStyle(person.speaking ? Color.accentColor : Color.secondary)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading) {
                        Text(person.name)
                        let marks = [
                            person.speaking ? String(localized: "call_speaking") : nil,
                            speakers && person.muted ? String(localized: "call_mic_off") : nil,
                            person.handRaised ? "✋" : nil,
                        ].compactMap { $0 }
                        if !marks.isEmpty { Text(marks.joined(separator: " · ")).font(.caption).foregroundStyle(.secondary) }
                    }
                    Spacer()
                    if stage.manages {
                        Button(speakers ? String(localized: "stage_demote") : String(localized: "stage_promote")) {
                            act(speakers ? .demote(userId: person.userId) : .promote(userId: person.userId))
                        }
                        .buttonStyle(.borderless)
                        .disabled(stage.busy)
                    }
                }
                .accessibilityElement(children: .contain)
            }
        }
    }
}

/// The soundboard of the server, in the call of a voice channel or a stage (rust/bridge-mobile/src/soundboard.rs): its
/// sounds and every server's own, played for everybody in the call, who played what, and whose sounds are heard here.
struct SoundboardSection: View {
    let serverId: String
    @EnvironmentObject private var session: Session
    @State private var open = false
    @State private var search = ""
    @State private var sounds: [SoundRow]?
    @State private var players: [SoundPlayer] = []

    var body: some View {
        Section {
            if let heard = session.soundHeard {
                Text(String(format: String(localized: "sound_played_by"), heard.who, heard.name))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .task(id: heard) {
                        players = session.soundPlayers()
                        AccessibilityNotification.Announcement(String(format: String(localized: "sound_played_by"), heard.who, heard.name)).post()
                        try? await Task.sleep(for: .seconds(4))
                        if session.soundHeard == heard { session.soundHeard = nil }
                    }
            }
            DisclosureGroup(isExpanded: $open) {
                TextField(String(localized: "sound_search"), text: $search)
                    .onChange(of: search) { _, now in if now.count > 64 { search = String(now.prefix(64)) } }
                if let shown = sounds {
                    if shown.isEmpty {
                        Text(search.isEmpty ? String(localized: "sounds_none") : String(localized: "sounds_not_found")).foregroundStyle(.secondary)
                    }
                    ForEach(shown, id: \.id) { sound in
                        Button((sound.locked ? "🔒 " : "") + sound.emoji + " " + sound.name) {
                            Task { await session.playSound(sound.id) }
                        }
                        .disabled(sound.locked)
                        .accessibilityLabel(String(localized: "sound_play") + ": " + sound.name)
                        .accessibilityHint(sound.locked ? String(localized: "sound_locked") : "")
                    }
                } else {
                    ProgressView()
                }
                if !players.isEmpty {
                    Text(String(localized: "sound_players")).font(.subheadline).accessibilityAddTraits(.isHeader)
                    ForEach(players, id: \.userId) { player in
                        HStack {
                            Text(player.name)
                            Spacer()
                            Button(player.hushed ? String(localized: "call_unmute") : String(localized: "call_mute")) {
                                session.hushSoundsOf(player.userId, hushed: !player.hushed)
                                players = session.soundPlayers()
                            }
                            .buttonStyle(.borderless)
                        }
                    }
                }
            } label: {
                Label(String(localized: "soundboard"), systemImage: "speaker.wave.2")
            }
            .task(id: open ? search : nil) {
                guard open else { return }
                try? await Task.sleep(for: .milliseconds(300))
                sounds = await session.sounds(serverId: serverId, search: search)
                players = session.soundPlayers()
            }
        }
    }
}
