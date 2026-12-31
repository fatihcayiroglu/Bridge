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
