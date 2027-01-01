import SwiftUI

extension CallEnd {
    var text: String {
        switch self {
        case .lost: return String(localized: "call_lost")
        case .full, .forbidden: return String(localized: "call_not_joined")
        case .failed: return String(localized: "call_failed")
        }
    }
}

/// A voice channel: its call (rust/bridge-mobile/src/call.rs), and the way into its world. The call goes on when this
/// screen is left, and behind other apps.
struct VoiceView: View {
    let serverId: String
    let channelId: String
    let name: String
    @EnvironmentObject private var session: Session

    private var here: CallView? { session.call.flatMap { $0.channelId == channelId ? $0 : nil } }

    var body: some View {
        List {
            if let problem = session.problem { Text(problem.text).foregroundStyle(.red) }
            if let end = session.callEnded { Text(end.text).foregroundStyle(.red) }
            if let call = here {
                if call.joining {
                    HStack(spacing: 12) {
                        ProgressView()
                        Text(String(localized: "call_connecting"))
                    }
                } else {
                    Section(String(localized: "call_on")) {
                        if call.people.isEmpty { Text(String(localized: "call_alone")).foregroundStyle(.secondary) }
                        ForEach(call.people, id: \.userId) { person in
                            PersonLine(person: person)
                        }
                    }
                    if !call.listening { VideoSection(call: call) }
                    Section {
                        Button(call.muted ? String(localized: "call_unmute") : String(localized: "call_mute")) {
                            Task {
                                if call.muted {
                                    await session.setCallQuiet(muted: false, deafened: false)
                                } else {
                                    await session.setCallQuiet(muted: true, deafened: call.deafened)
                                }
                            }
                        }
                        Button(call.deafened ? String(localized: "call_undeafen") : String(localized: "call_deafen")) {
                            Task {
                                if call.deafened {
                                    await session.setCallQuiet(muted: false, deafened: false)
                                } else {
                                    await session.setCallQuiet(muted: true, deafened: true)
                                }
                            }
                        }
                        Button(String(localized: "call_leave"), role: .destructive) {
                            Task { await session.leaveCall() }
                        }
                    }
                    SoundboardSection(serverId: serverId)
                }
            } else {
                Button(String(localized: "join")) {
                    Task { await session.joinCall(serverId: serverId, channelId: channelId) }
                }
            }
            NavigationLink(value: Route.world(serverId: serverId, channelId: channelId, name: name)) {
                Text(String(localized: "world_title"))
            }
        }
        .navigationTitle("🔊 " + name)
        .task(id: here != nil) {
            while here != nil, !Task.isCancelled {
                session.refreshCall()
                try? await Task.sleep(for: .milliseconds(300))
            }
        }
        .onChange(of: session.callEnded) { _, end in
            if let end { AccessibilityNotification.Announcement(end.text).post() }
        }
    }
}

private struct PersonLine: View {
    let person: CallPerson

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: person.talking ? "waveform.circle.fill" : "circle")
                .foregroundStyle(person.talking ? Color.accentColor : Color.secondary)
                .accessibilityHidden(true)
            Text(person.name)
            if person.talking { Text(String(localized: "call_speaking")).font(.caption).foregroundStyle(.secondary) }
            if person.muted { Text(String(localized: "call_mic_off")).font(.caption).foregroundStyle(.secondary) }
        }
        .accessibilityElement(children: .combine)
    }
}

extension RingEnd {
    var text: String {
        switch self {
        case .declined: return String(localized: "ring_declined")
        case .noAnswer: return String(localized: "ring_no_answer")
        case .missed: return String(localized: "ring_missed")
        case .ended: return String(localized: "ring_ended")
        case .elsewhere: return String(localized: "ring_elsewhere")
        case .lost: return String(localized: "call_lost")
        case .failed: return String(localized: "call_failed")
        }
    }
}

/// A call between two people (rust/bridge-mobile/src/ring.rs), above whatever is open: it rings there, is answered or
/// declined there, and is hung up there. In a video call the camera is turned on there, and the other's pictures
/// are shown there.
struct RingBar: View {
    @EnvironmentObject private var session: Session

    var body: some View {
        if let ring = session.ring {
            VStack(alignment: .leading, spacing: 8) {
                Text(line(ring)).font(.headline)
                HStack(spacing: 8) {
                    if ring.phase == .ringing {
                        Button(String(localized: "ring_accept")) { Task { await session.answerRing() } }
                            .buttonStyle(.borderedProminent)
                        Button(String(localized: "ring_decline")) { Task { await session.hangUp() } }
                            .buttonStyle(.bordered)
                    } else {
                        if ring.phase == .talking || ring.phase == .connecting {
                            Button(ring.muted ? String(localized: "call_unmute") : String(localized: "call_mute")) {
                                session.setRingMuted(!ring.muted)
                            }
                            .buttonStyle(.bordered)
                        }
                        Button(String(localized: "ring_end"), role: .destructive) { Task { await session.hangUp() } }
                            .buttonStyle(.borderedProminent)
                    }
                }
                if ring.video && (ring.phase == .talking || ring.phase == .connecting) {
                    RingPictures(ring: ring)
                }
            }
            .padding()
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(.thinMaterial)
            .onAppear { AccessibilityNotification.Announcement(line(ring)).post() }
        } else if let end = session.ringEnded {
            Text(end.text)
                .padding()
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(.thinMaterial)
                .task(id: end) {
                    AccessibilityNotification.Announcement(end.text).post()
                    try? await Task.sleep(for: .seconds(4))
                    if session.ringEnded == end { session.ringEnded = nil }
                }
        }
    }

    private func line(_ ring: RingView) -> String {
        switch ring.phase {
        case .ringing: return String(format: String(localized: "ring_incoming"), ring.name)
        case .calling: return String(format: String(localized: "ring_calling"), ring.name)
        case .connecting: return String(localized: "call_connecting")
        case .talking: return String(format: String(localized: "ring_active"), ring.name)
        }
    }
}
