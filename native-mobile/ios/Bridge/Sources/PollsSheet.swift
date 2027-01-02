import SwiftUI

/// The polls of a channel (A7): each answer with how many chose it and this account's own choice, a vote given,
/// changed or taken back where the poll allows it. New polls use the same channel permissions.
struct PollsSheet: View {
    let channelId: String
    @EnvironmentObject private var session: Session
    @Environment(\.dismiss) private var dismiss
    @State private var rows: [PollRow]?
    @State private var loaded = false
    @State private var creating = false
    @State private var voting = false

    private func update(_ operation: @escaping () async -> [PollRow]?) {
        guard !creating, !voting else { return }
        voting = true
        Task {
            defer { voting = false }
            if let next = await operation() { rows = next }
        }
    }

    private func reload() async {
        let result = await session.polls(channelId)
        guard !Task.isCancelled else { return }
        rows = result
        loaded = true
    }

    var body: some View {
        NavigationStack {
            List {
                if !loaded {
                    Text(String(localized: "loading"))
                } else if let shown = rows, !shown.isEmpty {
                    ForEach(shown, id: \.id) { poll in
                        PollSection(poll: poll) { choice in
                            update { await session.vote(channelId, poll.id, choice) }
                        } takeBack: {
                            update { await session.unvote(channelId, poll.id) }
                        }
                    }
                    .disabled(voting)
                } else if rows == nil {
                    Text(String(localized: "poll_load_failed"))
                    Button(String(localized: "retry")) {
                        loaded = false
                        Task { await reload() }
                    }
                } else {
                    Text(String(localized: "polls_none")).foregroundStyle(.secondary)
                }
            }
            .navigationTitle(String(localized: "polls"))
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(String(localized: "poll_new")) { if !voting { creating = true } }
                        .disabled(rows == nil || voting)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(String(localized: "close")) { dismiss() }
                }
            }
            .sheet(isPresented: $creating) {
                NewPollForm(channelId: channelId) { made in
                    rows = [made] + (rows ?? []).filter { $0.id != made.id }
                    creating = false
                }
            }
            .task(id: channelId) { await reload() }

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

private struct NewPollForm: View {
    let channelId: String
    let created: (PollRow) -> Void
    @EnvironmentObject private var session: Session
    @Environment(\.dismiss) private var dismiss
    @State private var question = ""
    @State private var answers = ""
    @State private var several = false
    @State private var changeable = true
    @State private var minutes: UInt32 = 0
    @State private var sending = false
    @State private var failed = false

    var body: some View {
        let length = question.trimmingCharacters(in: .whitespacesAndNewlines).utf16.count
        let choices = answers.components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        let longest = choices.map { $0.utf16.count }.max() ?? 0
        let valid = (1...300).contains(length) && (2...10).contains(choices.count) && longest <= 100
        NavigationStack {
            Form {
                if failed { Text(String(localized: "world_err_failed")).foregroundStyle(.red) }
                Section {
                    TextField(String(localized: "poll_question"), text: $question, axis: .vertical)
                } footer: { Text("\(length) / 300") }
                Section {
                    TextEditor(text: $answers).frame(minHeight: 100)
                        .accessibilityLabel(String(localized: "poll_options_needed"))
                } header: {
                    Text(String(localized: "poll_options_needed"))
                } footer: { Text("\(choices.count) / 10 · \(longest) / 100") }
                Toggle(String(localized: "poll_several"), isOn: $several)
                Toggle(String(localized: "poll_changeable"), isOn: $changeable)
                Picker(String(localized: "poll_duration"), selection: $minutes) {
                    Text(String(localized: "poll_no_end")).tag(UInt32(0))
                    Text(String(localized: "one_hour")).tag(UInt32(60))
                    Text(String(localized: "one_day")).tag(UInt32(1440))
                    Text(String(localized: "seven_days")).tag(UInt32(10080))
                }
            }
            .disabled(sending)
            .navigationTitle(String(localized: "poll_new"))
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(String(localized: "cancel")) { dismiss() }.disabled(sending)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(String(localized: "poll_create")) {
                        guard !sending else { return }
                        sending = true
                        failed = false
                        Task {
                            defer { sending = false }
                            if let made = await session.createPoll(channelId, question: question,
                                answers: choices.joined(separator: "\n"), several: several,
                                changeable: changeable, minutes: minutes) {
                                created(made)
                            } else {
                                failed = true
                            }
                        }
                    }.disabled(!valid || sending)
                }
            }
        }
        .interactiveDismissDisabled(sending)
    }
}
