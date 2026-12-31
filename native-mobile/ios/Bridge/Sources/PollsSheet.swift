import SwiftUI

/// The polls of a channel (A7): each answer with how many chose it and this account's own choice, a vote given,
/// changed or taken back where the poll allows it. Making a poll stays on the web and the desktop.
struct PollsSheet: View {
    let channelId: String
    @EnvironmentObject private var session: Session
    @Environment(\.dismiss) private var dismiss
    @State private var rows: [PollRow]?
    @State private var loaded = false

    var body: some View {
        NavigationStack {
            List {
                if !loaded {
                    Text(String(localized: "loading"))
                } else if let shown = rows, !shown.isEmpty {
                    ForEach(shown, id: \.id) { poll in
                        PollSection(poll: poll) { choice in
                            Task { if let next = await session.vote(channelId, poll.id, choice) { rows = next } }
                        } takeBack: {
                            Task { if let next = await session.unvote(channelId, poll.id) { rows = next } }
                        }
                    }
                } else {
                    Text(String(localized: "polls_none")).foregroundStyle(.secondary)
                }
            }
            .navigationTitle(String(localized: "polls"))
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(String(localized: "close")) { dismiss() }
                }
            }
            .task(id: channelId) {
                rows = await session.polls(channelId)
                loaded = true
            }
        }
    }
}

private struct PollSection: View {
    let poll: PollRow
    let vote: (String) -> Void
    let takeBack: () -> Void

    private var voted: Bool { poll.choices.contains { $0.mine } }

    var body: some View {
        Section {
            ForEach(poll.choices, id: \.id) { choice in
                Button { vote(choice.id) } label: {
                    HStack {
                        Image(systemName: choice.mine ? "checkmark.circle.fill" : "circle")
                        Text(choice.words)
                        Spacer()
                        Text(String(format: String(localized: "poll_votes"), String(choice.votes)))
                            .foregroundStyle(.secondary)
                    }
                }
                .disabled(!poll.mayVote)
                .accessibilityValue(choice.mine ? String(localized: "poll_mine") : "")
            }
            if poll.closed {
                Text(String(localized: "poll_closed")).foregroundStyle(.secondary)
            } else if let closes = poll.closes {
                let date = Date(timeIntervalSince1970: closes / 1000).formatted(date: .abbreviated, time: .shortened)
                Text(String(format: String(localized: "poll_ends"), date)).foregroundStyle(.secondary)
            }
            if voted && !poll.closed {
                if poll.changeable {
                    Button(String(localized: "poll_take_back"), action: takeBack)
                } else if !poll.several {
                    Text(String(localized: "poll_fixed")).font(.caption).foregroundStyle(.secondary)
                }
            }
        } header: {
            VStack(alignment: .leading) {
                Text(poll.question).font(.headline)
                if poll.several { Text(String(localized: "poll_several")).font(.caption) }
            }
        }
    }
}
