import SwiftUI

/// Friends, the requests to the person and the people they blocked (NATIVE-PARITY A6, A10).
struct FriendsScreen: View {
    @EnvironmentObject private var session: Session
    @State private var name = ""
    @State private var sent = false

    var body: some View {
        List {
            Section(String(localized: "add_friend")) {
                HStack {
                    TextField(String(localized: "friend_name"), text: $name)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.send)
                        .onSubmit(ask)
                        .onChange(of: name) { sent = false }
                    Button(String(localized: "friend_send"), action: ask)
                        .disabled(name.trimmingCharacters(in: .whitespaces).isEmpty)
                }
                if sent { Text(String(localized: "friend_sent")).font(.footnote) }
                if let problem = session.problem { Text(problem.text).font(.footnote).foregroundStyle(.red) }
            }
            Section(String(format: String(localized: "friends_pending"), String(session.people.asking.count))) {
                if session.people.loaded && session.people.asking.isEmpty {
                    Text(String(localized: "friends_pending_none")).foregroundStyle(.secondary)
                }
                ForEach(session.people.asking, id: \.requestId) { ask in
                    HStack {
                        Label { Text(ask.person.name).lineLimit(1) } icon: { FaceView(face: ask.person.face, size: 32) }
                        Spacer()
                        Button(String(localized: "friend_decline")) { Task { await session.answerFriend(ask.requestId, accept: false) } }
                            .buttonStyle(.borderless)
                        Button(String(localized: "friend_accept")) { Task { await session.answerFriend(ask.requestId, accept: true) } }
                            .buttonStyle(.borderedProminent)
                    }
                }
            }
            Section(String(localized: "friends")) {
                if session.people.loaded && session.people.friends.isEmpty {
                    Text(String(localized: "friends_none")).foregroundStyle(.secondary)
                }
                ForEach(session.people.friends, id: \.person.id) { friend in
                    HStack {
                        Label {
                            VStack(alignment: .leading) {
                                Text(friend.person.name).lineLimit(1)
                                Text(friend.status.isEmpty ? friend.presence.text : "\(friend.presence.text) · \(friend.status)")
                                    .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                            }
                        } icon: { FaceView(face: friend.person.face, size: 32) }
                        Spacer()
                        Menu {
                            Button(String(localized: "friend_remove")) { Task { await session.removeFriend(friend.person.id) } }
                            Button(String(localized: "block_user"), role: .destructive) { Task { await session.block(friend.person.id) } }
                        } label: {
                            Image(systemName: "ellipsis.circle").accessibilityLabel(friend.person.name)
                        }
                    }
                }
            }
            if !session.people.blocked.isEmpty {
                Section(String(localized: "blocked_users")) {
                    ForEach(session.people.blocked, id: \.userId) { row in
                        HStack {
                            if let person = row.person {
                                Label { Text(person.name).lineLimit(1) } icon: { FaceView(face: person.face, size: 32) }
                            } else {
                                Text(row.userId).lineLimit(1)
                            }
                            Spacer()
                            Button(String(localized: "unblock")) { Task { await session.unblock(row.userId) } }
                                .buttonStyle(.bordered)
                        }
                    }
                }
            }
        }
        .navigationTitle(String(localized: "friends"))
        .task { await session.loadPeople() }
        .refreshable { await session.loadPeople() }
    }

    private func ask() {
        let typed = name.trimmingCharacters(in: .whitespaces)
        guard !typed.isEmpty else { return }
        Task {
            sent = await session.askFriend(typed)
            if sent { name = "" }
        }
    }
}

extension Presence {
    var text: String {
        switch self {
        case .online: String(localized: "presence_online")
        case .idle: String(localized: "presence_idle")
        case .busy: String(localized: "presence_dnd")
        case .offline: String(localized: "presence_offline")
        }
    }
}
