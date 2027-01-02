import SwiftUI

/// Mentions, replies and direct messages that wait for this account (A7). Opening one reads it and goes to where it
/// was said; everything can be read at once.
struct InboxScreen: View {
    let open: (Route) -> Void
    @EnvironmentObject private var session: Session
    @State private var filter: InboxFilter = .all
    @State private var view: InboxView?
    @State private var loaded = false

    private func label(_ key: String.LocalizationValue, _ count: UInt64?) -> String {
        let words = String(localized: key)
        guard let count, count > 0 else { return words }
        return "\(words) \(count)"
    }

    var body: some View {
        List {
            Picker(String(localized: "inbox"), selection: $filter) {
                Text(label("inbox_all", view?.all)).tag(InboxFilter.all)
                Text(label("inbox_mentions", view?.mentions)).tag(InboxFilter.mentions)
                Text(label("inbox_replies", view?.replies)).tag(InboxFilter.replies)
                Text(label("inbox_directs", view?.directs)).tag(InboxFilter.directs)
            }
            .pickerStyle(.segmented)
            if let problem = session.problem {
                Text(problem.text).foregroundStyle(.red)
            }
            if !loaded {
                Text(String(localized: "loading"))
            } else if let rows = view?.rows, rows.isEmpty {
                Text(String(localized: "inbox_none")).foregroundStyle(.secondary)
            } else if let rows = view?.rows {
                ForEach(rows, id: \.id) { row in
                    Button {
                        Task {
                            if let next = await session.inboxRead(row.id, filter) { view = next }
                            if let place = row.place { open(.talk(place, row.saidIn ?? row.who)) }
                        }
                    } label: {
                        InboxLine(row: row)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .navigationTitle(String(localized: "inbox"))
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button(String(localized: "inbox_read_all")) {
                    Task { if let next = await session.inboxRead(nil, filter) { view = next } }
                }
                .disabled(view?.rows.isEmpty ?? true)
            }
        }
        .task(id: filter) {
            view = await session.inbox(filter)
            loaded = true
        }
    }
}

private struct InboxLine: View {
    let row: InboxRow

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            FaceView(face: row.face, size: 36)
            VStack(alignment: .leading, spacing: 2) {
                Text([row.who.isEmpty ? nil : row.who, row.saidIn].compactMap { $0 }.joined(separator: " · "))
                    .font(.subheadline.bold())
                    .lineLimit(1)
                if !row.words.isEmpty { Text(row.words).lineLimit(2) }
                Text(Date(timeIntervalSince1970: row.at / 1000), style: .relative)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            if row.unread > 1 { Text(String(row.unread)).font(.caption.bold()).padding(4).background(.red.opacity(0.2), in: Capsule()) }
        }
        .accessibilityElement(children: .combine)
    }
}
