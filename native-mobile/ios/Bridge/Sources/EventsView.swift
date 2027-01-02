import SwiftUI

/// A server's events still to come (A7): when and where, how many come, and this account's own answer, given, changed
/// or taken back with one press. Making events stays on the web and the desktop.
struct EventsView: View {
    let serverId: String
    let name: String
    @EnvironmentObject private var session: Session
    @State private var events: [EventRow]?
    @State private var loaded = false

    var body: some View {
        List {
            if let problem = session.problem {
                Text(problem.text).foregroundStyle(.red)
            }
            if !loaded {
                Text(String(localized: "loading"))
            } else if let events, events.isEmpty {
                Text(String(localized: "events_none")).foregroundStyle(.secondary)
            } else if let events {
                ForEach(events, id: \.id) { event in
                    EventLine(event: event) { answer in
                        Task {
                            // Pressing the answer that is given takes it back.
                            let next = answer == event.mine ? nil : answer
                            if let rows = await session.answerEvent(serverId, event.id, next) { self.events = rows }
                        }
                    }
                }
            }
        }
        .navigationTitle(String(localized: "events") + " · " + name)
        .task(id: serverId) {
            events = await session.events(serverId)
            loaded = true
        }
    }
}

private struct EventLine: View {
    let event: EventRow
    let answer: (Answer) -> Void

    private var time: String {
        let starts = Date(timeIntervalSince1970: event.starts / 1000)
        var text = starts.formatted(date: .abbreviated, time: .shortened)
        if let ends = event.ends {
            text += " – " + Date(timeIntervalSince1970: ends / 1000).formatted(date: .omitted, time: .shortened)
        }
        return text
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(event.title).font(.headline).accessibilityAddTraits(.isHeader)
            Text(time).foregroundStyle(.secondary)
            if let place = event.place {
                Text(String(localized: "event_place") + ": " + place).foregroundStyle(.secondary)
            }
            if let about = event.about { Text(about) }
            Text(String(format: String(localized: "event_people"), String(event.coming))).font(.caption)
            HStack {
                choice(.going, "event_going")
                choice(.interested, "event_maybe")
                choice(.notGoing, "event_not_going")
            }
        }
        .padding(.vertical, 4)
    }

    private func choice(_ which: Answer, _ key: String.LocalizationValue) -> some View {
        let chosen = event.mine == which
        return Button(String(localized: key)) { answer(which) }
            .buttonStyle(.bordered)
            .tint(chosen ? .accentColor : .secondary)
            .accessibilityAddTraits(chosen ? .isSelected : [])
    }
}
